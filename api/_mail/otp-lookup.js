import { ConfigurationError } from "./errors.js";
import { OTP_MAX_AGE_SECONDS } from "./http.js";
import * as outlookMail from "./outlook-mail.js";
import { EMAIL_PATTERN, resolveOtpProvider } from "./parsing.js";
import * as workerMail from "./worker-mail.js";

const ICLOUD_DOMAINS = new Set(["icloud.com", "me.com", "mac.com"]);

function domainOf(email) {
  return email.slice(email.lastIndexOf("@") + 1);
}

function resolveTwoPartEmailPassword(raw) {
  const parts = raw.split("|").map((part) => part.trim());
  if (parts.length !== 2 || !parts[0]) {
    return null;
  }
  const target = parts[0].toLowerCase();
  if (target.length > 254 || !EMAIL_PATTERN.test(target)) {
    return null;
  }
  const domain = domainOf(target);
  if (ICLOUD_DOMAINS.has(domain) || workerMail.configuredDomains().has(domain)) {
    return { target, account: null };
  }
  const account = outlookMail.configuredAccount(target);
  if (account) {
    return { target, account };
  }
  return null;
}

export function resolveLookup(value) {
  const raw = String(value || "").trim().replace(/^\ufeff+/, "");
  if (raw.includes("\r") || raw.includes("\n")) {
    throw new Error("Dán địa chỉ email hợp lệ, không có +tag.");
  }
  if (raw.includes("|")) {
    const twoPart = resolveTwoPartEmailPassword(raw);
    if (twoPart) {
      return twoPart;
    }
    const account = outlookMail.parseAccountLine(raw, { strict: true });
    return { target: account.email, account };
  }

  const target = raw.toLowerCase();
  if (target.length > 254 || !EMAIL_PATTERN.test(target)) {
    throw new Error("Dán địa chỉ email hợp lệ, không có +tag.");
  }
  const domain = domainOf(target);
  if (ICLOUD_DOMAINS.has(domain) || workerMail.configuredDomains().has(domain)) {
    return { target, account: null };
  }
  const account = outlookMail.configuredAccount(target);
  if (account) {
    return { target, account };
  }
  if (outlookMail.isOutlookDomain(domain)) {
    throw new Error("Dán đủ chuỗi email|pass|refresh_token|client_id cho hộp thư Outlook/Hotmail.");
  }
  throw new Error("Mail không tìm thấy, vui lòng kiểm tra lại.");
}

export function lookupTarget(value) {
  return resolveLookup(value).target;
}

export async function latestOtp(value, { maxAgeSeconds = OTP_MAX_AGE_SECONDS, provider = "higgsfield" } = {}) {
  const providerConfig = resolveOtpProvider(provider);
  const { target, account } = resolveLookup(value);
  if (account) {
    return outlookMail.latestOtp(account, { maxAgeSeconds, provider: providerConfig.id });
  }
  if (ICLOUD_DOMAINS.has(domainOf(target))) {
    const imapReader = await import("./imap-reader.js");
    return imapReader.latestOtp(target, { maxAgeSeconds, provider: providerConfig.id });
  }
  return workerMail.latestOtp(target, { maxAgeSeconds, provider: providerConfig.id });
}

export async function microsoftInbox(value, { summaryOnly = false } = {}) {
  const { target, account } = resolveLookup(value);
  if (account) {
    return outlookMail.microsoftInbox(account, { summaryOnly });
  }
  if (workerMail.configuredDomains().has(domainOf(target))) {
    return workerMail.microsoftInbox(target, { summaryOnly });
  }
  throw new ConfigurationError(
    "Chế độ hộp thư Microsoft hỗ trợ email Worker Mail, chuỗi email|pass|refresh_token|client_id hoặc email đã lưu trong mail.txt.",
  );
}

export async function microsoftPreview(value, messageId, { mailToken = "", includeText = false } = {}) {
  if (mailToken) {
    const normalized = outlookMail.normalizeEmail(value);
    return outlookMail.microsoftPreview(normalized, messageId, { mailToken, includeText });
  }
  const { target, account } = resolveLookup(value);
  if (account) {
    return outlookMail.microsoftPreview(target, messageId, { account, includeText });
  }
  if (workerMail.configuredDomains().has(domainOf(target))) {
    return workerMail.microsoftPreview(target, messageId, { includeText });
  }
  return null;
}
