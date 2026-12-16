import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as config from "../api/_mail/config.js";
import { ConfigurationError, ServiceError } from "../api/_mail/errors.js";
import * as otpLookup from "../api/_mail/otp-lookup.js";
import * as outlookMail from "../api/_mail/outlook-mail.js";

const EMAIL = "reader@outlook.com";
const PASSWORD = "secret-password";
const REFRESH = "M.C549_BL2.0.U.FakeRefreshTokenForUnitTest$$";
const CLIENT_ID = "9e5f94bc-e8a4-4e73-b8be-63364c29d753";
const FULL_LINE = `${EMAIL}|${PASSWORD}|${REFRESH}|${CLIENT_ID}`;

function isoAgo(seconds = 30) {
  return new Date(Date.now() - seconds * 1000).toISOString();
}

function graphMsg(id = "AQMkOtp001==", overrides = {}) {
  return {
    id,
    subject: "041863 is your verification code",
    from: { emailAddress: { name: "Higgsfield AI", address: "notifications@higgsfield.ai" } },
    toRecipients: [{ emailAddress: { name: EMAIL, address: EMAIL } }],
    ccRecipients: [],
    receivedDateTime: isoAgo(30),
    isDraft: false,
    bodyPreview: "Your verification code is 041863.",
    body: { contentType: "html", content: "<p>Verification code</p><b>041863</b>" },
    internetMessageHeaders: [],
    ...overrides,
  };
}

function withOutlookTestEnv(fn) {
  const originalFetch = globalThis.fetch;
  config.setEnvFilePath(path.join(config.PROJECT_ROOT, "__nonexistent_outlook_test.env"));
  outlookMail.setDefaultAccountsFile(path.join(config.PROJECT_ROOT, "__nonexistent_mail.txt"));
  outlookMail.close();
  const prevInline = process.env.OUTLOOK_ACCOUNTS;
  const prevFile = process.env.OUTLOOK_ACCOUNTS_FILE;
  delete process.env.OUTLOOK_ACCOUNTS;
  delete process.env.OUTLOOK_ACCOUNTS_FILE;

  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = originalFetch;
      outlookMail.close();
      outlookMail.setDefaultAccountsFile(null);
      config.setEnvFilePath(null);
      if (prevInline === undefined) delete process.env.OUTLOOK_ACCOUNTS;
      else process.env.OUTLOOK_ACCOUNTS = prevInline;
      if (prevFile === undefined) delete process.env.OUTLOOK_ACCOUNTS_FILE;
      else process.env.OUTLOOK_ACCOUNTS_FILE = prevFile;
    });
}

