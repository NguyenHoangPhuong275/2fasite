import { guardOtpRoute, handlePreviewRequest } from "../_mail/otp-route.js";

const CORS_OPTIONS = Object.freeze({
  methods: ["GET", "OPTIONS"],
  headers: ["Content-Type"],
});

export default async function handler(req, res) {
  if (!guardOtpRoute(req, res, CORS_OPTIONS)) {
    return;
  }
  return handlePreviewRequest(req, res);
}
