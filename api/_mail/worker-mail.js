import crypto from "node:crypto";
import { getEnvStr, getEnvValues, mergedWorkerDomains } from "./config.js";
import { ConfigurationError, ServiceError } from "./errors.js";
import {
  FETCH_USER_AGENT,
  LOOKUP_TIMEOUT_MS,
  MAX_RESPONSE_BYTES,
  MICROSOFT_INBOX_LIMIT,
  OTP_MAX_AGE_SECONDS,
  cancelResponseBody,
  publicOtpResult,
  readBoundedText,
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
  AUTH_SUBJECT,
  addressHasPlusTag,
  extractProviderOtp,
  formatRfc2822Date,
  hasSubjectOtp,
  isDirectProviderSender,
  resolveOtpProvider,
} from "./parsing.js";
import { messageCache } from "./worker-cache.js";

const MX_CACHE_TTL_MS = 180_000;
const MX_CACHE_LIMIT = 256;
const MX_DOH_MAX_BYTES = 64 * 1024;
const DOH_URL = "https://cloudflare-dns.com/dns-query";
const MESSAGE_LIMIT = 50;
const DETAIL_WAVE_SIZE = 3;

const MESSAGE_ID_RE = /^[a-fA-F0-9-]{36}$/;
const SUMMARY_OTP_RE = /^[0-9]{6,8}$/;

const mxCache = new Map();
const inFlightMx = new Map();
let domainsCacheKey = "";
let domainsCacheSet = null;
let lastToken = "";
let lastTokenHash = "";

function isHostedRuntime(env) {
  const appEnv = getEnvStr("APP_ENV", "", env).toLowerCase();
  if (appEnv) {
    return appEnv === "production";
  }
  return getEnvStr("NODE_ENV", "", env).toLowerCase() === "production";
}

export function configuredDomains() {
  const env = getEnvValues();
  const hosted = isHostedRuntime(env);
  const raw = getEnvStr("WORKER_MAIL_DOMAINS", "", env);
  const cacheKey = `${hosted ? "1" : "0"}\0${raw}`;
  if (domainsCacheKey === cacheKey && domainsCacheSet) {
    return domainsCacheSet;
  }

  let domains;
  if (hosted) {
    domains = mergedWorkerDomains(raw);
  } else {
    domains = new Set();
    for (const item of raw.split(",")) {
      const clean = item.trim().toLowerCase();
      if (clean) domains.add(clean);
    }
  }
  domainsCacheKey = cacheKey;
  domainsCacheSet = domains;
  return domains;
}

export function getCredentials() {
  const env = getEnvValues();
  const base = getEnvStr("WORKER_MAIL_BASE_URL", "", env).replace(/\/+$/, "");
  const token = getEnvStr("WORKER_MAIL_API_TOKEN", "", env);
  let valid = false;
  try {
    const url = new URL(base);
    valid = (
      url.protocol === "https:"
      && Boolean(url.hostname)
      && !url.username
      && !url.password
      && (url.pathname === "" || url.pathname === "/")
      && !url.search
      && !url.hash
      && (url.port === "" || url.port === "443")
      && !base.slice("https://".length).includes("/")
    );
  } catch {
    valid = false;
  }
  if (!valid || !token || token.includes("\r") || token.includes("\n")) {
    throw new ConfigurationError("Chưa cấu hình hợp lệ địa chỉ và khóa truy cập Worker Mail.");
  }
  return { base, token };
}

export function close() {
  mxCache.clear();
  inFlightMx.clear();
  messageCache.clear();
  domainsCacheKey = "";
  domainsCacheSet = null;
  lastToken = "";
  lastTokenHash = "";
}

function isTestOrigin(base) {
  try {
    const host = (new URL(base).hostname || "").toLowerCase();
    return (
      !host
      || host === "127.0.0.1"
      || host === "localhost"
      || host === "::1"
      || host === "[::1]"
      || host.endsWith(".example")
      || host.endsWith(".invalid")
      || host.endsWith(".test")
      || host.endsWith(".localhost")
    );
  } catch {
    return true;
  }
}

