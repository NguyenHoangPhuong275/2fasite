import { ConfigurationError, ServiceError } from "./errors.js";
import {
  FETCH_USER_AGENT,
  LOOKUP_TIMEOUT_MS,
  MICROSOFT_INBOX_LIMIT,
  OTP_MAX_AGE_SECONDS,
  cancelResponseBody,
  publicOtpResult,
  withAbortTimeout,
} from "./http.js";
import {
  SKIP_PARSED,
  buildInboxItem,
  fetchDetailWaves,
  minStampFromMaxAge,
  renderContentPreview,
} from "./mailbox-utils.js";
import {
  DEFAULT_CLIENT_ID,
  TOKEN_URL,
  accessToken,
  clearAuthState,
  configuredAccount,
  graphFailure,
  invalidateAccessToken,
  isOutlookDomain,
  issuePreviewToken,
  normalizeEmail,
  parseAccountLine,
  readBoundedJson,
  resolvePreviewAccount,
  setDefaultAccountsFile,
} from "./outlook-auth.js";
import {
  RECIPIENT_HEADERS,
  RFC822_PREFIX_RE,
  addressHasPlusTag,
  extractProviderOtp,
  formatRfc2822Date,
  hasSubjectOtp,
  isDirectProviderSender,
  parseAddresses,
  resolveOtpProvider,
} from "./parsing.js";
import { ParsedMessageCache, cacheSignature } from "./worker-cache.js";

export {
  DEFAULT_CLIENT_ID,
  TOKEN_URL,
  configuredAccount,
  isOutlookDomain,
  normalizeEmail,
  parseAccountLine,
  setDefaultAccountsFile,
};

const GRAPH_BASE_URL = "https://graph.microsoft.com/v1.0";
const MESSAGE_LIMIT = 50;
const OTP_LIST_LIMIT = 30;
const MICROSOFT_LIST_LIMIT = 25;
const DETAIL_WAVE_SIZE = 4;

const OTP_LIST_SELECT = "id,subject,from,toRecipients,ccRecipients,receivedDateTime,isDraft";
const LIST_SELECT = "id,subject,from,toRecipients,ccRecipients,receivedDateTime,isDraft,bodyPreview";
const DETAIL_SELECT = "id,subject,from,toRecipients,ccRecipients,receivedDateTime,isDraft,body,internetMessageHeaders";

const GRAPH_ID_PATTERN = /^[A-Za-z0-9_+=-]{1,256}$/;
const CRLF_RE = /[\r\n]/;
const ADDR_QUOTE_NEEDED_RE = /[",<>@;:\\]/;
const BACKSLASH_RE = /\\/g;
const DQUOTE_RE = /"/g;
const WANTED_RECIPIENT_HEADERS = new Set(RECIPIENT_HEADERS.map((h) => h.toLowerCase()));

const messageCache = new ParsedMessageCache({ capacity: 256, ttlMs: 180_000 });

export function close() {
  clearAuthState();
  messageCache.clear();
}

function summarySignature(summary) {
  return cacheSignature(summary?.receivedDateTime, senderHeader(summary?.from), summary?.subject, null);
}

function getCachedSummary(scope, summary) {
  return messageCache.getByKey(scope, summary?.id, summarySignature(summary));
}

function putCachedSummary(scope, summary, parsed) {
  messageCache.putByKey(scope, summary?.id, summarySignature(summary), parsed);
}

async function graphGet(account, pathUrl, deadlineMs, { allowMissing = false } = {}) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await accessToken(account, deadlineMs);
    const remaining = deadlineMs - performance.now();
    if (remaining <= 0) {
      throw new ServiceError("Hộp thư Outlook phản hồi quá lâu.", {
        code: "timeout",
        status: 504,
        retryable: true,
      });
    }
    try {
      const outcome = await withAbortTimeout(Math.min(10_000, remaining), async (signal) => {
        const response = await globalThis.fetch(GRAPH_BASE_URL + pathUrl, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "User-Agent": FETCH_USER_AGENT,
          },
          redirect: "manual",
          signal,
        });
        const status = response.status;
        if (status === 401 && attempt === 0) {
          cancelResponseBody(response);
          invalidateAccessToken(account.scopeKey, token);
          return { retry: true, data: null };
        }
        if (status === 401) {
          cancelResponseBody(response);
          throw new ServiceError(
            "Phiên Outlook OAuth2 bị từ chối. Kiểm tra lại refresh_token.",
            { code: "outlook_auth", status: 401, retryable: false },
          );
        }
        if (status === 403) {
          cancelResponseBody(response);
          throw new ConfigurationError("Tài khoản Outlook này chưa có quyền đọc thư Microsoft Graph (Mail.Read).");
        }
        if (status === 404 && allowMissing) {
          cancelResponseBody(response);
          return { retry: false, data: null };
        }
        if (status !== 200) {
          cancelResponseBody(response);
          throw graphFailure();
        }
        return { retry: false, data: await readBoundedJson(response, deadlineMs) };
      });
      if (outcome.retry) continue;
      return outcome.data;
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      throw graphFailure();
    }
  }
  throw graphFailure();
}

