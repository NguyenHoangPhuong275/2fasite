import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as config from "../api/_mail/config.js";
import { PREVIEW_CSP } from "../api/_mail/email-preview.js";
import * as outlookMail from "../api/_mail/outlook-mail.js";
import * as workerMail from "../api/_mail/worker-mail.js";
import latestHandler from "../api/otp/latest.js";
import previewHandler from "../api/otp/preview.js";
import timeHandler, { parseSntpOffset, resolveNetworkOffset } from "../api/time.js";
import { createAppServer } from "../server.js";

function createMockRes() {
  const headers = new Map();
  let statusCode = 200;
  let body = "";
  const res = {
    get statusCode() { return statusCode; },
    set statusCode(val) { statusCode = val; },
    headers,
    setHeader(key, value) {
      headers.set(key.toLowerCase(), value);
    },
    getHeader(key) {
      return headers.get(key.toLowerCase());
    },
    status(code) {
      statusCode = code;
      return res;
    },
    json(payload) {
      headers.set("content-type", "application/json; charset=utf-8");
      body = JSON.stringify(payload);
      return res;
    },
    send(payload) {
      body = String(payload);
      return res;
    },
    end(payload = "") {
      if (payload) body = String(payload);
      return res;
    },
    getBody: () => body,
    getJson: () => JSON.parse(body),
  };
  return res;
}

