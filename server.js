import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getEnvStr, getEnvValues, PROJECT_ROOT } from "./api/_mail/config.js";
import { dispatchApiRequest, extractPathname, sendApiJson } from "./api/_router.js";

const DEFAULT_DIST_DIR = path.join(PROJECT_ROOT, "dist");
const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_PORT = 3000;

const DOCUMENT_SECURITY_HEADERS = Object.freeze({
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "Content-Security-Policy": [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "frame-src 'self'",
    "script-src 'self' https://cdn.jsdelivr.net",
    "style-src 'self' https://fonts.googleapis.com",
    "img-src 'self' data:",
    "font-src 'self' https://fonts.gstatic.com",
    "connect-src 'self'",
    "form-action 'self'",
  ].join("; ") + ";",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
});

const MIME_TYPES = Object.freeze({
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
});

function applySecurityHeaders(res) {
  for (const [key, value] of Object.entries(DOCUMENT_SECURITY_HEADERS)) {
    res.setHeader(key, value);
  }
}

function sendPlainError(res, statusCode, text) {
  if (res.writableEnded) return;
  if (!res.headersSent) {
    applySecurityHeaders(res);
    res.statusCode = statusCode;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
  }
  res.end(text);
}

function resolveDistFile(distRoot, rawPathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return { status: 400 };
  }
  if (!decoded || decoded.includes("\0") || decoded.includes("\\")) {
    return { status: 400 };
  }
  const segments = decoded.split("/");
  if (segments.some((seg) => seg === "..")) {
    return { status: 403 };
  }

  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const candidate = path.resolve(distRoot, relative);
  const safePrefix = distRoot.endsWith(path.sep) ? distRoot : `${distRoot}${path.sep}`;
  if (candidate !== distRoot && !candidate.startsWith(safePrefix)) {
    return { status: 403 };
  }

  return { status: 200, relative, candidate, safePrefix };
}

async function statRegularFile(filePath, safePrefix) {
  try {
    const real = await fsp.realpath(filePath);
    if (!real.startsWith(safePrefix)) {
      return null;
    }
    const st = await fsp.stat(real);
    return st.isFile() ? { real, size: st.size } : null;
  } catch {
    return null;
  }
}

async function serveStatic(req, res, distRoot, safePrefix) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendPlainError(res, 405, "Method Not Allowed");
  }

  const pathname = extractPathname(req.url);
  const resolved = resolveDistFile(distRoot, pathname);
  if (resolved.status !== 200) {
    return sendPlainError(res, resolved.status, resolved.status === 403 ? "Forbidden" : "Bad Request");
  }

  let file = await statRegularFile(resolved.candidate, safePrefix);
  let servedPath = resolved.candidate;

  if (!file) {
    const looksLikeAsset = resolved.relative.startsWith("assets/") || path.posix.basename(resolved.relative).includes(".");
    if (looksLikeAsset) {
      return sendPlainError(res, 404, "Not Found");
    }
    const indexPath = path.join(distRoot, "index.html");
    file = await statRegularFile(indexPath, safePrefix);
    if (!file) {
      return sendPlainError(res, 404, "Not Found");
    }
    servedPath = indexPath;
  }

  const ext = path.extname(servedPath).toLowerCase();
  const mimeType = MIME_TYPES[ext] || "application/octet-stream";
  const isImmutableAsset = servedPath !== path.join(distRoot, "index.html")
    && servedPath.startsWith(path.join(distRoot, "assets") + path.sep);

  applySecurityHeaders(res);
  res.statusCode = 200;
  res.setHeader("Content-Type", mimeType);
  res.setHeader("Content-Length", String(file.size));
  res.setHeader(
    "Cache-Control",
    isImmutableAsset ? "public, max-age=31536000, immutable" : "no-cache",
  );

  if (req.method === "HEAD") {
    return res.end();
  }

  const body = await fsp.readFile(file.real);
  return res.end(body);
}

export function createAppServer({ distDir = DEFAULT_DIST_DIR } = {}) {
  const resolvedDist = path.resolve(distDir);
  let realDist = resolvedDist;
  try {
    realDist = typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(resolvedDist)
      : fs.realpathSync(resolvedDist);
  } catch {
  }
  const safePrefix = realDist.endsWith(path.sep) ? realDist : `${realDist}${path.sep}`;

  const server = http.createServer(async (req, res) => {
    const pathname = extractPathname(req.url);
    if (pathname.startsWith("/api/")) {
      const handled = await dispatchApiRequest(req, res);
      if (!handled) {
        sendApiJson(res, 404, { detail: "Không tìm thấy endpoint.", code: "not_found" });
      }
      return;
    }

    try {
      await serveStatic(req, res, realDist, safePrefix);
    } catch {
      sendPlainError(res, 500, "Internal Server Error");
    }
  });

  server.requestTimeout = 35_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  return server;
}

function readListenConfig() {
  const env = getEnvValues();
  const host = getEnvStr("HOST", DEFAULT_HOST, env) || DEFAULT_HOST;
  const rawPort = getEnvStr("PORT", "", env);
  const parsedPort = rawPort ? Number.parseInt(String(rawPort), 10) : DEFAULT_PORT;
  const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
    ? parsedPort
    : DEFAULT_PORT;
  return { host, port };
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  const { host, port } = readListenConfig();
  const server = createAppServer();
  server.listen(port, host, () => {
    console.log(`DOVIE 2FA listening on http://${host}:${port}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
