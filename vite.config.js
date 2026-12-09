import { defineConfig } from "vite";
import { dispatchApiRequest, extractPathname } from "./api/_router.js";

function localApiPlugin() {
  return {
    name: "dovie-local-api",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!extractPathname(req.url).startsWith("/api/")) {
          return next();
        }
        const handled = await dispatchApiRequest(req, res);
        if (!handled) {
          return next();
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [localApiPlugin()],
});
