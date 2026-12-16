import {
  DEFAULT_OUTLOOK_CLIENT_ID,
  FAST_POLL_MS,
  LOOKUP_WAIT_MS,
  MAIL_API_ENDPOINT,
  MAIL_PREVIEW_ENDPOINT,
  MID_POLL_MS,
  MODE_2FA,
  MODE_CONFIG,
  MODE_HIGGSFIELD,
  MODE_MICROSOFT,
  POLL_INTERVAL_MS,
  isValidMode,
} from "./constants.js";

const EMAIL_RE = /^[a-z0-9][a-z0-9._-]*@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i;
const OUTLOOK_DOMAIN_RE = /^(?:outlook|hotmail|live|msn)\./i;
const CLIENT_ID_RE = /^[a-f0-9-]{36}$/i;
const BOM_RE = /^\ufeff+/;
const NEWLINE_RE = /[\r\n]/;
const INVALID_TOKEN_CHAR_RE = /[\s\x00-\x1f]/;
const SENDER_ANGLE_RE = /^(.*?)\s*<([^<>]+)>$/;
const QUOTED_NAME_RE = /^"(.*)"$/;
const ESCAPED_QUOTE_RE = /\\"/g;
const SIX_DIGIT_RE = /^[0-9]{6}$/;
export const OTP_BADGE_RE = /^[0-9]{6,8}$/;

const TIME_FORMATTER = new Intl.DateTimeFormat("vi-VN", { hour: "2-digit", minute: "2-digit" });
const DATE_TIME_FORMATTER = new Intl.DateTimeFormat("vi-VN", {
  hour: "2-digit",
  minute: "2-digit",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
});

export function parseLookupInput(value) {
  const trimmed = String(value ?? "").trim().replace(BOM_RE, "");
  if (!trimmed || NEWLINE_RE.test(trimmed)) {
    return null;
  }
  if (!trimmed.includes("|")) {
    const email = trimmed.toLowerCase();
    return email.length <= 254 && EMAIL_RE.test(email)
      ? { raw: email, email, hasCredentials: false }
      : null;
  }

  const parts = trimmed.split("|").map((part) => part.trim());
  const email = parts[0].toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    return null;
  }
  if (parts.length === 2) {
    const domain = email.split("@")[1] || "";
    return OUTLOOK_DOMAIN_RE.test(domain)
      ? null
      : { raw: email, email, hasCredentials: false };
  }

  let refreshToken = "";
  let clientId = DEFAULT_OUTLOOK_CLIENT_ID;
  if (parts.length >= 4) {
    refreshToken = parts[2];
    if (parts[3]) {
      clientId = parts[3];
    }
  } else if (parts.length === 3) {
    if (CLIENT_ID_RE.test(parts[2]) && parts[1]) {
      refreshToken = parts[1];
      clientId = parts[2];
    } else {
      refreshToken = parts[2];
    }
  }

  if (
    !refreshToken
    || refreshToken.length > 4096
    || INVALID_TOKEN_CHAR_RE.test(refreshToken)
    || !CLIENT_ID_RE.test(clientId)
  ) {
    return null;
  }
  return { raw: trimmed, email, hasCredentials: true };
}

export function pollDelayMs(emptyChecks, isRetryError = false) {
  if (isRetryError) return POLL_INTERVAL_MS;
  if (emptyChecks <= 6) return FAST_POLL_MS;
  if (emptyChecks <= 14) return MID_POLL_MS;
  return POLL_INTERVAL_MS;
}

export function parseSenderInfo(rawFrom) {
  const label = String(rawFrom || "").trim() || "Microsoft";
  const parts = label.match(SENDER_ANGLE_RE);
  const rawName = parts?.[1]?.trim() || "";
  const unquoted = rawName.replace(QUOTED_NAME_RE, "$1").replace(ESCAPED_QUOTE_RE, '"').trim();
  const parsedAddress = parts ? parts[2].trim() : "";
  const name = unquoted || parsedAddress || label;
  const address = parsedAddress && parsedAddress !== name ? parsedAddress : "";
  const firstCodePoint = name.codePointAt(0);
  const initial = firstCodePoint !== undefined ? String.fromCodePoint(firstCodePoint).toUpperCase() : "M";
  return { name, address, initial };
}

export function formatMailDate(email, includeDate = false) {
  const date = email?.receivedAt ? new Date(email.receivedAt * 1000) : new Date(email?.date);
  if (Number.isNaN(date.getTime())) {
    return { text: "", iso: "" };
  }
  return {
    text: (includeDate ? DATE_TIME_FORMATTER : TIME_FORMATTER).format(date),
    iso: date.toISOString(),
  };
}

export function buildPreviewUrl({ target, messageId, mailToken = "" }) {
  const query = new URLSearchParams({
    target,
    mode: MODE_MICROSOFT,
    message_id: messageId,
    ...(mailToken ? { mail_token: mailToken } : {}),
    text_fallback: "true",
  });
  return `${MAIL_PREVIEW_ENDPOINT}?${query.toString()}`;
}

