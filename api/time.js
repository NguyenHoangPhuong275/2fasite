import dgram from "node:dgram";
import { applyCors, ensureTrustedBrowserRequest } from "./_security.js";

const CORS_OPTIONS = Object.freeze({
  methods: ["GET", "OPTIONS"],
  headers: ["Content-Type"],
});
const NO_STORE_HEADER = "no-store, no-cache, must-revalidate, proxy-revalidate";
const NTP_EPOCH_MS = 2208988800_000;
const NETWORK_SYNC_TTL_MS = 5 * 60 * 1000;
const MAX_CLOCK_OFFSET_MS = 12 * 60 * 60 * 1000;
const SNTP_HOSTS = Object.freeze(["time.cloudflare.com", "time.google.com"]);
const HTTP_TIME_URLS = Object.freeze([
  "https://1.1.1.1/cdn-cgi/trace",
  "https://www.google.com/generate_204",
]);

let cachedOffsetMs = 0;
let cachedAtMs = 0;
let inFlightSync = null;

export function parseSntpOffset(packet, t1, t4) {
  if (!packet || packet.length < 48) {
    return null;
  }
  const li = (packet[0] >> 6) & 0x03;
  const mode = packet[0] & 0x07;
  const stratum = packet[1];
  if (li === 3 || mode !== 4 || stratum === 0) {
    return null;
  }
  const toMs = (off) => {
    const sec = packet.readUInt32BE(off);
    const frac = packet.readUInt32BE(off + 4);
    if (sec === 0) return NaN;
    return (sec * 1000) + Math.round((frac * 1000) / 0x100000000) - NTP_EPOCH_MS;
  };
  const t2 = toMs(32);
  const t3 = toMs(40);
  if (!Number.isFinite(t2) || !Number.isFinite(t3)) {
    return null;
  }
  const offsetMs = Math.round(((t2 - t1) + (t3 - t4)) / 2);
  if (!Number.isFinite(offsetMs) || Math.abs(offsetMs) > MAX_CLOCK_OFFSET_MS) {
    return null;
  }
  return offsetMs;
}

function querySntpHost(host, timeoutMs = 1200) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket("udp4");
    const req = Buffer.alloc(48);
    req[0] = 0x23;
    const t1 = Date.now();
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.close(); } catch {}
      fn(val);
    };
    const timer = setTimeout(() => finish(reject, new Error("SNTP timeout")), timeoutMs);
    timer.unref?.();
    sock.once("error", (err) => finish(reject, err));
    sock.once("message", (msg) => {
      const t4 = Date.now();
      const offset = parseSntpOffset(msg, t1, t4);
      if (offset === null) {
        finish(reject, new Error("Invalid SNTP response"));
      } else {
        finish(resolve, offset);
      }
    });
    sock.send(req, 123, host, (err) => {
      if (err) finish(reject, err);
    });
  });
}

async function queryHttpTimeOffset(url, fetchFn = globalThis.fetch, timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const t0 = Date.now();
    const res = await fetchFn(url, {
      method: "HEAD",
      redirect: "manual",
      signal: controller.signal,
    });
    const t1 = Date.now();
    res.body?.cancel?.().catch(() => {});
    const dateHdr = res.headers?.get?.("date");
    const utcSecMs = dateHdr ? Date.parse(dateHdr) : NaN;
    if (!Number.isFinite(utcSecMs)) {
      return null;
    }
    const offsetMs = Math.round((utcSecMs + 500) - ((t0 + t1) / 2));
    return Math.abs(offsetMs) <= MAX_CLOCK_OFFSET_MS ? offsetMs : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function resolveNetworkOffset({
  sntpHosts = SNTP_HOSTS,
  httpUrls = HTTP_TIME_URLS,
  sntpQueryFn = querySntpHost,
  fetchFn = globalThis.fetch,
} = {}) {
  for (const host of sntpHosts) {
    try {
      const offset = await sntpQueryFn(host);
      if (typeof offset === "number" && Number.isFinite(offset) && Math.abs(offset) <= MAX_CLOCK_OFFSET_MS) {
        return offset;
      }
    } catch {
    }
  }
  for (const url of httpUrls) {
    const offset = await queryHttpTimeOffset(url, fetchFn);
    if (offset !== null) {
      return offset;
    }
  }
  return null;
}

async function getAuthoritativeNow() {
  if (process.env.NODE_TEST_CONTEXT) {
    return Date.now();
  }
  const nowMonotonic = performance.now();
  if (cachedAtMs > 0 && nowMonotonic - cachedAtMs < NETWORK_SYNC_TTL_MS) {
    return Date.now() + cachedOffsetMs;
  }
  if (!inFlightSync) {
    inFlightSync = resolveNetworkOffset()
      .then((offset) => {
        if (offset !== null) {
          cachedOffsetMs = offset;
          cachedAtMs = performance.now();
        }
      })
      .finally(() => {
        inFlightSync = null;
      });
  }
  await inFlightSync;
  return Date.now() + cachedOffsetMs;
}

export default async function handler(req, res) {
  const { originTrusted } = applyCors(req, res, CORS_OPTIONS);
  res.setHeader("Cache-Control", NO_STORE_HEADER);

  if (req.method === "OPTIONS") {
    return originTrusted ? res.status(204).end() : res.status(403).json({ error: "Forbidden origin" });
  }

  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  if (!ensureTrustedBrowserRequest(req, res)) {
    return;
  }

  const now = await getAuthoritativeNow();
  return res.status(200).json({
    serverTime: now,
    iso: new Date(now).toISOString(),
  });
}
