import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT, getEnvStr, getEnvValues } from "./config.js";
import { ConfigurationError, ServiceError } from "./errors.js";
import {
  FETCH_USER_AGENT,
  MAX_RESPONSE_BYTES,
  cancelResponseBody,
  readBoundedText,
  withAbortTimeout,
} from "./http.js";
import { EMAIL_PATTERN } from "./parsing.js";

export const DEFAULT_CLIENT_ID = "9e5f94bc-e8a4-4e73-b8be-63364c29d753";
export const TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const GRAPH_SCOPE = "https://graph.microsoft.com/.default offline_access";

const CLIENT_ID_PATTERN = /^[a-fA-F0-9-]{36}$/;
const INVALID_TOKEN_CHAR_RE = /[\s\x00-\x1f]/;
const INLINE_SPLIT_RE = /[\r\n;]+/;
const LINE_SPLIT_RE = /\r?\n/;
const OUTLOOK_DOMAIN_PREFIXES = Object.freeze(["outlook.", "hotmail.", "live.", "msn."]);
const EMPTY_ACCOUNTS = new Map();

let defaultAccountsFileOverride = null;
let accountsCacheKey = "";
let accountsCacheData = null;
let inlineAccountsRaw = "";
let inlineAccountsMap = EMPTY_ACCOUNTS;

export function setDefaultAccountsFile(customPath) {
  defaultAccountsFileOverride = customPath;
  accountsCacheKey = "";
  accountsCacheData = null;
}

class TokenCache {
  constructor(capacity = 128) {
    this.capacity = capacity;
    this._entries = new Map();
  }

  clear() {
    this._entries.clear();
  }

  get(key) {
    const entry = this._entries.get(key);
    if (!entry) {
      return { accessToken: null, refreshToken: null };
    }
    if (entry.expires > performance.now()) {
      this._entries.delete(key);
      this._entries.set(key, entry);
      return { accessToken: entry.accessToken, refreshToken: entry.refreshToken };
    }
    return { accessToken: null, refreshToken: entry.refreshToken };
  }

  invalidateAccess(key, expectedToken = null) {
    const entry = this._entries.get(key);
    if (!entry) return;
    if (expectedToken !== null && entry.accessToken && entry.accessToken !== expectedToken) {
      return;
    }
    this._entries.set(key, { expires: 0, accessToken: "", refreshToken: entry.refreshToken });
  }

  put(key, accessToken, refreshToken, ttlMs) {
    this._entries.delete(key);
    this._entries.set(key, {
      expires: performance.now() + ttlMs,
      accessToken,
      refreshToken,
    });
    while (this._entries.size > this.capacity) {
      const oldest = this._entries.keys().next().value;
      this._entries.delete(oldest);
    }
  }
}

class PreviewSessionCache {
  constructor(capacity = 256, ttlMs = 900_000) {
    this.capacity = capacity;
    this.ttlMs = ttlMs;
    this._byToken = new Map();
    this._byScope = new Map();
  }

  clear() {
    this._byToken.clear();
    this._byScope.clear();
  }

  _deleteToken(token, entry) {
    this._byToken.delete(token);
    if (entry && this._byScope.get(entry.account.scopeKey) === token) {
      this._byScope.delete(entry.account.scopeKey);
    }
  }

  issue(account) {
    const now = performance.now();
    const scope = account.scopeKey;
    const existing = this._byScope.get(scope);
    let token;
    if (existing && this._byToken.has(existing)) {
      token = existing;
      this._byToken.delete(token);
    } else {
      token = crypto.randomBytes(24).toString("base64url");
      this._byScope.set(scope, token);
    }
    this._byToken.set(token, { expires: now + this.ttlMs, account });
    if (this._byToken.size > this.capacity) {
      for (const [tok, entry] of this._byToken) {
        if (entry.expires <= now) {
          this._deleteToken(tok, entry);
        }
      }
      while (this._byToken.size > this.capacity) {
        const oldestToken = this._byToken.keys().next().value;
        this._deleteToken(oldestToken, this._byToken.get(oldestToken));
      }
    }
    return token;
  }

  resolve(target, token) {
    if (!token) return null;
    const entry = this._byToken.get(token);
    if (!entry) return null;
    if (entry.expires <= performance.now()) {
      this._deleteToken(token, entry);
      return null;
    }
    if (entry.account.email !== target) return null;
    this._byToken.delete(token);
    this._byToken.set(token, entry);
    return entry.account;
  }
}

const tokenCache = new TokenCache();
const previewSessions = new PreviewSessionCache();
const inFlightRefreshes = new Map();

