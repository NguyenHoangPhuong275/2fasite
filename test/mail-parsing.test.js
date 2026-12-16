import assert from "node:assert/strict";
import test from "node:test";
import {
  EMAIL_BODY_LIMIT,
  PREVIEW_CSP,
  emailPlainText,
  renderEmailPreview,
} from "../api/_mail/email-preview.js";
import {
  decodeStr,
  extractBodyAndOtp,
  extractInboxOtp,
  extractSubjectOtp,
  extractWorkerOtp,
  hasSubjectOtp,
  isDirectHiggsfieldSender,
  isDirectProviderSender,
  isHiggsfieldMessage,
  isProviderMessage,
  matchHiggsfieldRecipient,
  matchProviderRecipient,
  parseMimeMessage,
  receivedAt,
} from "../api/_mail/parsing.js";

test("decodes RFC 2047 headers and multipart MIME with base64, quoted-printable, and attachment skip", () => {
  assert.equal(decodeStr("=?UTF-8?B?TcOjIHjDoWMgbWluaDogMDEyMzQ1?="), "Mã xác minh: 012345");
  assert.equal(decodeStr("=?UTF-8?Q?Verify_code_=3D_041863?="), "Verify code = 041863");

  const rawMime = [
    "From: Higgsfield <noreply@higgsfield.ai>",
    "To: reader@icloud.com",
    "Subject: =?UTF-8?B?VmVyaWZpY2F0aW9uIGNvZGU=?=",
    "Date: Tue, 24 Nov 2026 06:04:39 +0000",
    'Content-Type: multipart/mixed; boundary="b1"',
    "",
    "--b1",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Disposition: attachment; filename=secret.txt",
    "",
    "Verification code: 999999",
    "--b1",
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("<style>.x{color:#888888}</style><p>Verification code</p><b>012345</b>", "utf8").toString("base64"),
    "--b1--",
  ].join("\r\n");

  const msg = parseMimeMessage(rawMime);
  assert.equal(isHiggsfieldMessage(msg), true);
  assert.deepEqual(matchHiggsfieldRecipient(msg, "reader@icloud.com"), ["reader@icloud.com"]);
  const { otp } = extractBodyAndOtp(msg);
  assert.equal(otp, "012345");
  assert.equal(receivedAt(msg, '199 (INTERNALDATE "24-Nov-2026 06:04:39 +0000")'), Date.UTC(2026, 10, 24, 6, 4, 39) / 1000);
});

test("validates Higgsfield direct senders, iCloud HME relay auth, and rejects +tag", () => {
  assert.equal(isDirectHiggsfieldSender("Higgsfield <noreply@higgsfield.ai>", "reader@kenjaku.online"), true);
  assert.equal(isDirectHiggsfieldSender("notifications@team.higgsfield.ai", "reader@kenjaku.online"), true);
  assert.equal(isDirectHiggsfieldSender("Higgsfield <fake@evil.example>", "reader@kenjaku.online"), false);
  assert.equal(isDirectHiggsfieldSender("noreply@higgsfield.ai.evil.com", "reader@kenjaku.online"), false);
  assert.equal(isDirectHiggsfieldSender("a@higgsfield.ai, b@higgsfield.ai", "reader@kenjaku.online"), false);
  assert.equal(isDirectHiggsfieldSender("noreply@higgsfield.ai\r\nBcc: x@y.com", "reader@kenjaku.online"), false);
  assert.equal(isDirectHiggsfieldSender("noreply@higgsfield.ai", "reader+tag@kenjaku.online"), false);

  const hmeMsg = parseMimeMessage([
    "From: Higgsfield via iCloud <noreply_higgsfield_ai@icloud.com>",
    "To: alias@icloud.com",
    "X-ICLOUD-HME: p=alias@icloud.com; s=noreply@higgsfield.ai",
    "Authentication-Results: dkim-verifier.icloud.com; dkim=pass header.d=higgsfield.ai",
    "Subject: 702017 is your verification code",
    "",
    "Code: 702017",
  ].join("\r\n"));
  assert.equal(isHiggsfieldMessage(hmeMsg), true);
  assert.equal(extractSubjectOtp(hmeMsg), "702017");

  const forgedHme = parseMimeMessage([
    "From: Higgsfield via iCloud <noreply_higgsfield_ai@icloud.com>",
    "To: alias@icloud.com",
    "X-ICLOUD-HME: p=alias@icloud.com; s=noreply@higgsfield.ai",
    "Authentication-Results: dkim-verifier.icloud.com; dkim=fail header.d=higgsfield.ai",
    "",
    "Code: 702017",
  ].join("\r\n"));
  assert.equal(isHiggsfieldMessage(forgedHme), false);

  const plusTagMsg = parseMimeMessage([
    "From: Higgsfield <noreply@higgsfield.ai>",
    "To: reader@icloud.com",
    "Delivered-To: reader+tag@icloud.com",
    "",
    "Code: 123456",
  ].join("\r\n"));
  assert.equal(isHiggsfieldMessage(plusTagMsg), false);
});