function jsonResp(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("parses 4-part, 3-part, BOM, and mail.txt stat-cached accounts while redacting secrets", async () => {
  await withOutlookTestEnv(() => {
    const p4 = outlookMail.parseAccountLine(`\ufeff ${EMAIL.toUpperCase()} | ${PASSWORD} | ${REFRESH} | ${CLIENT_ID} | extra `, { strict: true });
    assert.equal(p4.email, EMAIL);
    assert.equal(p4.refreshToken, REFRESH);
    assert.equal(p4.clientId, CLIENT_ID);
    assert.ok(!JSON.stringify(p4).includes(REFRESH));
    assert.ok(!String(p4).includes(REFRESH));

    const p3Default = outlookMail.parseAccountLine(`${EMAIL}|${PASSWORD}|${REFRESH}`, { strict: true });
    assert.equal(p3Default.clientId, outlookMail.DEFAULT_CLIENT_ID);

    const p3NoPwd = outlookMail.parseAccountLine(`${EMAIL}|${REFRESH}|${CLIENT_ID}`, { strict: true });
    assert.equal(p3NoPwd.refreshToken, REFRESH);
    assert.equal(p3NoPwd.clientId, CLIENT_ID);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dovie-mail-"));
    try {
      const mailTxt = path.join(tmpDir, "mail.txt");
      fs.writeFileSync(mailTxt, `# comment\n${FULL_LINE}\n`, "utf8");
      outlookMail.setDefaultAccountsFile(mailTxt);

      const resolved = otpLookup.resolveLookup(EMAIL);
      assert.equal(resolved.target, EMAIL);
      assert.equal(resolved.account.refreshToken, REFRESH);

      const twoPart = otpLookup.resolveLookup(`${EMAIL}|${PASSWORD}`);
      assert.equal(twoPart.target, EMAIL);
      assert.equal(twoPart.account.refreshToken, REFRESH);

      // Inline OUTLOOK_ACCOUNTS overrides file and is cached
      const inlineRefresh = "M.C549_BL2.0.U.InlineOverrideToken$$";
      process.env.OUTLOOK_ACCOUNTS = `${EMAIL}|${PASSWORD}|${inlineRefresh}|${CLIENT_ID}`;
      const overridden = otpLookup.resolveLookup(EMAIL);
      assert.equal(overridden.account.refreshToken, inlineRefresh);
      assert.strictEqual(outlookMail.configuredAccount(EMAIL), overridden.account);

      // Removing inline + deleting mail.txt clears cached file accounts cleanly
      delete process.env.OUTLOOK_ACCOUNTS;
      fs.unlinkSync(mailTxt);
      assert.equal(outlookMail.configuredAccount(EMAIL), null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test("rejects +tag, bare unconfigured outlook, and invalid tokens", async () => {
  await withOutlookTestEnv(() => {
    for (const bad of [
      `${EMAIL}|${PASSWORD}`,
      `reader+tag@outlook.com|${PASSWORD}|${REFRESH}|${CLIENT_ID}`,
      `${EMAIL}|${PASSWORD}||`,
      `${EMAIL}|${PASSWORD}|token with spaces|${CLIENT_ID}`,
      `${EMAIL}|${PASSWORD}|${REFRESH}|invalid-uuid`,
      EMAIL,
    ]) {
      assert.throws(() => otpLookup.resolveLookup(bad));
    }
  });
});

test("deduplicates concurrent token refresh, retries on 401, and enforces 15m freshness", async () => {
  await withOutlookTestEnv(async () => {
    let tokenCalls = 0;
    let firstGraph401 = true;
    const msg = graphMsg();
    const stale = graphMsg("AQMkStale==", { subject: "777888 is your verification code", receivedDateTime: isoAgo(20 * 60), body: { contentType: "text", content: "Code: 777888" } });

    globalThis.fetch = async (url) => {
      const str = String(url);
      if (str === outlookMail.TOKEN_URL) {
        tokenCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return jsonResp({ access_token: `tok-${tokenCalls}`, refresh_token: "M.ROTATED", expires_in: 3600 });
      }
      if (firstGraph401) {
        firstGraph401 = false;
        return jsonResp({ error: { code: "InvalidAuthenticationToken" } }, 401);
      }
      if (str.includes("/me/messages?")) {
        return jsonResp({ value: [msg, stale].map(({ body, ...rest }) => rest) });
      }
      return jsonResp(msg);
    };

    const [r1, r2] = await Promise.all([
      otpLookup.latestOtp(FULL_LINE),
      otpLookup.latestOtp(FULL_LINE),
    ]);
    assert.equal(r1.found, true);
    assert.equal(r1.otp, "041863");
    assert.equal(r2.otp, "041863");
    // 1 initial single-flight + 1 refresh after 401
    assert.equal(tokenCalls, 2);

    // Auth failure returns 401 without leaking refresh_token
    outlookMail.close();
    globalThis.fetch = async () => jsonResp({ error: "invalid_grant", error_description: REFRESH }, 400);
    await assert.rejects(
      () => otpLookup.latestOtp(FULL_LINE),
      (err) => err instanceof ServiceError && err.status === 401 && !err.message.includes(REFRESH),
    );

    // 403 Graph permission error raises ConfigurationError
    outlookMail.close();
    globalThis.fetch = async (url) => (
      String(url) === outlookMail.TOKEN_URL
        ? jsonResp({ access_token: "tok", expires_in: 3600 })
        : jsonResp({ error: { code: "ErrorAccessDenied" } }, 403)
    );
    await assert.rejects(() => otpLookup.latestOtp(FULL_LINE), ConfigurationError);
  });
});

test("outlook microsoftInbox caps at 20, skips drafts/+tag, issues mailToken, and previews HTML/text", async () => {
  await withOutlookTestEnv(async () => {
    const messages = [
      graphMsg("AQMkDraft==", { isDraft: true, receivedDateTime: isoAgo(5) }),
      graphMsg("AQMkPlus==", {
        toRecipients: [{ emailAddress: { name: "Alias", address: "reader+tag@outlook.com" } }],
        receivedDateTime: isoAgo(8),
      }),
      graphMsg("AQMkSec==", {
        from: { emailAddress: { name: "Microsoft", address: "security@accountprotection.microsoft.com" } },
        subject: "Microsoft security code",
        bodyPreview: "Use security code 7392018 to verify.",
        body: { contentType: "html", content: '<script>x()</script><p>Code: <b>7392018</b></p>' },
        receivedDateTime: isoAgo(10),
      }),
      graphMsg("AQMkText==", {
        from: null,
        subject: "   ",
        bodyPreview: "Plain text line",
        body: { contentType: "text", content: "Hello <script>bad</script>" },
        receivedDateTime: isoAgo(15),
      }),
      ...Array.from({ length: 22 }, (_, i) => graphMsg(`AQMkBulk${i}==`, {
        from: { emailAddress: { name: `Sender ${i}`, address: `s${i}@example.com` } },
        subject: `Item ${i}`,
        bodyPreview: `Preview ${i}`,
        body: { contentType: "text", content: `Body ${i}` },
        receivedDateTime: isoAgo(60 + i * 10),
      })),
    ];
    const byId = new Map(messages.map((m) => [m.id, m]));

    globalThis.fetch = async (url) => {
      const str = String(url);
      if (str === outlookMail.TOKEN_URL) {
        return jsonResp({ access_token: "tok", expires_in: 3600 });
      }
      if (str.includes("/me/messages?")) {
        return jsonResp({ value: messages.map(({ body, ...rest }) => rest) });
      }
      const id = decodeURIComponent(new URL(str).pathname.split("/").pop());
      return byId.has(id) ? jsonResp(byId.get(id)) : jsonResp({ error: "not found" }, 404);
    };

    const inbox = await otpLookup.microsoftInbox(FULL_LINE, { summaryOnly: true });
    assert.equal(inbox.found, true);
    assert.equal(inbox.emails.length, 20);
    assert.ok(inbox.mailToken.length >= 16);
    assert.equal(inbox.emails[0].id, "AQMkSec==");
    assert.equal(inbox.emails[0].otp, "7392018");
    assert.equal(inbox.emails[1].from, "Không rõ người gửi");
    assert.equal(inbox.emails[1].subject, "(Không có tiêu đề)");

    const htmlPrev = await otpLookup.microsoftPreview(EMAIL, "AQMkSec==", {
      mailToken: inbox.mailToken,
      includeText: true,
    });
    assert.ok(htmlPrev.includes("<b>7392018</b>"));
    assert.ok(!htmlPrev.includes("<script>"));

    const txtPrev = await otpLookup.microsoftPreview(EMAIL, "AQMkText==", {
      mailToken: inbox.mailToken,
      includeText: true,
    });
    assert.ok(txtPrev.includes("Hello &lt;script&gt;bad&lt;/script&gt;"));

    assert.equal(
      await otpLookup.microsoftPreview("other@outlook.com", "AQMkSec==", { mailToken: inbox.mailToken }),
      null,
    );
  });
});

test("outlook latestOtp supports Muse provider and isolates message cache from Higgsfield while sharing OAuth2 token", async () => {
  await withOutlookTestEnv(async () => {
    let tokenCalls = 0;
    const museMsg = graphMsg("AQMkMuse01==", {
      subject: "529104 is your Muse verification code",
      from: { emailAddress: { name: "Muse", address: "noreply@muse.ai" } },
      bodyPreview: "Your Muse code is 529104.",
      body: { contentType: "text", content: "Your Muse verification code is 529104." },
      receivedDateTime: isoAgo(10),
    });
    const hfMsg = graphMsg("AQMkHf01==", {
      subject: "041863 is your verification code",
      from: { emailAddress: { name: "Higgsfield AI", address: "notifications@higgsfield.ai" } },
      body: { contentType: "html", content: "<p>Verification code</p><b>041863</b>" },
      receivedDateTime: isoAgo(25),
    });
    const byId = new Map([[museMsg.id, museMsg], [hfMsg.id, hfMsg]]);

    globalThis.fetch = async (url) => {
      const str = String(url);
      if (str === outlookMail.TOKEN_URL) {
        tokenCalls += 1;
        return jsonResp({ access_token: "shared-tok", expires_in: 3600 });
      }
      if (str.includes("/me/messages?")) {
        return jsonResp({ value: [museMsg, hfMsg].map(({ body, ...rest }) => rest) });
      }
      const id = decodeURIComponent(new URL(str).pathname.split("/").pop());
      return byId.has(id) ? jsonResp(byId.get(id)) : jsonResp({ error: "not found" }, 404);
    };

    const hfRes = await otpLookup.latestOtp(FULL_LINE, { provider: "higgsfield" });
    const museRes = await otpLookup.latestOtp(FULL_LINE, { provider: "muse" });

    assert.equal(hfRes.found, true);
    assert.equal(hfRes.otp, "041863");
    assert.equal(museRes.found, true);
    assert.equal(museRes.otp, "529104");
    assert.equal(tokenCalls, 1, "OAuth2 access token is reused across providers");
  });
});
