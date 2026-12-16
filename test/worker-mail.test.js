import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import * as config from "../api/_mail/config.js";
import { ConfigurationError, ServiceError } from "../api/_mail/errors.js";
import * as otpLookup from "../api/_mail/otp-lookup.js";
import * as workerMail from "../api/_mail/worker-mail.js";

const TARGET = "reader@kenjaku.online";
const NEW_ID = "11111111-1111-1111-1111-111111111111";
const OLD_ID = "22222222-2222-2222-2222-222222222222";
const SECRET = "test-worker-token-never-public";

function makeMail(id = NEW_ID, changes = {}) {
  return {
    id,
    to: TARGET,
    from: "Higgsfield <noreply@higgsfield.ai>",
    subject: "Verification code",
    receivedAt: Date.now() - 1000,
    otp: "012345",
    text: "Your verification code: 012345.",
    attachments: [],
    verification: { version: 2, status: "detected", expiresAt: null },
    ...changes,
  };
}

function withWorkerEnv(overrides, fn) {
  const prev = {
    WORKER_MAIL_BASE_URL: process.env.WORKER_MAIL_BASE_URL,
    WORKER_MAIL_API_TOKEN: process.env.WORKER_MAIL_API_TOKEN,
    WORKER_MAIL_DOMAINS: process.env.WORKER_MAIL_DOMAINS,
    APP_ENV: process.env.APP_ENV,
  };
  const originalFetch = globalThis.fetch;
  config.setEnvFilePath(path.join(config.PROJECT_ROOT, "__nonexistent_worker_test.env"));
  workerMail.close();

  const next = {
    APP_ENV: "development",
    WORKER_MAIL_BASE_URL: "https://mail.example",
    WORKER_MAIL_API_TOKEN: SECRET,
    WORKER_MAIL_DOMAINS: "kenjaku.online,example.org",
    ...overrides,
  };
  for (const [k, v] of Object.entries(next)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = originalFetch;
      workerMail.close();
      config.setEnvFilePath(null);
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

test("worker routing requires exact configured domain and supports 2-part email|password", async () => {
  await withWorkerEnv({}, () => {
    assert.equal(otpLookup.lookupTarget(TARGET), TARGET);
    assert.equal(otpLookup.lookupTarget("reader@example.org"), "reader@example.org");
    assert.deepEqual(otpLookup.resolveLookup(` ${TARGET.toUpperCase()} | SecretPass1@ `), {
      target: TARGET,
      account: null,
    });
    assert.deepEqual(otpLookup.resolveLookup("Reader@icloud.com|SecretPass1@"), {
      target: "reader@icloud.com",
      account: null,
    });

    for (const bad of [
      "reader@evilkenjaku.online",
      "reader@sub.kenjaku.online",
      "reader@gmail.com",
      "reader+tag@kenjaku.online",
      "reader@kenjaku.online\nother@example.org",
    ]) {
      assert.throws(() => otpLookup.lookupTarget(bad), { message: /.+/ });
    }
  });
});

test("worker latestOtp preserves leading zero, uses cache with known head, and enforces 15m freshness", async () => {
  await withWorkerEnv({}, async () => {
    const calls = [];
    const ordinary = makeMail(NEW_ID, { otp: null, text: "Your video is ready.", subject: "Update" });
    const older = makeMail(OLD_ID, { receivedAt: Date.now() - 6000 });
    let revision = 1;

    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), auth: init?.headers?.Authorization });
      const parsed = new URL(url);
      if (parsed.pathname === "/api/mail/messages") {
        const known = parsed.searchParams.get("known");
        return jsonResponse({
          ok: true,
          revision,
          messages: [older, ordinary].map(({ id, from, subject, receivedAt }) => ({
            id, from, subject, receivedAt,
          })),
          data: known === NEW_ID ? null : ordinary,
        });
      }
      if (parsed.pathname === "/api/mail/message") {
        const id = parsed.searchParams.get("id");
        return jsonResponse({ ok: true, data: id === OLD_ID ? older : ordinary });
      }
      return new Response("Not found", { status: 404 });
    };

    const first = await otpLookup.latestOtp(TARGET);
    assert.equal(first.found, true);
    assert.equal(first.otp, "012345");
    assert.equal(first.receivedAt, older.receivedAt / 1000);
    assert.equal(calls[0].auth, `Bearer ${SECRET}`);
    assert.equal(calls.length, 2);

    const second = await otpLookup.latestOtp(TARGET);
    assert.deepEqual(second, first);
    assert.equal(calls.length, 3);
    assert.ok(calls[2].url.includes("known="));

    // Stale (>15m) rejected by default, returned when unbounded
    workerMail.close();
    const stale = makeMail(NEW_ID, { receivedAt: Date.now() - 20 * 60 * 1000 });
    globalThis.fetch = async () => jsonResponse({ ok: true, revision: 2, messages: [stale], data: stale });
    const staleRes = await otpLookup.latestOtp(TARGET);
    assert.equal(staleRes.found, false);
    assert.ok(staleRes.message.includes("15 phút"));

    const unbounded = await otpLookup.latestOtp(TARGET, { maxAgeSeconds: null });
    assert.equal(unbounded.found, true);
    assert.equal(unbounded.otp, "012345");
  });
});