function createAccount({ email, refreshToken, clientId = DEFAULT_CLIENT_ID }) {
  const digest = crypto.createHash("sha256").update(refreshToken, "utf8").digest("hex");
  const scopeKey = `${email}\0${clientId.toLowerCase()}\0${digest}`;
  return Object.freeze({
    email,
    refreshToken,
    clientId,
    scopeKey,
    toJSON() {
      return { type: "OutlookAccount" };
    },
    toString() {
      return "[OutlookAccount]";
    },
  });
}

export function isOutlookDomain(domain) {
  const lower = String(domain || "").toLowerCase();
  return OUTLOOK_DOMAIN_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function normalizeEmail(value) {
  const target = String(value || "").trim().toLowerCase();
  if (target.length > 254 || target.includes("\r") || target.includes("\n") || !EMAIL_PATTERN.test(target)) {
    throw new Error("Dán địa chỉ email hợp lệ, không có +tag.");
  }
  return target;
}

export function parseAccountLine(value, { strict = false } = {}) {
  const raw = String(value || "").trim().replace(/^\ufeff+/, "");
  if (!raw || !raw.includes("|")) {
    if (strict) {
      throw new Error("Chuỗi mail Outlook không hợp lệ (email|pass|refresh_token|client_id).");
    }
    return null;
  }
  if (raw.includes("\r") || raw.includes("\n")) {
    if (strict) {
      throw new Error("Chuỗi mail Outlook không hợp lệ.");
    }
    return null;
  }

  const parts = raw.split("|").map((part) => part.trim());
  let email;
  try {
    email = normalizeEmail(parts[0]);
  } catch (error) {
    if (strict) throw error;
    return null;
  }

  let refreshToken = "";
  let clientId = DEFAULT_CLIENT_ID;
  if (parts.length >= 4) {
    refreshToken = parts[2];
    clientId = parts[3] || DEFAULT_CLIENT_ID;
  } else if (parts.length === 3) {
    if (CLIENT_ID_PATTERN.test(parts[2]) && parts[1]) {
      refreshToken = parts[1];
      clientId = parts[2];
    } else {
      refreshToken = parts[2];
    }
  }

  const validToken = (
    Boolean(refreshToken)
    && refreshToken.length <= 4096
    && !INVALID_TOKEN_CHAR_RE.test(refreshToken)
  );
  if (!validToken || !CLIENT_ID_PATTERN.test(clientId)) {
    if (strict) {
      throw new Error("Thiếu hoặc sai refresh_token / client_id trong chuỗi mail Outlook.");
    }
    return null;
  }
  return createAccount({ email, refreshToken, clientId });
}

function parseAccountsIntoMap(lines) {
  const parsedMap = new Map();
  for (const line of lines) {
    const stripped = line.trim();
    if (!stripped || stripped.startsWith("#")) continue;
    const parsed = parseAccountLine(stripped, { strict: false });
    if (parsed) parsedMap.set(parsed.email, parsed);
  }
  return parsedMap;
}

function accountsFilePath(env) {
  const configured = getEnvStr("OUTLOOK_ACCOUNTS_FILE", "", env);
  if (configured) {
    return path.isAbsolute(configured) ? configured : path.join(PROJECT_ROOT, configured);
  }
  return defaultAccountsFileOverride ?? path.join(PROJECT_ROOT, "mail.txt");
}

function loadFileAccounts(filePath) {
  const resolved = path.resolve(filePath);
  let st = null;
  try {
    st = fs.statSync(resolved);
  } catch {
    accountsCacheKey = "";
    accountsCacheData = null;
    return EMPTY_ACCOUNTS;
  }
  if (!st.isFile()) {
    accountsCacheKey = "";
    accountsCacheData = null;
    return EMPTY_ACCOUNTS;
  }
  const key = `${resolved}:${st.mtimeMs}:${st.size}`;
  if (accountsCacheKey === key && accountsCacheData) {
    return accountsCacheData;
  }
  let content;
  try {
    content = fs.readFileSync(resolved, "utf8");
  } catch {
    return EMPTY_ACCOUNTS;
  }
  accountsCacheKey = key;
  accountsCacheData = parseAccountsIntoMap(content.split(LINE_SPLIT_RE));
  return accountsCacheData;
}

function loadInlineAccounts(raw) {
  if (!raw) {
    inlineAccountsRaw = "";
    inlineAccountsMap = EMPTY_ACCOUNTS;
    return EMPTY_ACCOUNTS;
  }
  if (raw === inlineAccountsRaw) {
    return inlineAccountsMap;
  }
  inlineAccountsRaw = raw;
  inlineAccountsMap = parseAccountsIntoMap(raw.split(INLINE_SPLIT_RE));
  return inlineAccountsMap;
}

export function configuredAccount(email) {
  const key = String(email || "").trim().toLowerCase();
  if (!key) return null;
  const env = getEnvValues();
  const inlineHit = loadInlineAccounts(getEnvStr("OUTLOOK_ACCOUNTS", "", env)).get(key);
  if (inlineHit) return inlineHit;
  return loadFileAccounts(accountsFilePath(env)).get(key) || null;
}

export function graphFailure() {
  return new ServiceError("Microsoft Graph chưa phản hồi hợp lệ. Vui lòng thử lại.", {
    code: "outlook_mail",
    status: 502,
    retryable: true,
  });
}

export async function readBoundedJson(response, deadlineMs) {
  const text = await readBoundedText(response, MAX_RESPONSE_BYTES, deadlineMs, graphFailure);
  const payload = JSON.parse(text);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw graphFailure();
  }
  return payload;
}