function formatAddr(name, address) {
  if (!name) return address;
  if (ADDR_QUOTE_NEEDED_RE.test(name)) {
    const escaped = name.replace(BACKSLASH_RE, "\\\\").replace(DQUOTE_RE, '\\"');
    return `"${escaped}" <${address}>`;
  }
  return `${name} <${address}>`;
}

function senderHeader(fromField) {
  const emailObj = fromField && typeof fromField === "object" ? fromField.emailAddress : null;
  if (!emailObj || typeof emailObj !== "object") return "";
  const address = String(emailObj.address || "").trim();
  const name = String(emailObj.name || "").trim();
  if (!address || !address.includes("@") || CRLF_RE.test(address) || CRLF_RE.test(name)) {
    return "";
  }
  return formatAddr(name, address);
}

function recipientList(record, { includeInternetHeaders = false } = {}) {
  const addresses = [];
  for (const key of ["toRecipients", "ccRecipients"]) {
    const items = record?.[key];
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const addr = String(item?.emailAddress?.address || "").trim().toLowerCase();
      if (addr.includes("@") && !CRLF_RE.test(addr)) {
        addresses.push(addr);
      }
    }
  }
  if (includeInternetHeaders && Array.isArray(record?.internetMessageHeaders)) {
    for (const entry of record.internetMessageHeaders) {
      if (!entry || typeof entry !== "object") continue;
      const name = String(entry.name || "").trim().toLowerCase();
      const value = String(entry.value || "").trim();
      if (WANTED_RECIPIENT_HEADERS.has(name) && value) {
        const cleaned = value.replace(RFC822_PREFIX_RE, "");
        for (const parsed of parseAddresses([cleaned])) {
          if (parsed.address.includes("@")) {
            addresses.push(parsed.address.toLowerCase());
          }
        }
      }
    }
  }
  return addresses;
}

const hasPlusTag = (addresses) => addresses.some(addressHasPlusTag);

function recipientMatches(record, target, { allowEmptySummary = false } = {}) {
  const addresses = recipientList(record, { includeInternetHeaders: !allowEmptySummary });
  if (hasPlusTag(addresses)) return false;
  if (!addresses.length) return allowEmptySummary;
  return addresses.includes(target);
}

function receivedMs(value) {
  if (typeof value !== "string" || !value) return null;
  const stamp = Date.parse(value);
  if (!Number.isFinite(stamp) || stamp <= 0 || stamp > Date.now() + 60_000) return null;
  return stamp;
}

function bodyRecord(record) {
  const subject = typeof record?.subject === "string" ? record.subject : "";
  const body = record?.body && typeof record.body === "object" ? record.body : {};
  const contentType = String(body.contentType || "").trim().toLowerCase();
  const content = typeof body.content === "string" ? body.content : "";
  return {
    subject,
    text: contentType === "text" ? content : "",
    html: contentType === "html" ? content : "",
  };
}