test("worker MX DoH check flags expired domain and fails open on network errors", async () => {
  await withWorkerEnv({ WORKER_MAIL_BASE_URL: "https://worker.live-check.net" }, async () => {
    globalThis.fetch = async (url) => {
      if (String(url).includes("cloudflare-dns.com")) {
        return jsonResponse({ Status: 2 });
      }
      return jsonResponse({ ok: true, messages: [] });
    };

    await assert.rejects(
      () => otpLookup.latestOtp(`${TARGET}|Pass1@`),
      (err) => err instanceof ConfigurationError && err.message === "Tên miền kenjaku.online đã hết hạn.",
    );
    await assert.rejects(
      () => otpLookup.microsoftInbox(TARGET, { summaryOnly: true }),
      (err) => err instanceof ConfigurationError && err.message === "Tên miền kenjaku.online đã hết hạn.",
    );

    workerMail.close();
    globalThis.fetch = async (url) => {
      if (String(url).includes("cloudflare-dns.com")) {
        throw new Error("DoH offline");
      }
      return jsonResponse({ ok: true, messages: [] });
    };
    const failOpen = await otpLookup.latestOtp(TARGET);
    assert.equal(failOpen.found, false);
  });
});

test("worker rejects bad origins, redirects without forwarding token, and oversized responses", async () => {
  await withWorkerEnv({}, async () => {
    for (const badBase of [
      "http://mail.example",
      "https://user:secret@mail.example",
      "https://mail.example/path",
      "https://mail.example?token=secret",
    ]) {
      process.env.WORKER_MAIL_BASE_URL = badBase;
      assert.throws(() => workerMail.getCredentials(), ConfigurationError);
    }
    process.env.WORKER_MAIL_BASE_URL = "https://mail.example";

    const seenUrls = [];
    globalThis.fetch = async (url) => {
      seenUrls.push(String(url));
      return new Response(null, { status: 302, headers: { Location: "https://evil.example" } });
    };
    await assert.rejects(
      () => workerMail.getJson("https://mail.example", SECRET, "/api/mail/messages", performance.now() + 5000),
      ConfigurationError,
    );
    assert.deepEqual(seenUrls, ["https://mail.example/api/mail/messages"]);

    globalThis.fetch = async () => new Response("x".repeat(100), { status: 200 });
    await assert.rejects(
      () => workerMail.getJson("https://mail.example", SECRET, "/api/mail/messages", performance.now() + 5000, { maxBytes: 20 }),
      ServiceError,
    );
  });
});