function timeoutError() {
  return new ServiceError("Hộp thư Outlook phản hồi quá lâu.", {
    code: "timeout",
    status: 504,
    retryable: true,
  });
}

export async function accessToken(account, deadlineMs) {
  const { scopeKey } = account;
  const cached = tokenCache.get(scopeKey);
  if (cached.accessToken) return cached.accessToken;

  const existingFlight = inFlightRefreshes.get(scopeKey);
  if (existingFlight) {
    if (deadlineMs - performance.now() <= 0) throw timeoutError();
    return existingFlight;
  }

  const flightPromise = (async () => {
    const innerCached = tokenCache.get(scopeKey);
    if (innerCached.accessToken) return innerCached.accessToken;

    const remaining = deadlineMs - performance.now();
    if (remaining <= 0) throw timeoutError();

    const activeRefresh = innerCached.refreshToken || account.refreshToken;
    const form = new URLSearchParams({
      client_id: account.clientId,
      grant_type: "refresh_token",
      refresh_token: activeRefresh,
      scope: GRAPH_SCOPE,
    });

    let payload;
    try {
      payload = await withAbortTimeout(Math.min(10_000, remaining), async (signal) => {
        const response = await globalThis.fetch(TOKEN_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
            "User-Agent": FETCH_USER_AGENT,
          },
          body: form.toString(),
          redirect: "manual",
          signal,
        });
        const status = response.status;
        if (status === 400 || status === 401) {
          cancelResponseBody(response);
          throw new ServiceError(
            "Không thể xác thực Outlook OAuth2. Kiểm tra lại refresh_token và client_id.",
            { code: "outlook_auth", status: 401, retryable: false },
          );
        }
        if (status === 403) {
          cancelResponseBody(response);
          throw new ConfigurationError("Tài khoản Outlook này không được phép lấy token Microsoft Graph.");
        }
        if (status !== 200) {
          cancelResponseBody(response);
          throw graphFailure();
        }
        return readBoundedJson(response, deadlineMs);
      });
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      throw graphFailure();
    }

    const token = payload.access_token;
    if (typeof token !== "string" || !token || token.includes("\r") || token.includes("\n")) {
      throw graphFailure();
    }
    const newRefresh = typeof payload.refresh_token === "string" && payload.refresh_token
      ? payload.refresh_token
      : activeRefresh;
    const expiresIn = payload.expires_in;
    const ttlSec = Number.isInteger(expiresIn)
      ? Math.max(30, Math.min(expiresIn - 60, 3300))
      : 1800;
    tokenCache.put(scopeKey, token, newRefresh, ttlSec * 1000);
    return token;
  })();

  inFlightRefreshes.set(scopeKey, flightPromise);
  try {
    return await flightPromise;
  } finally {
    if (inFlightRefreshes.get(scopeKey) === flightPromise) {
      inFlightRefreshes.delete(scopeKey);
    }
  }
}

export function invalidateAccessToken(scopeKey, token) {
  tokenCache.invalidateAccess(scopeKey, token);
}

export function issuePreviewToken(account) {
  return previewSessions.issue(account);
}

export function resolvePreviewAccount(target, token) {
  return previewSessions.resolve(target, token);
}

export function clearAuthState() {
  accountsCacheKey = "";
  accountsCacheData = null;
  inlineAccountsRaw = "";
  inlineAccountsMap = EMPTY_ACCOUNTS;
  tokenCache.clear();
  previewSessions.clear();
  inFlightRefreshes.clear();
}
