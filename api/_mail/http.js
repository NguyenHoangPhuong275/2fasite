export const NO_STORE_HEADER = "no-store, no-cache, must-revalidate, proxy-revalidate";
export const FETCH_USER_AGENT = "DovieOTP/1.0";
export const LOOKUP_TIMEOUT_MS = 25_000;
export const OTP_MAX_AGE_SECONDS = 900;
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MICROSOFT_INBOX_LIMIT = 20;

export function cancelResponseBody(response) {
  if (response?.body && typeof response.body.cancel === "function") {
    void response.body.cancel().catch(() => {});
  }
}

export async function withAbortTimeout(timeoutMs, fn) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

export async function readBoundedText(response, maxBytes, deadlineMs, makeFailure) {
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw makeFailure();
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      if (performance.now() >= deadlineMs) {
        await reader.cancel().catch(() => {});
        throw makeFailure();
      }
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw makeFailure();
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }

  if (!chunks.length) {
    return "";
  }
  return chunks.length === 1
    ? chunks[0].toString("utf8")
    : Buffer.concat(chunks, total).toString("utf8");
}

export function publicOtpResult(target, parsed) {
  return {
    found: true,
    target,
    otp: parsed.otp,
    subject: parsed.subject,
    receivedAt: parsed.receivedAt,
    date: parsed.date,
  };
}