async function listCandidates(account, deadlineMs, { limit = MESSAGE_LIMIT, select = LIST_SELECT } = {}) {
  const query = new URLSearchParams({
    $top: String(limit),
    $orderby: "receivedDateTime desc",
    $select: select,
  });
  const payload = await graphGet(account, `/me/messages?${query.toString()}`, deadlineMs);
  const messages = payload.value;
  if (!Array.isArray(messages)) throw graphFailure();

  const candidates = [];
  for (const item of messages) {
    if (!item || typeof item !== "object" || item.isDraft === true) continue;
    const stamp = receivedMs(item.receivedDateTime);
    const messageId = item.id;
    if (stamp === null || typeof messageId !== "string" || !GRAPH_ID_PATTERN.test(messageId)) continue;
    candidates.push({ stamp, item });
  }
  candidates.sort((a, b) => (b.stamp !== a.stamp ? b.stamp - a.stamp : b.item.id.localeCompare(a.item.id)));
  return {
    candidates: candidates.slice(0, limit).map((pair) => pair.item),
    searchLimited: messages.length >= limit,
  };
}

async function fetchDetail(account, messageId, deadlineMs) {
  if (typeof messageId !== "string" || !GRAPH_ID_PATTERN.test(messageId)) return null;
  const query = new URLSearchParams({ $select: DETAIL_SELECT });
  const detail = await graphGet(
    account,
    `/me/messages/${encodeURIComponent(messageId)}?${query.toString()}`,
    deadlineMs,
    { allowMissing: true },
  );
  if (!detail || typeof detail !== "object" || detail.id !== messageId || detail.isDraft === true) {
    return null;
  }
  return detail;
}

export async function latestOtp(account, { maxAgeSeconds = OTP_MAX_AGE_SECONDS, provider = "higgsfield" } = {}) {
  const providerConfig = resolveOtpProvider(provider);
  const deadlineMs = performance.now() + LOOKUP_TIMEOUT_MS;
  const target = account.email;
  const scope = `${providerConfig.id}\0${account.scopeKey}`;
  const { candidates, searchLimited } = await listCandidates(account, deadlineMs, {
    limit: OTP_LIST_LIMIT,
    select: OTP_LIST_SELECT,
  });
  const minStampMs = minStampFromMaxAge(maxAgeSeconds);

  let checked = 0;
  let staleCount = 0;
  const eligible = [];

  for (const summary of candidates) {
    if (!recipientMatches(summary, target, { allowEmptySummary: true })) continue;
    if (!isDirectProviderSender(senderHeader(summary.from), target, providerConfig)) continue;
    if (minStampMs !== null) {
      const stamp = receivedMs(summary.receivedDateTime);
      if (stamp !== null && stamp < minStampMs) {
        staleCount += 1;
        continue;
      }
    }
    eligible.push(summary);
  }

  let idx = 0;
  while (idx < eligible.length) {
    const summary = eligible[idx];
    const cached = getCachedSummary(scope, summary);
    if (cached !== null) {
      idx += 1;
      if (!cached._skip) {
        checked += 1;
        if (cached.otp) return publicOtpResult(target, cached);
      }
      continue;
    }

    let waveEnd = idx;
    const toFetch = [];
    const waveCacheHits = new Map();
    while (waveEnd < eligible.length && toFetch.length < DETAIL_WAVE_SIZE) {
      const wIdx = waveEnd;
      const wSummary = eligible[wIdx];
      waveEnd += 1;
      if (wIdx > idx) {
        const hit = getCachedSummary(scope, wSummary);
        if (hit !== null) {
          waveCacheHits.set(wIdx, hit);
          continue;
        }
      }
      toFetch.push(wSummary);
      if (hasSubjectOtp(wSummary, providerConfig)) break;
    }

    if (toFetch.length > 1) {
      await accessToken(account, deadlineMs);
    }
    const fetchedMap = await fetchDetailWaves(toFetch, {
      waveSize: DETAIL_WAVE_SIZE,
      getId: (w) => w.id,
      fetchOne: (fid) => fetchDetail(account, fid, deadlineMs),
    });

    while (idx < waveEnd) {
      const wIdx = idx;
      const wSummary = eligible[wIdx];
      idx += 1;
      if (waveCacheHits.has(wIdx)) {
        const hit = waveCacheHits.get(wIdx);
        if (!hit._skip) {
          checked += 1;
          if (hit.otp) return publicOtpResult(target, hit);
        }
        continue;
      }

      const detail = fetchedMap.get(wSummary.id) ?? null;
      if (!detail) continue;
      if (!recipientMatches(detail, target) || !isDirectProviderSender(senderHeader(detail.from), target, providerConfig)) {
        putCachedSummary(scope, wSummary, SKIP_PARSED);
        continue;
      }
      const stamp = receivedMs(detail.receivedDateTime);
      if (stamp === null) continue;
      if (minStampMs !== null && stamp < minStampMs) {
        staleCount += 1;
        continue;
      }

      checked += 1;
      const bodyFields = bodyRecord(detail);
      const code = extractProviderOtp(bodyFields, providerConfig);
      const parsed = {
        otp: code,
        subject: bodyFields.subject,
        receivedAt: stamp / 1000,
        date: formatRfc2822Date(stamp / 1000),
      };
      putCachedSummary(scope, wSummary, parsed);
      if (code) return publicOtpResult(target, parsed);
    }
  }

  let msg;
  if (checked) {
    msg = `Đã kiểm tra ${checked} thư, chưa có mã.`;
  } else if (staleCount) {
    msg = "Chưa có mã mới trong 15 phút qua.";
  } else {
    msg = "Chưa có mã mới.";
  }
  return { found: false, target, searchLimited, message: msg };
}