test("API routes enforce origin security, validate payloads without echoing secrets, and serve sandboxed previews", async () => {
  const originalFetch = globalThis.fetch;
  config.setEnvFilePath(path.join(config.PROJECT_ROOT, "__nonexistent_api_test.env"));
  const prevDomains = process.env.WORKER_MAIL_DOMAINS;
  const prevBase = process.env.WORKER_MAIL_BASE_URL;
  const prevTok = process.env.WORKER_MAIL_API_TOKEN;
  const prevEnv = process.env.APP_ENV;
  process.env.APP_ENV = "development";
  process.env.WORKER_MAIL_DOMAINS = "kenjaku.online";
  process.env.WORKER_MAIL_BASE_URL = "https://mail.example";
  process.env.WORKER_MAIL_API_TOKEN = "secret-worker-tok";

  try {
    // 1. Cross-origin blocked (403)
    const crossRes = createMockRes();
    await latestHandler({
      method: "GET",
      url: "/api/otp/latest?target=reader@kenjaku.online",
      headers: { host: "dovie.site", origin: "https://evil.invalid", "sec-fetch-site": "cross-site" },
    }, crossRes);
    assert.equal(crossRes.statusCode, 403);

    // 2. Invalid POST payload returns 422 without echoing raw body
    const badPostRes = createMockRes();
    await latestHandler({
      method: "POST",
      url: "/api/otp/latest",
      headers: { host: "localhost:5173", origin: "http://localhost:5173" },
      body: { target: "", mode: "higgsfield" },
    }, badPostRes);
    assert.equal(badPostRes.statusCode, 422);
    assert.equal(badPostRes.getJson().code, "validation");

    // 3. Invalid mode returns 400
    const badModeRes = createMockRes();
    await latestHandler({
      method: "GET",
      url: "/api/otp/latest?target=reader@kenjaku.online&mode=unknown",
      headers: { host: "localhost:5173", "sec-fetch-site": "same-origin" },
    }, badModeRes);
    assert.equal(badModeRes.statusCode, 400);

    // 4. Same-origin iframe preview without Referer (no-referrer) succeeds with PREVIEW_CSP + SAMEORIGIN
    const msgId = "11111111-1111-1111-1111-111111111111";
    globalThis.fetch = async () => new Response(JSON.stringify({
      ok: true,
      data: {
        id: msgId,
        to: "reader@kenjaku.online",
        from: "Microsoft <security@microsoft.com>",
        subject: "Security code",
        receivedAt: Date.now() - 1000,
        html: "<script>bad()</script><p>Code: <b>7392018</b></p>",
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } });

    const prevRes = createMockRes();
    await previewHandler({
      method: "GET",
      url: `/api/otp/preview?target=reader%40kenjaku.online&mode=microsoft&message_id=${msgId}&text_fallback=true`,
      headers: { host: "dovie.site", "sec-fetch-site": "same-origin" },
    }, prevRes);
    assert.equal(prevRes.statusCode, 200);
    assert.equal(prevRes.getHeader("content-security-policy"), PREVIEW_CSP);
    assert.equal(prevRes.getHeader("x-frame-options"), "SAMEORIGIN");
    assert.ok(prevRes.getHeader("cache-control").includes("no-store"));
    assert.ok(prevRes.getBody().includes("<b>7392018</b>"));
    assert.ok(!prevRes.getBody().includes("<script>"));

    // 5. Muse GET & POST lookup routes return Muse OTP without affecting Higgsfield
    const museMsgId = "22222222-2222-2222-2222-222222222222";
    const museRecord = {
      id: museMsgId,
      to: "reader@kenjaku.online",
      from: "Muse <noreply@muse.ai>",
      subject: "Verify your email",
      receivedAt: Date.now() - 1000,
      text: "Your Muse verification code is 847291.",
    };
    globalThis.fetch = async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/api/mail/messages") {
        return new Response(JSON.stringify({
          ok: true,
          revision: 1,
          messages: [{ id: museMsgId, from: museRecord.from, subject: museRecord.subject, receivedAt: museRecord.receivedAt }],
          data: museRecord,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true, data: museRecord }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const museGetRes = createMockRes();
    await latestHandler({
      method: "GET",
      url: "/api/otp/latest?target=reader%40kenjaku.online&mode=muse",
      headers: { host: "dovie.site", "sec-fetch-site": "same-origin" },
    }, museGetRes);
    assert.equal(museGetRes.statusCode, 200);
    assert.equal(museGetRes.getJson().found, true);
    assert.equal(museGetRes.getJson().otp, "847291");

    const musePostRes = createMockRes();
    await latestHandler({
      method: "POST",
      url: "/api/otp/latest",
      headers: { host: "localhost:5173", origin: "http://localhost:5173" },
      body: { target: "reader@kenjaku.online", mode: "muse" },
    }, musePostRes);
    assert.equal(musePostRes.statusCode, 200);
    assert.equal(musePostRes.getJson().found, true);
    assert.equal(musePostRes.getJson().otp, "847291");
  } finally {
    globalThis.fetch = originalFetch;
    workerMail.close();
    outlookMail.close();
    config.setEnvFilePath(null);
    if (prevDomains === undefined) delete process.env.WORKER_MAIL_DOMAINS;
    else process.env.WORKER_MAIL_DOMAINS = prevDomains;
    if (prevBase === undefined) delete process.env.WORKER_MAIL_BASE_URL;
    else process.env.WORKER_MAIL_BASE_URL = prevBase;
    if (prevTok === undefined) delete process.env.WORKER_MAIL_API_TOKEN;
    else process.env.WORKER_MAIL_API_TOKEN = prevTok;
    if (prevEnv === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = prevEnv;
  }
});

test("time endpoint aligns serverTime/iso and rejects untrusted origins; oversized or non-object POST bodies return 422", async () => {
  const okTime = createMockRes();
  await timeHandler({
    method: "GET",
    url: "/api/time",
    headers: { host: "dovie.site", "sec-fetch-site": "same-origin" },
  }, okTime);
  assert.equal(okTime.statusCode, 200);
  assert.ok(okTime.getHeader("cache-control").includes("no-store"));
  const timePayload = okTime.getJson();
  assert.equal(Date.parse(timePayload.iso), timePayload.serverTime);

  const badMethod = createMockRes();
  await timeHandler({
    method: "POST",
    url: "/api/time",
    headers: { host: "dovie.site", "sec-fetch-site": "same-origin" },
  }, badMethod);
  assert.equal(badMethod.statusCode, 405);

  const badOriginOpt = createMockRes();
  await timeHandler({
    method: "OPTIONS",
    url: "/api/time",
    headers: { host: "dovie.site", origin: "https://evil.invalid" },
  }, badOriginOpt);
  assert.equal(badOriginOpt.statusCode, 403);

  const oversized = createMockRes();
  await latestHandler({
    method: "POST",
    url: "/api/otp/latest",
    headers: { host: "localhost:5173", origin: "http://localhost:5173" },
    body: JSON.stringify({ target: "a".repeat(40_000), mode: "higgsfield" }),
  }, oversized);
  assert.equal(oversized.statusCode, 422);
  assert.equal(oversized.getJson().code, "validation");
  assert.ok(!oversized.getBody().includes("aaaa"));

  const arrayBody = createMockRes();
  await latestHandler({
    method: "POST",
    url: "/api/otp/latest",
    headers: { host: "localhost:5173", origin: "http://localhost:5173" },
    body: ["not-an-object"],
  }, arrayBody);
  assert.equal(arrayBody.statusCode, 422);
  assert.equal(arrayBody.getJson().code, "validation");
});

test("SNTP offset parser and network fallback compute accurate UTC offsets and reject malformed packets", async () => {
  const NTP_EPOCH_SEC = 2208988800;
  const pkt = Buffer.alloc(48);
  pkt[0] = (0 << 6) | (4 << 3) | 4;
  pkt[1] = 2;
  const serverMs = 1_796_838_005_250;
  const writeTs = (off, ms) => {
    const sec = Math.floor(ms / 1000) + NTP_EPOCH_SEC;
    const frac = Math.round(((ms % 1000) / 1000) * 0x100000000);
    pkt.writeUInt32BE(sec, off);
    pkt.writeUInt32BE(frac, off + 4);
  };
  writeTs(32, serverMs);
  writeTs(40, serverMs + 2);
  const offset = parseSntpOffset(pkt, 1_796_837_999_980, 1_796_838_000_022);
  assert.equal(offset, 5250);

  const badPkt = Buffer.from(pkt);
  badPkt[1] = 0;
  assert.equal(parseSntpOffset(badPkt, 1_796_837_999_980, 1_796_838_000_022), null);
  assert.equal(parseSntpOffset(Buffer.alloc(12), 0, 0), null);

  const fakeUtcSec = Math.floor((Date.now() + 5000) / 1000) * 1000;
  const httpOffset = await resolveNetworkOffset({
    sntpHosts: ["bad.invalid"],
    httpUrls: ["https://time.example"],
    sntpQueryFn: async () => { throw new Error("udp blocked"); },
    fetchFn: async () => ({
      headers: new Headers({ date: new Date(fakeUtcSec).toUTCString() }),
    }),
  });
  assert.ok(typeof httpOffset === "number" && httpOffset >= 4000 && httpOffset <= 6000);

  const offline = await resolveNetworkOffset({
    sntpHosts: ["bad.invalid"],
    httpUrls: ["https://time.example"],
    sntpQueryFn: async () => { throw new Error("offline"); },
    fetchFn: async () => { throw new TypeError("offline"); },
  });
  assert.equal(offline, null);
});

test("createAppServer serves /api/* JSON, static dist/ with security headers, and blocks traversal/unknown API fallback", async () => {
  const tmpDist = await fs.mkdtemp(path.join(os.tmpdir(), "2fasite-dist-"));
  await fs.mkdir(path.join(tmpDist, "assets"), { recursive: true });
  await fs.writeFile(path.join(tmpDist, "index.html"), "<!doctype html><title>DOVIE</title>");
  await fs.writeFile(path.join(tmpDist, "assets", "app.js"), "console.log('ok');");

  const server = createAppServer({ distDir: tmpDist });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const indexRes = await fetch(`${baseUrl}/`);
    assert.equal(indexRes.status, 200);
    assert.ok(indexRes.headers.get("content-type").includes("text/html"));
    assert.ok(indexRes.headers.get("content-security-policy").includes("default-src 'self'"));
    assert.equal(indexRes.headers.get("x-frame-options"), "DENY");
    assert.equal(indexRes.headers.get("x-content-type-options"), "nosniff");
    assert.ok((await indexRes.text()).includes("DOVIE"));

    const assetRes = await fetch(`${baseUrl}/assets/app.js`);
    assert.equal(assetRes.status, 200);
    assert.ok(assetRes.headers.get("content-type").includes("javascript"));
    assert.ok(assetRes.headers.get("cache-control").includes("immutable"));
    assert.equal(await assetRes.text(), "console.log('ok');");

    const timeRes = await fetch(`${baseUrl}/api/time`, {
      headers: { Origin: baseUrl, Referer: `${baseUrl}/` },
    });
    assert.equal(timeRes.status, 200);
    assert.ok(timeRes.headers.get("content-type").includes("application/json"));
    const timeBody = await timeRes.json();
    assert.equal(typeof timeBody.serverTime, "number");

    const unknownApi = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(unknownApi.status, 404);
    assert.ok(unknownApi.headers.get("content-type").includes("application/json"));
    assert.equal((await unknownApi.json()).code, "not_found");

    const badMethod = await fetch(`${baseUrl}/`, { method: "POST" });
    assert.equal(badMethod.status, 405);

    const traversalStatus = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/%2e%2e/package.json", method: "GET" }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(traversalStatus, 403);

    const missingFile = await fetch(`${baseUrl}/package.json`);
    assert.equal(missingFile.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDist, { recursive: true, force: true });
  }
});

test("origin security rejects localhost on deployed hosts, reads ALLOWED_ORIGINS from .env, and handles proxy host chains", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "2fasite-env-"));
  const envFile = path.join(tmpDir, ".env");
  await fs.writeFile(envFile, "ALLOWED_ORIGINS=https://portal.dovie.site\nWORKER_MAIL_DOMAINS=custom.example\n");
  const prevAllowed = process.env.ALLOWED_ORIGINS;
  const prevAppEnv = process.env.APP_ENV;
  const prevNodeEnv = process.env.NODE_ENV;
  delete process.env.ALLOWED_ORIGINS;
  delete process.env.APP_ENV;
  process.env.NODE_ENV = "production";
  config.setEnvFilePath(envFile);
  workerMail.close();

  try {
    // 1. Localhost origin must NOT be trusted against a non-loopback deployed host
    const localToProd = createMockRes();
    await timeHandler({
      method: "GET",
      url: "/api/time",
      headers: { host: "dovie.site", origin: "http://localhost:5173" },
    }, localToProd);
    assert.equal(localToProd.statusCode, 403);

    // 2. Localhost cross-port remains allowed when target host is also loopback
    const localToLocal = createMockRes();
    await timeHandler({
      method: "GET",
      url: "/api/time",
      headers: { host: "127.0.0.1:3000", origin: "http://localhost:5173" },
    }, localToLocal);
    assert.equal(localToLocal.statusCode, 200);

    // 3. ALLOWED_ORIGINS from .env is honored without process.env
    const allowedFromEnv = createMockRes();
    await timeHandler({
      method: "GET",
      url: "/api/time",
      headers: { host: "dovie.site", origin: "https://portal.dovie.site" },
    }, allowedFromEnv);
    assert.equal(allowedFromEnv.statusCode, 200);
    assert.equal(allowedFromEnv.getHeader("access-control-allow-origin"), "https://portal.dovie.site");

    // 4. Multi-hop X-Forwarded-Host uses the first host cleanly
    const proxyChain = createMockRes();
    await timeHandler({
      method: "GET",
      url: "/api/time",
      headers: {
        host: "127.0.0.1:3000",
        "x-forwarded-host": "dovie.site, internal-proxy",
        origin: "https://dovie.site",
      },
    }, proxyChain);
    assert.equal(proxyChain.statusCode, 200);

    // 5. NODE_ENV=production enables hosted worker domains even when APP_ENV is unset
    const domains = workerMail.configuredDomains();
    assert.equal(domains.has("kenjaku.online"), true);
    assert.equal(domains.has("custom.example"), true);
  } finally {
    workerMail.close();
    config.setEnvFilePath(null);
    if (prevAllowed === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = prevAllowed;
    if (prevAppEnv === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = prevAppEnv;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