test("worker microsoftInbox caps at 20, skips +tag, extracts 7-digit OTP, and previews HTML/text", async () => {
  await withWorkerEnv({}, async () => {
    const msId = "10000000-0000-0000-0000-000000000001";
    const plainId = "10000000-0000-0000-0000-000000000002";
    const tagId = "10000000-0000-0000-0000-000000000003";
    const now = Date.now();

    const msRec = makeMail(msId, {
      from: "Microsoft account team <account-security-noreply@accountprotection.microsoft.com>",
      subject: "Microsoft account security code",
      preview: "Use security code 7392018 for Microsoft account authentication.",
      text: "Security code: 7392018",
      html: '<script>x()</script><p>Security code: <b>7392018</b></p>',
      otp: null,
      receivedAt: now - 1000,
    });
    const plainRec = makeMail(plainId, {
      from: "Team <info@service.example>",
      subject: "Notification",
      preview: "No code here.",
      text: "Plain body <script>noop</script>",
      html: "",
      otp: null,
      receivedAt: now - 2000,
    });
    const tagged = makeMail(tagId, { tag: "alias", receivedAt: now - 500 });
    const bulk = Array.from({ length: 22 }, (_, i) => makeMail(
      `20000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
      { from: `Sender ${i} <s${i}@example.com>`, subject: `Update ${i}`, preview: `Line ${i}`, text: `Body ${i}`, otp: null, receivedAt: now - 10_000 - i * 1000 },
    ));
    const all = [tagged, msRec, plainRec, ...bulk];
    const byId = new Map(all.map((r) => [r.id, r]));

    globalThis.fetch = async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/api/mail/messages") {
        return jsonResponse({ ok: true, revision: 5, messages: all, data: msRec });
      }
      const rec = byId.get(parsed.searchParams.get("id"));
      return rec ? jsonResponse({ ok: true, data: rec }) : new Response("Not found", { status: 404 });
    };

    const inbox = await otpLookup.microsoftInbox(TARGET, { summaryOnly: true });
    assert.equal(inbox.found, true);
    assert.equal(inbox.mailToken, "");
    assert.equal(inbox.emails.length, 20);
    assert.equal(inbox.emails[0].id, msId);
    assert.equal(inbox.emails[0].otp, "7392018");
    assert.equal(inbox.emails[1].id, plainId);
    assert.equal(inbox.emails[1].otp, null);

    const htmlPrev = await otpLookup.microsoftPreview(TARGET, msId, { includeText: true });
    assert.ok(htmlPrev.includes("<b>7392018</b>"));
    assert.ok(!htmlPrev.includes("<script>"));

    assert.equal(await otpLookup.microsoftPreview(TARGET, plainId, { includeText: false }), null);
    const txtPrev = await otpLookup.microsoftPreview(TARGET, plainId, { includeText: true });
    assert.ok(txtPrev.includes("Plain body &lt;script&gt;noop&lt;/script&gt;"));
    assert.equal(await otpLookup.microsoftPreview(TARGET, tagId, { includeText: true }), null);
  });
});

test("worker latestOtp supports Muse provider and keeps Higgsfield and Muse caches isolated", async () => {
  await withWorkerEnv({}, async () => {
    const now = Date.now();
    const museMail = makeMail(NEW_ID, {
      from: "Muse <noreply@muse.ai>",
      subject: "Verify your email",
      otp: "048291",
      text: "Your Muse verification code is 048291.",
      receivedAt: now - 1000,
    });
    const hfMail = makeMail(OLD_ID, {
      from: "Higgsfield <noreply@higgsfield.ai>",
      subject: "Verification code",
      otp: "918273",
      text: "Your verification code: 918273.",
      receivedAt: now - 5000,
    });

    globalThis.fetch = async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/api/mail/messages") {
        return jsonResponse({
          ok: true,
          revision: 1,
          messages: [
            { id: museMail.id, from: "Muse <noreply@muse…", subject: museMail.subject, receivedAt: museMail.receivedAt },
            { id: hfMail.id, from: hfMail.from, subject: hfMail.subject, receivedAt: hfMail.receivedAt },
          ],
          data: parsed.searchParams.get("known") ? null : museMail,
        });
      }
      if (parsed.pathname === "/api/mail/message") {
        const id = parsed.searchParams.get("id");
        return jsonResponse({ ok: true, data: id === museMail.id ? museMail : hfMail });
      }
      return new Response("Not found", { status: 404 });
    };

    // Higgsfield queries first (would see truncated muse sender, fetch it, mark SKIP in higgsfield cache)
    const hfRes = await otpLookup.latestOtp(TARGET, { provider: "higgsfield" });
    assert.equal(hfRes.found, true);
    assert.equal(hfRes.otp, "918273");

    // Muse queries next on the exact same inbox and must NOT hit Higgsfield's SKIP cache
    const museRes = await otpLookup.latestOtp(TARGET, { provider: "muse" });
    assert.equal(museRes.found, true);
    assert.equal(museRes.otp, "048291");

    // Higgsfield still returns its own code
    const hfAgain = await otpLookup.latestOtp(TARGET, { provider: "higgsfield" });
    assert.equal(hfAgain.otp, "918273");

    // Muse also supports Meta Account emails (6-digit login and 8-digit reset codes)
    workerMail.close();
    const metaReset = makeMail(NEW_ID, {
      from: "Meta <notification@email.meta.com>",
      subject: "Your password reset request",
      otp: null,
      text: "",
      html: "<p>Confirmation code</p><b>44560072</b>",
      receivedAt: now - 500,
    });
    globalThis.fetch = async () => jsonResponse({
      ok: true,
      revision: 2,
      messages: [{ id: metaReset.id, from: metaReset.from, subject: metaReset.subject, receivedAt: metaReset.receivedAt }],
      data: metaReset,
    });
    const metaRes = await otpLookup.latestOtp(TARGET, { provider: "muse" });
    assert.equal(metaRes.found, true);
    assert.equal(metaRes.otp, "44560072");
  });
});
