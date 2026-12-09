import { defineConfig } from "vite";

const API_ROUTE_LOADERS = new Map([
  ["/api/time", () => import("./api/time.js")],
  ["/api/otp/latest", () => import("./api/otp/latest.js")],
  ["/api/otp/preview", () => import("./api/otp/preview.js")],
]);

const INTERNAL_ERROR_BODY = JSON.stringify({
  detail: "Có lỗi xử lý. Vui lòng thử lại.",
  code: "internal_error",
});

function enhanceResponse(res) {
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload) => {
    if (!res.getHeader("Content-Type")) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
    }
    res.end(JSON.stringify(payload));
    return res;
  };
  res.send = (payload) => {
    res.end(payload);
    return res;
  };
  return res;
}

function localApiPlugin() {
  const loadedHandlers = new Map();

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

  return {
    name: "dovie-local-api",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const rawUrl = req.url || "/";
        if (!rawUrl.startsWith("/api/")) {
          return next();
        }
        const qIdx = rawUrl.indexOf("?");
        const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
        if (!API_ROUTE_LOADERS.has(pathname)) {
          return next();
        }
        try {
          const handler = await resolveHandler(pathname);
          await handler(req, enhanceResponse(res));
        } catch {
          if (!res.writableEnded) {
            if (!res.headersSent) {
              res.statusCode = 500;
              res.setHeader("Content-Type", "application/json; charset=utf-8");
            }
            res.end(INTERNAL_ERROR_BODY);
          }
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [localApiPlugin()],
});