const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);
const validStamp = (stamp) => isFiniteNumber(stamp) && stamp > 0 && stamp <= Date.now() + 60_000;

function workerFailure() {
  return new ServiceError("Worker Mail chưa phản hồi hợp lệ. Vui lòng thử lại.", {
    code: "worker_mail",
    status: 502,
    retryable: true,
  });
}

function cacheMxResult(domain, healthy) {
  mxCache.delete(domain);
  mxCache.set(domain, { expires: performance.now() + MX_CACHE_TTL_MS, healthy });
  while (mxCache.size > MX_CACHE_LIMIT) {
    mxCache.delete(mxCache.keys().next().value);
  }
}

async function checkDomainMx(domain) {
  const now = performance.now();
  const cached = mxCache.get(domain);
  if (cached) {
    if (cached.expires > now) return cached.healthy;
    mxCache.delete(domain);
  }

  const existing = inFlightMx.get(domain);
  if (existing) return existing;

  const flight = (async () => {
    let healthy = true;
    try {
      const deadlineMs = performance.now() + 2500;
      const url = `${DOH_URL}?${new URLSearchParams({ name: domain, type: "MX" }).toString()}`;
      const payload = await withAbortTimeout(2500, async (signal) => {
        const response = await globalThis.fetch(url, {
          method: "GET",
          headers: { Accept: "application/dns-json" },
          redirect: "manual",
          signal,
        });
        if (response.status !== 200) {
          cancelResponseBody(response);
          return null;
        }
        return JSON.parse(await readBoundedText(response, MX_DOH_MAX_BYTES, deadlineMs, workerFailure));
      });
      if (!payload) return true;
      const answers = Array.isArray(payload?.Answer) ? payload.Answer : [];
      const mxHosts = answers
        .filter((item) => item && typeof item === "object" && item.type === 15)
        .map((item) => String(item.data || "").toLowerCase());
      healthy = payload?.Status === 0 && mxHosts.some((host) => host.includes("mx.cloudflare.net"));
    } catch {
      return true;
    }

    cacheMxResult(domain, healthy);
    return healthy;
  })();

  inFlightMx.set(domain, flight);
  try {
    return await flight;
  } finally {
    if (inFlightMx.get(domain) === flight) inFlightMx.delete(domain);
  }
}

async function ensureDomainMxHealthy(domain, base) {
  if (isTestOrigin(base)) return;
  if (!(await checkDomainMx(domain))) {
    throw new ConfigurationError(`Tên miền ${domain} đã hết hạn.`);
  }
}

