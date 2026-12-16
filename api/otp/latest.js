import { ServiceError } from "../_mail/errors.js";
import * as otpLookup from "../_mail/otp-lookup.js";
import { OTP_PROVIDERS } from "../_mail/parsing.js";
import {
  getQueryParams,
  guardOtpRoute,
  handlePreviewRequest,
  parseBool,
  readJsonBody,
  sendValidationError,
} from "../_mail/otp-route.js";

const CORS_OPTIONS = Object.freeze({
  methods: ["GET", "POST", "OPTIONS"],
  headers: ["Content-Type"],
});
const ALLOWED_MODES = new Set([...Object.keys(OTP_PROVIDERS), "microsoft"]);

function validateLookupFields(source, target, mode) {
  const fields = [];
  if (typeof target !== "string" || target.length < 1 || target.length > 4600) {
    fields.push({ loc: [source, "target"], type: "string_length" });
  }
  if (typeof mode !== "string" || mode.length > 24) {
    fields.push({ loc: [source, "mode"], type: "string_too_long" });
  }
  return fields;
}

async function runOtpLookup(res, { target, mode, summaryOnly }) {
  if (!ALLOWED_MODES.has(mode)) {
    return res.status(400).json({ detail: "Chế độ tra cứu không hợp lệ." });
  }
  try {
    const result = mode === "microsoft"
      ? await otpLookup.microsoftInbox(target, { summaryOnly })
      : await otpLookup.latestOtp(target, { provider: mode });
    return res.status(200).json(result);
  } catch (error) {
    if (error instanceof ServiceError) {
      return res.status(error.status).json({
        detail: error.message,
        code: error.code,
        retryable: error.retryable,
      });
    }
    if (error instanceof Error) {
      return res.status(400).json({ detail: error.message });
    }
    return res.status(500).json({
      detail: "Có lỗi xử lý. Vui lòng thử lại.",
      code: "internal_error",
    });
  }
}

export default async function handler(req, res) {
  if (!guardOtpRoute(req, res, CORS_OPTIONS)) {
    return;
  }

  if (req.method === "GET") {
    const getParam = getQueryParams(req);
    const messageId = getParam("message_id");
    const mode = getParam("mode") ?? "higgsfield";
    if (mode === "microsoft" && messageId !== undefined && messageId !== "") {
      return handlePreviewRequest(req, res, getParam);
    }

    const target = getParam("target");
    const summaryOnly = parseBool(getParam("summary_only"));
    const fields = validateLookupFields("query", target, mode);
    if (fields.length) {
      return sendValidationError(res, fields);
    }
    return runOtpLookup(res, { target, mode, summaryOnly });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return sendValidationError(res, [{ loc: ["body"], type: "json_invalid" }]);
  }

  const target = body.target;
  const mode = body.mode ?? "higgsfield";
  const summaryOnly = parseBool(body.summary_only);
  const fields = validateLookupFields("body", target, mode);
  if (fields.length) {
    return sendValidationError(res, fields);
  }

  return runOtpLookup(res, { target, mode, summaryOnly });
}
