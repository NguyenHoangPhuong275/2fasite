import { getEnvStr } from "./_mail/config.js";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function getHeader(req, name) {
  const value = req.headers?.[name];
  return String(Array.isArray(value) ? value[0] || "" : value || "").trim();
}

function parseUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function normalizeHost(rawHost) {
  return String(rawHost || "").split(",")[0].trim().toLowerCase();
}

function extractHostname(hostHeader) {
  const host = normalizeHost(hostHeader);
  if (!host) return "";
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end === -1 ? "" : host.slice(0, end + 1);
  }
  const colon = host.indexOf(":");
  return colon === -1 ? host : host.slice(0, colon);
}

function getAllowedOrigins() {
  return new Set(
    getEnvStr("ALLOWED_ORIGINS", "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  );
}

function isTrustedUrl(value, req) {
  const url = parseUrl(value);
  const requestHost = normalizeHost(getHeader(req, "x-forwarded-host") || getHeader(req, "host"));
  if (!url || !requestHost) return false;
  if (url.host.toLowerCase() === requestHost) {
    return true;
  }
  const isLoopbackTarget = LOOPBACK_HOSTNAMES.has(extractHostname(requestHost));
  if (isLoopbackTarget && LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase())) {
    return true;
  }
  return getAllowedOrigins().has(url.origin);
}

export function applyCors(req, res, options = {}) {
  const origin = getHeader(req, "origin");
  const originTrusted = Boolean(origin && isTrustedUrl(origin, req));
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", (options.methods || ["GET", "OPTIONS"]).join(", "));
  res.setHeader("Access-Control-Allow-Headers", (options.headers || ["Content-Type"]).join(", "));
  if (originTrusted) res.setHeader("Access-Control-Allow-Origin", origin);
  return { originTrusted };
}

export function ensureTrustedBrowserRequest(req, res) {
  const origin = getHeader(req, "origin");
  const referer = getHeader(req, "referer");
  const secFetchSite = getHeader(req, "sec-fetch-site").toLowerCase();

  if (secFetchSite && !["same-origin", "same-site", "none"].includes(secFetchSite)) {
    res.status(403).json({
      error: "Forbidden origin",
      detail: "Chỉ truy cập từ giao diện cùng địa chỉ.",
    });
    return false;
  }

  if (origin && !isTrustedUrl(origin, req)) {
    res.status(403).json({
      error: "Forbidden origin",
      detail: "Chỉ truy cập từ giao diện cùng địa chỉ.",
    });
    return false;
  }

  if (referer && !isTrustedUrl(referer, req)) {
    res.status(403).json({
      error: "Forbidden origin",
      detail: "Chỉ truy cập từ giao diện cùng địa chỉ.",
    });
    return false;
  }

  if (
    (origin && isTrustedUrl(origin, req))
    || (referer && isTrustedUrl(referer, req))
    || secFetchSite === "same-origin"
  ) {
    return true;
  }

  res.status(403).json({
    error: "Forbidden origin",
    detail: "Chỉ truy cập từ giao diện cùng địa chỉ.",
  });
  return false;
}