export async function microsoftInbox(account, { summaryOnly = false } = {}) {
  const deadlineMs = performance.now() + LOOKUP_TIMEOUT_MS;
  const target = account.email;
  const { candidates, searchLimited } = await listCandidates(account, deadlineMs, {
    limit: MICROSOFT_LIST_LIMIT,
    select: LIST_SELECT,
  });

  let validSummaries = candidates.filter((s) => !hasPlusTag(recipientList(s)));
  if (summaryOnly) {
    validSummaries = validSummaries.slice(0, MICROSOFT_INBOX_LIMIT);
  }

  let detailMap = new Map();
  if (!summaryOnly && validSummaries.length) {
    await accessToken(account, deadlineMs);
    detailMap = await fetchDetailWaves(validSummaries.slice(0, MICROSOFT_INBOX_LIMIT), {
      waveSize: DETAIL_WAVE_SIZE,
      getId: (s) => s.id,
      fetchOne: (mid) => fetchDetail(account, mid, deadlineMs),
    });
  }

  const emails = [];
  for (const summary of validSummaries) {
    let record = summary;
    if (!summaryOnly) {
      record = detailMap.has(summary.id)
        ? detailMap.get(summary.id)
        : await fetchDetail(account, summary.id, deadlineMs);
      if (!record || hasPlusTag(recipientList(record, { includeInternetHeaders: true }))) continue;
    }
    const stamp = receivedMs(record.receivedDateTime);
    if (stamp === null) continue;

    emails.push(buildInboxItem({
      id: record.id,
      sender: senderHeader(summary.from) || senderHeader(record.from) || "Không rõ người gửi",
      subject: typeof summary.subject === "string" && summary.subject.trim()
        ? summary.subject
        : "(Không có tiêu đề)",
      snippetRaw: typeof summary.bodyPreview === "string" ? summary.bodyPreview : "",
      stampMs: stamp,
      summaryOnly,
      content: summaryOnly ? null : bodyRecord(record),
    }));
    if (emails.length >= MICROSOFT_INBOX_LIMIT) break;
  }

  return {
    found: emails.length > 0,
    target,
    emails,
    mailToken: emails.length ? issuePreviewToken(account) : "",
    searchLimited,
    message: emails.length ? "" : "Hộp thư Microsoft hiện chưa có thư.",
  };
}

export async function microsoftPreview(
  target,
  messageId,
  { mailToken = "", account = null, includeText = false } = {},
) {
  const resolved = account || resolvePreviewAccount(target, mailToken) || configuredAccount(target);
  if (!resolved || resolved.email !== target) return null;
  const detail = await fetchDetail(resolved, messageId, performance.now() + LOOKUP_TIMEOUT_MS);
  if (!detail || hasPlusTag(recipientList(detail, { includeInternetHeaders: true }))) return null;
  return renderContentPreview(bodyRecord(detail), includeText);
}