function resolveMailLookupMode(mode) {
  return isValidMode(mode) && mode !== MODE_2FA ? mode : MODE_HIGGSFIELD;
}

function fetchLookupResponse(parsed, mode, signal, fetchFn = globalThis.fetch) {
  const lookupMode = resolveMailLookupMode(mode);
  const microsoft = lookupMode === MODE_MICROSOFT;
  if (parsed.hasCredentials) {
    return fetchFn(MAIL_API_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        target: parsed.raw,
        mode: lookupMode,
        summary_only: microsoft,
      }),
      signal,
      cache: "no-store",
    });
  }
  const suffix = microsoft
    ? "&mode=microsoft&summary_only=true"
    : (lookupMode === MODE_HIGGSFIELD ? "" : `&mode=${encodeURIComponent(lookupMode)}`);
  return fetchFn(
    `${MAIL_API_ENDPOINT}?target=${encodeURIComponent(parsed.email)}${suffix}`,
    { signal, cache: "no-store" },
  );
}

function waitForNextCheck(signal, delayMs = POLL_INTERVAL_MS) {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Lookup cancelled", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException("Lookup cancelled", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delayMs);
    signal.addEventListener("abort", abort, { once: true });
  });
}

function isRetryableStatus(status) {
  return status === 502 || status === 503 || status === 504;
}

export async function runMailLookup({
  parsed,
  mode,
  signal,
  timeoutMs = LOOKUP_WAIT_MS,
  fetchFn = globalThis.fetch,
  waitFn = waitForNextCheck,
  onStatus = () => {},
} = {}) {
  const microsoft = mode === MODE_MICROSOFT;
  const target = parsed.email;
  const startedAt = Date.now();
  let lastError = "";
  let emptyChecks = 0;

  const waitClamped = (delayMs) => {
    const remainingMs = timeoutMs - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      return Promise.resolve();
    }
    return waitFn(signal, Math.min(delayMs, remainingMs));
  };

  while (!signal.aborted) {
    if (Date.now() - startedAt >= timeoutMs) {
      return {
        status: lastError || microsoft ? "error" : "empty",
        message: lastError || (microsoft
          ? "Hết 120s, không đọc được hộp thư."
          : "Hết 120s, chưa có mã."),
      };
    }

    let response;
    try {
      response = await fetchLookupResponse(parsed, mode, signal, fetchFn);
    } catch (error) {
      if (error?.name !== "TypeError" || signal.aborted) {
        throw error;
      }
      lastError = "Không thể kết nối. Vui lòng thử lại.";
      onStatus(`${lastError} Đang thử lại…`);
      await waitClamped(pollDelayMs(emptyChecks, true));
      continue;
    }

    if (signal.aborted) {
      throw new DOMException("Lookup cancelled", "AbortError");
    }

    if (!response.ok) {
      if (isRetryableStatus(response.status)) {
        lastError = "Hộp thư chưa phản hồi. Vui lòng thử lại.";
        onStatus(`${lastError} Đang thử lại…`);
        await waitClamped(pollDelayMs(emptyChecks, true));
        continue;
      }
      const failure = await response.json().catch(() => ({}));
      const fallback = microsoft ? "Không thể đọc hộp thư lúc này." : "Không thể lấy mã lúc này.";
      throw new Error(typeof failure?.detail === "string" ? failure.detail : fallback);
    }

    let data;
    try {
      data = await response.json();
    } catch {
      lastError = "Hộp thư phản hồi dữ liệu không hợp lệ.";
      onStatus(`${lastError} Đang thử lại…`);
      await waitClamped(pollDelayMs(emptyChecks, true));
      continue;
    }

    if (signal.aborted) {
      throw new DOMException("Lookup cancelled", "AbortError");
    }

    if (data?.target !== target) {
      throw new Error("Kết quả không khớp email.");
    }

    if (!data.found) {
      lastError = "";
      emptyChecks += 1;
      const reason = typeof data.message === "string" && data.message
        ? data.message
        : (microsoft ? "Hộp thư trống." : "Chưa có mã mới.");
      if (microsoft) {
        return { status: "empty", message: reason, data };
      }
      onStatus(`${reason} Đang chờ thư mới…`);
      await waitClamped(pollDelayMs(emptyChecks, false));
      continue;
    }

    if (microsoft) {
      if (!Array.isArray(data.emails) || !data.emails.length) {
        throw new Error("Hộp thư trả về dữ liệu không hợp lệ.");
      }
      return { status: "success", data };
    }

    const otp = String(data.otp ?? "");
    const otpPattern = MODE_CONFIG[mode]?.allowExtendedOtp ? OTP_BADGE_RE : SIX_DIGIT_RE;
    if (!otpPattern.test(otp)) {
      throw new Error("Mã nhận được không hợp lệ.");
    }
    return { status: "success", data: { ...data, otp } };
  }

  throw new DOMException("Lookup cancelled", "AbortError");
}
