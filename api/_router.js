import { NO_STORE_HEADER } from "./_mail/http.js";

const API_ROUTE_LOADERS = new Map([
  ["/api/time", () => import("./time.js")],
  ["/api/otp/latest", () => import("./otp/latest.js")],
  ["/api/otp/preview", () => import("./otp/preview.js")],
]);

const loadedHandlers = new Map();

const INTERNAL_ERROR_BODY = JSON.stringify({
  detail: "Có lỗi xử lý. Vui lòng thử lại.",
  code: "internal_error",
});

export function enhanceResponse(res) {
  if (typeof res.status !== "function") {
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
  }
  if (typeof res.json !== "function") {
    res.json = (payload) => {
      if (!res.getHeader("Content-Type")) {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
      }
      res.end(JSON.stringify(payload));
      return res;
    };
  }
  if (typeof res.send !== "function") {
    res.send = (payload) => {
      res.end(payload);
      return res;
    };
  }
  return res;
}

export function extractPathname(rawUrl = "/") {
  const value = String(rawUrl || "/");
  const qIdx = value.indexOf("?");
  return qIdx === -1 ? value : value.slice(0, qIdx);
}

export function sendApiJson(res, statusCode, payload) {
  if (res.writableEnded) {
    return;
  }
  if (!res.headersSent) {
    res.statusCode = statusCode;
    res.setHeader("Cache-Control", NO_STORE_HEADER);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
  }
  res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
}

async function resolveHandler(pathname) {
  let pending = loadedHandlers.get(pathname);
  if (!pending) {
    const loader = API_ROUTE_LOADERS.get(pathname);
    if (!loader) {
      return null;
    }
    pending = loader()
      .then((mod) => mod.default)
      .catch((err) => {
        loadedHandlers.delete(pathname);
        throw err;
      });
    loadedHandlers.set(pathname, pending);
  }
  return pending;
}

export async function dispatchApiRequest(req, res) {
  const pathname = extractPathname(req.url);
  if (!API_ROUTE_LOADERS.has(pathname)) {
    return false;
  }
  try {
    const handler = await resolveHandler(pathname);
    await handler(req, enhanceResponse(res));
  } catch {
    sendApiJson(res, 500, INTERNAL_ERROR_BODY);
  }
  return true;
}