export async function getJson(base, token, path, deadlineMs, { allowMissing = false, maxBytes = MAX_RESPONSE_BYTES } = {}) {
  const remaining = deadlineMs - performance.now();
  if (remaining <= 0) {
    throw new ServiceError("Worker Mail phản hồi quá lâu.", {
      code: "timeout",
      status: 504,
      retryable: true,
    });
  }

  try {
    return await withAbortTimeout(Math.min(10_000, remaining), async (signal) => {
      const response = await globalThis.fetch(base + path, {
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
      if (status === 404 && allowMissing) {
        cancelResponseBody(response);
        return null;
      }
      if (status === 401 || status === 403) {
        cancelResponseBody(response);
        throw new ConfigurationError("Worker Mail từ chối truy cập. Kiểm tra khóa và quyền truy cập API.");
      }
      if ((status >= 300 && status < 400) || status === 404) {
        cancelResponseBody(response);
        throw new ConfigurationError("Địa chỉ API Worker Mail chưa đúng.");
      }
      if (status !== 200) {
        cancelResponseBody(response);
        throw workerFailure();
      }
      const rawText = await readBoundedText(response, maxBytes, deadlineMs, workerFailure);
      const result = JSON.parse(rawText);
      if (!result || typeof result !== "object" || Array.isArray(result) || result.ok !== true) {
        throw workerFailure();
      }
      return result;
    });
  } catch (error) {
    if (error instanceof ConfigurationError || error instanceof ServiceError) throw error;
    throw workerFailure();
  }
}

function getTokenHash(token) {
  if (token !== lastToken) {
    lastTokenHash = crypto.createHash("sha256").update(token, "utf8").digest("hex");
    lastToken = token;
  }
  return lastTokenHash;
}

function resolveWorkerTarget(rawTarget) {
  const target = String(rawTarget || "").trim().toLowerCase();
  const at = target.lastIndexOf("@");
  const domain = at > 0 ? target.slice(at + 1) : "";
  if (!domain || addressHasPlusTag(target) || !configuredDomains().has(domain)) {
    return null;
  }
  return { target, domain };
}

async function mailSnapshot(base, token, target, deadlineMs, cacheNamespace = "") {
  const scope = `${cacheNamespace}\0${base}\0${getTokenHash(token)}\0${target}`;
  const params = new URLSearchParams({ to: target });
  const known = messageCache.known(scope);
  if (known) params.set("known", known);
  const snapshot = await getJson(base, token, `/api/mail/messages?${params.toString()}`, deadlineMs);
  const messages = snapshot.messages;
  if (!Array.isArray(messages)) throw workerFailure();

  const candidates = messages
    .filter((item) => item && typeof item === "object" && isFiniteNumber(item.receivedAt))
    .sort((a, b) => (b.receivedAt !== a.receivedAt
      ? b.receivedAt - a.receivedAt
      : String(b.id || "").localeCompare(String(a.id || ""))));

  if (candidates.length) {
    const head = candidates[0].id;
    if (typeof head === "string" && MESSAGE_ID_RE.test(head)) {
      messageCache.rememberHead(scope, head);
    }
  }
  return {
    snapshot,
    scope,
    candidates: candidates.slice(0, MESSAGE_LIMIT),
    searchLimited: messages.length >= MESSAGE_LIMIT,
  };
}

async function mailRecord(base, token, target, messageId, deadlineMs, inlineRecord = null) {
  let record = inlineRecord;
  if (!record || typeof record !== "object" || record.id !== messageId) {
    const params = new URLSearchParams({ to: target, id: messageId });
    const detail = await getJson(base, token, `/api/mail/message?${params.toString()}`, deadlineMs, {
      allowMissing: true,
    });
    record = detail?.data ?? null;
  }
  if (!record || typeof record !== "object" || record.id !== messageId) return null;
  const recipient = record.to;
  return typeof recipient === "string" && recipient.trim().toLowerCase() === target ? record : null;
}

function isAuthSummary(summary) {
  if (typeof summary?.subject === "string" && AUTH_SUBJECT.test(summary.subject)) return true;
  const verif = summary?.verification;
  return Boolean(verif && typeof verif === "object" && (verif.status === "detected" || verif.status === "expired"));
}

function processWorkerRecord(scope, summary, revision, record, target, providerConfig) {
  if (record && !isDirectProviderSender(record.from, target, providerConfig)) {
    messageCache.put(scope, summary, revision, SKIP_PARSED);
    return null;
  }
  if (!record || !validStamp(record.receivedAt)) return null;
  const parsed = {
    otp: extractProviderOtp(record, providerConfig),
    subject: typeof record.subject === "string" ? record.subject : "",
    receivedAt: record.receivedAt / 1000,
    date: formatRfc2822Date(record.receivedAt / 1000),
  };
  messageCache.put(scope, summary, revision, parsed);
  return parsed;
}

export async function latestOtp(target, { maxAgeSeconds = OTP_MAX_AGE_SECONDS, provider = "higgsfield" } = {}) {
  const providerConfig = resolveOtpProvider(provider);
  const deadlineMs = performance.now() + LOOKUP_TIMEOUT_MS;
  const domain = target.slice(target.lastIndexOf("@") + 1);
  if (!configuredDomains().has(domain)) {
    throw new ConfigurationError("Domain email chưa được cấu hình cho Worker Mail.");
  }
  const { base, token } = getCredentials();
  const { snapshot, scope, candidates, searchLimited } = await mailSnapshot(base, token, target, deadlineMs, providerConfig.id);
  const revision = Number.isInteger(snapshot.revision) ? snapshot.revision : null;
  const minStampMs = minStampFromMaxAge(maxAgeSeconds);

  let checked = 0;
  let staleCount = 0;
  const authEligible = [];
  const otherEligible = [];

  for (const summary of candidates) {
    const sender = summary.from;
    const truncatedSender = typeof sender === "string" && sender.endsWith("…");
    if (!truncatedSender && !isDirectProviderSender(sender, target, providerConfig)) continue;
    const messageId = summary.id;
    if (typeof messageId !== "string" || !MESSAGE_ID_RE.test(messageId)) continue;
    if (minStampMs !== null && (summary.receivedAt ?? 0) < minStampMs) {
      staleCount += 1;
      continue;
    }
    (isAuthSummary(summary) ? authEligible : otherEligible).push({ summary, messageId });
  }

  function evaluateParsed(parsed) {
    if (!parsed || parsed._skip) return null;
    if (minStampMs !== null && (parsed.receivedAt ?? 0) * 1000 < minStampMs) {
      staleCount += 1;
      return null;
    }
    checked += 1;
    return parsed.otp ? publicOtpResult(target, parsed) : null;
  }

  const snapshotData = snapshot.data;
  for (const eligible of [authEligible, otherEligible]) {
    let idx = 0;
    while (idx < eligible.length) {
      const { summary, messageId } = eligible[idx];
      const cached = messageCache.get(scope, summary, revision);
      if (cached !== null) {
        idx += 1;
        const found = evaluateParsed(cached);
        if (found) return found;
        continue;
      }

      if (snapshotData && typeof snapshotData === "object" && snapshotData.id === messageId) {
        idx += 1;
        const record = await mailRecord(base, token, target, messageId, deadlineMs, snapshotData);
        const found = evaluateParsed(processWorkerRecord(scope, summary, revision, record, target, providerConfig));
        if (found) return found;
        continue;
      }

      let waveEnd = idx;
      const toFetch = [];
      const waveCacheHits = new Map();
      while (waveEnd < eligible.length && toFetch.length < DETAIL_WAVE_SIZE) {
        const wIdx = waveEnd;
        const item = eligible[wIdx];
        waveEnd += 1;
        if (wIdx > idx) {
          const hit = messageCache.get(scope, item.summary, revision);
          if (hit !== null) {
            waveCacheHits.set(wIdx, hit);
            continue;
          }
          if (snapshotData && typeof snapshotData === "object" && snapshotData.id === item.messageId) {
            waveEnd -= 1;
            break;
          }
        }
        toFetch.push(item);
        if (hasSubjectOtp(item.summary, providerConfig)) break;
      }

      const fetchedMap = await fetchDetailWaves(toFetch, {
        waveSize: DETAIL_WAVE_SIZE,
        getId: (item) => item.messageId,
        fetchOne: (fid) => mailRecord(base, token, target, fid, deadlineMs),
      });

      while (idx < waveEnd) {
        const wIdx = idx;
        const item = eligible[wIdx];
        idx += 1;
        const parsed = waveCacheHits.has(wIdx)
          ? waveCacheHits.get(wIdx)
          : processWorkerRecord(scope, item.summary, revision, fetchedMap.get(item.messageId) ?? null, target, providerConfig);
        const found = evaluateParsed(parsed);
        if (found) return found;
      }
    }
  }

  await ensureDomainMxHealthy(domain, base);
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

function cleanSender(value) {
  if (typeof value !== "string" || value.includes("\r") || value.includes("\n")) return "";
  return value.trim();
}

export async function microsoftInbox(rawTarget, { summaryOnly = false } = {}) {
  const deadlineMs = performance.now() + LOOKUP_TIMEOUT_MS;
  const resolved = resolveWorkerTarget(rawTarget);
  if (!resolved) {
    throw new ConfigurationError("Domain email chưa được cấu hình cho Worker Mail.");
  }
  const { target, domain } = resolved;

  const { base, token } = getCredentials();
  const { snapshot, candidates, searchLimited } = await mailSnapshot(base, token, target, deadlineMs, "microsoft");
  const validSummaries = [];

  for (const summary of candidates) {
    const messageId = summary.id;
    if (typeof messageId !== "string" || !MESSAGE_ID_RE.test(messageId) || summary.tag) continue;
    const summaryTo = summary.to;
    if (typeof summaryTo === "string" && summaryTo.trim().toLowerCase() !== target) continue;
    if (summaryOnly && !validStamp(summary.receivedAt)) continue;
    validSummaries.push({ summary, messageId });
    if (summaryOnly && validSummaries.length >= MICROSOFT_INBOX_LIMIT) break;
  }

  const detailMap = !summaryOnly && validSummaries.length
    ? await fetchDetailWaves(validSummaries.slice(0, MICROSOFT_INBOX_LIMIT + 4), {
      waveSize: DETAIL_WAVE_SIZE,
      getId: (item) => item.messageId,
      fetchOne: (mid) => mailRecord(base, token, target, mid, deadlineMs, snapshot.data),
    })
    : new Map();

  const emails = [];
  for (const { summary, messageId } of validSummaries) {
    let record = summary;
    if (!summaryOnly) {
      record = detailMap.has(messageId)
        ? detailMap.get(messageId)
        : await mailRecord(base, token, target, messageId, deadlineMs, snapshot.data);
      if (!record || record.tag) continue;
    }

    const stamp = record.receivedAt;
    if (!validStamp(stamp)) continue;

    const rawSubject = typeof record.subject === "string" ? record.subject : summary.subject;
    const subject = typeof rawSubject === "string" && rawSubject.trim()
      ? rawSubject.trim()
      : "(Không có tiêu đề)";
    const snippetRaw = typeof summary.preview === "string" && summary.preview.trim()
      ? summary.preview
      : (typeof record.preview === "string" && record.preview.trim()
        ? record.preview
        : (typeof record.text === "string" ? record.text : ""));
    const fallbackOtp = (
      summaryOnly
      && typeof summary.otp === "string"
      && SUMMARY_OTP_RE.test(summary.otp)
      && summary.verification?.status === "detected"
    )
      ? summary.otp
      : null;

    emails.push(buildInboxItem({
      id: messageId,
      sender: cleanSender(record.from) || cleanSender(summary.from) || "Không rõ người gửi",
      subject,
      snippetRaw,
      stampMs: stamp,
      summaryOnly,
      fallbackOtp,
      content: summaryOnly ? null : record,
    }));
    if (emails.length >= MICROSOFT_INBOX_LIMIT) break;
  }

  if (!emails.length) {
    await ensureDomainMxHealthy(domain, base);
  }

  return {
    found: emails.length > 0,
    target,
    emails,
    mailToken: "",
    searchLimited,
    message: emails.length ? "" : "Hộp thư Microsoft hiện chưa có thư.",
  };
}

export async function microsoftPreview(rawTarget, messageId, { includeText = false } = {}) {
  const resolved = resolveWorkerTarget(rawTarget);
  if (!resolved || typeof messageId !== "string" || !MESSAGE_ID_RE.test(messageId)) return null;
  const { base, token } = getCredentials();
  const record = await mailRecord(base, token, resolved.target, messageId, performance.now() + LOOKUP_TIMEOUT_MS);
  if (!record || record.tag) return null;
  return renderContentPreview(record, includeText);
}