test("extracts unambiguous Higgsfield 6-digit OTPs and Microsoft 6-8 digit inbox OTPs", () => {
  assert.equal(
    extractWorkerOtp({
      subject: "Verification code",
      text: "Open in HTML viewer.",
      html: "<style>.x{color:#123456}</style><p>Verification code</p><b>012345</b>",
    }),
    "012345",
  );
  assert.equal(
    extractWorkerOtp({
      subject: "009876 is your sign-in code",
      text: "Sign in to your account.",
      html: "",
    }),
    "009876",
  );
  assert.equal(
    extractWorkerOtp({
      subject: "Verification",
      text: "Verification code: 012345. Security code: 654321.",
      html: "",
    }),
    null,
  );
  assert.equal(
    extractInboxOtp({
      subject: "Microsoft account security code",
      text: "",
      html: "<p>Use security code <b>7392018</b> for Microsoft account authentication.</p>",
    }),
    "7392018",
  );
});

test("sanitizes HTML preview with strict CSP, handles unclosed head, and themes plain text", () => {
  const dirtyHtml = [
    "<head><title>Hidden Title</title><body>",
    "<script>evil()</script>",
    "<svg><onload=alert(1)></svg>",
    '<iframe src="https://evil.example/frame"></iframe>',
    '<div style="background:url(https://evil.example/track.png)">ignored style</div>',
    '<p style="color:#222">Hello</p>',
    '<a href="https://github.com/settings/security?code=abc">Verify Device</a>',
    '<a href="http://insecure.example/bad">Insecure</a>',
    '<a href="https://user:pass@evil.example/cred">Cred</a>',
    '<a href="https://evil.example:8443/port">Port</a>',
    '<img src="https://avatars.githubusercontent.com/u/9919?s=64" alt="GitHub">',
    '<img src="http://insecure.example/logo.png" alt="Blocked">',
    "</body>",
  ].join("");

  const html = renderEmailPreview(dirtyHtml);
  assert.ok(PREVIEW_CSP.includes("frame-ancestors 'self'"));
  assert.ok(html.includes('<html lang="en">'));
  assert.ok(html.includes('href="https://github.com/settings/security?code=abc"'));
  assert.ok(html.includes('target="_blank"'));
  assert.ok(html.includes('rel="noopener noreferrer"'));
  assert.ok(html.includes('src="https://avatars.githubusercontent.com/u/9919?s=64"'));
  assert.ok(html.includes('referrerpolicy="no-referrer"'));
  assert.ok(html.includes("Hello"));
  assert.ok(!html.includes("Hidden Title"));
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<svg>"));
  assert.ok(!html.includes("<iframe"));
  assert.ok(!html.includes("url("));
  assert.ok(!html.includes("http://insecure.example"));
  assert.ok(!html.includes("user:pass"));
  assert.ok(!html.includes(":8443"));

  const plain = renderEmailPreview("", { text: "Plain <script>x</script>", truncated: true });
  assert.ok(plain.includes('<html lang="vi">'));
  assert.ok(plain.includes("background:#251719"));
  assert.ok(plain.includes("Plain &lt;script&gt;x&lt;/script&gt;"));
  assert.ok(plain.includes("rút gọn"));

  const longText = emailPlainText({ text: "a".repeat(EMAIL_BODY_LIMIT + 50) });
  assert.equal(longText.text.length, EMAIL_BODY_LIMIT);
  assert.equal(longText.truncated, true);
});

