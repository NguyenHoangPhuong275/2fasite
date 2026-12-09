import {
  CLOCK_SYNC_MAX_AGE_MS,
  CLOCK_TIMEOUT_MS,
  SERVER_TIME_ENDPOINT,
} from "./constants.js";

const MAX_CLOCK_OFFSET_MS = 12 * 60 * 60 * 1000;

export function createClockSync() {
  let offsetMs = 0;
  let syncedAt = 0;
  let pendingSync = null;

  function applyOffset(value) {
    if (!Number.isFinite(value) || Math.abs(value) > MAX_CLOCK_OFFSET_MS) {
      return false;
    }

    offsetMs = Math.round(value);
    syncedAt = Date.now();
    return true;
  }

  function offsetFromDateHeader(response, midpoint) {
    const dateHeader = response?.headers?.get?.("date");
    const utcSecMs = dateHeader ? Date.parse(dateHeader) : NaN;
    if (!Number.isFinite(utcSecMs)) {
      return null;
    }
    return (utcSecMs + 500) - midpoint;
  }

  async function fetchServerTime() {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CLOCK_TIMEOUT_MS);
    const startedAt = Date.now();

    try {
      const response = await fetch(SERVER_TIME_ENDPOINT, {
        method: "GET",
        cache: "no-store",
        signal: controller.signal,
      });
      const completedAt = Date.now();
      const midpoint = (startedAt + completedAt) / 2;
      const contentType = response?.headers?.get?.("content-type")?.toLowerCase() ?? "";

      if (response.ok && (!contentType || contentType.includes("json"))) {
        try {
          const payload = await response.json();
          const serverTime = Number(payload?.serverTime);
          if (Number.isFinite(serverTime)) {
            return serverTime - midpoint;
          }
          throw new Error("Invalid time payload");
        } catch (error) {
          const dateOffset = error instanceof SyntaxError ? offsetFromDateHeader(response, midpoint) : null;
          if (dateOffset !== null) {
            return dateOffset;
          }
          throw error;
        }
      }

      response?.body?.cancel?.().catch?.(() => {});
      if (response.ok || response.status === 404 || response.status === 405) {
        const dateOffset = offsetFromDateHeader(response, midpoint);
        if (dateOffset !== null) {
          return dateOffset;
        }
      }

      throw new Error(`HTTP ${response.status}`);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  function getSyncedNow() {
    return Date.now() + offsetMs;
  }

  function hasAuthoritativeTime() {
    return syncedAt > 0;
  }

  function syncClock() {
    if (pendingSync) {
      return pendingSync;
    }

    pendingSync = fetchServerTime()
      .then((nextOffset) => applyOffset(nextOffset))
      .catch(() => applyOffset(0))
      .finally(() => {
        pendingSync = null;
      });

    return pendingSync;
  }

  function ensureFresh() {
    if (!syncedAt || Date.now() - syncedAt >= CLOCK_SYNC_MAX_AGE_MS) {
      return syncClock();
    }

    return Promise.resolve(true);
  }

  return {
    getSyncedNow,
    hasAuthoritativeTime,
    syncClock,
    ensureFresh,
  };
}
