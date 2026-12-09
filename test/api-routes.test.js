import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import * as config from "../api/_mail/config.js";
import { PREVIEW_CSP } from "../api/_mail/email-preview.js";
import * as outlookMail from "../api/_mail/outlook-mail.js";
import * as workerMail from "../api/_mail/worker-mail.js";
import latestHandler from "../api/otp/latest.js";
import previewHandler from "../api/otp/preview.js";
import timeHandler, { parseSntpOffset, resolveNetworkOffset } from "../api/time.js";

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