test("validates Muse direct senders, Meta account senders, subdomains, iCloud HME relay, and isolates from Higgsfield", () => {
  assert.equal(isDirectProviderSender("Muse <noreply@muse.ai>", "reader@kenjaku.online", "muse"), true);
  assert.equal(isDirectProviderSender("notifications@mail.muse.ai", "reader@kenjaku.online", "muse"), true);
  assert.equal(isDirectProviderSender("Meta <notification@email.meta.com>", "reader@kenjaku.online", "muse"), true);
  assert.equal(isDirectProviderSender("Meta <security@account.meta.com>", "reader@kenjaku.online", "muse"), true);
  assert.equal(isDirectProviderSender("Muse <noreply@muse.ai>", "reader@kenjaku.online", "higgsfield"), false);
  assert.equal(isDirectProviderSender("Meta <notification@email.meta.com>", "reader@kenjaku.online", "higgsfield"), false);
  assert.equal(isDirectProviderSender("Higgsfield <noreply@higgsfield.ai>", "reader@kenjaku.online", "muse"), false);
  assert.equal(isDirectProviderSender("noreply@fakemuse.ai", "reader@kenjaku.online", "muse"), false);
  assert.equal(isDirectProviderSender("noreply@muse.ai.evil.com", "reader@kenjaku.online", "muse"), false);
  assert.equal(isDirectProviderSender("noreply@fakemeta.com", "reader@kenjaku.online", "muse"), false);
  assert.equal(isDirectProviderSender("noreply@meta.com.evil.com", "reader@kenjaku.online", "muse"), false);
  assert.equal(isDirectProviderSender("noreply@muse.com", "reader@kenjaku.online", "muse"), false);
  assert.equal(isDirectProviderSender("noreply@muse.ai", "reader+tag@kenjaku.online", "muse"), false);
  assert.throws(() => isDirectProviderSender("noreply@muse.ai", "reader@kenjaku.online", "unknown"));

  const metaLogin = parseMimeMessage([
    "From: Meta <notification@email.meta.com>",
    "To: alias@icloud.com",
    "Subject: Use code 515123 to log in",
    "",
    "Login code 515123",
  ].join("\r\n"));
  assert.equal(isProviderMessage(metaLogin, "muse"), true);
  assert.equal(isProviderMessage(metaLogin, "higgsfield"), false);
  assert.equal(extractSubjectOtp(metaLogin, { allowExtendedDigits: true }), "515123");
  assert.equal(hasSubjectOtp({ subject: "Use code 515123 to log in" }, { allowExtendedDigits: true }), true);
  assert.equal(hasSubjectOtp({ subject: "Use code 44560072 to verify" }, { allowExtendedDigits: true }), true);
  assert.equal(hasSubjectOtp({ subject: "Use code 44560072 to verify" }, { allowExtendedDigits: false }), false);

  const metaReset = parseMimeMessage([
    "From: Meta <notification@email.meta.com>",
    "To: alias@icloud.com",
    "Subject: Your password reset request",
    "",
    "Enter the following confirmation code to continue: Confirmation code 44560072",
  ].join("\r\n"));
  assert.equal(extractBodyAndOtp(metaReset, { allowExtendedDigits: true }).otp, "44560072");
  assert.equal(extractBodyAndOtp(metaReset, { allowExtendedDigits: false }).otp, null);

  const museHme = parseMimeMessage([
    "From: Muse via iCloud <noreply_muse_ai@icloud.com>",
    "To: alias@icloud.com",
    "X-ICLOUD-HME: p=alias@icloud.com; s=noreply@muse.ai",
    "Authentication-Results: dkim-verifier.icloud.com; dkim=pass header.d=muse.ai",
    "Subject: 384920 is your Muse verification code",
    "",
    "Your Muse verification code is 384920.",
  ].join("\r\n"));
  assert.equal(isProviderMessage(museHme, "muse"), true);
  assert.equal(isProviderMessage(museHme, "higgsfield"), false);
  assert.deepEqual(matchProviderRecipient(museHme, "alias@icloud.com", "muse"), ["alias@icloud.com"]);
  assert.equal(matchProviderRecipient(museHme, "alias@icloud.com", "higgsfield"), null);
  assert.equal(extractSubjectOtp(museHme), "384920");

  const forgedMuseHme = parseMimeMessage([
    "From: Muse via iCloud <noreply_muse_ai@icloud.com>",
    "To: alias@icloud.com",
    "X-ICLOUD-HME: p=alias@icloud.com; s=noreply@muse.ai",
    "Authentication-Results: dkim-verifier.icloud.com; dkim=fail header.d=muse.ai",
    "",
    "Code: 384920",
  ].join("\r\n"));
  assert.equal(isProviderMessage(forgedMuseHme, "muse"), false);
});
