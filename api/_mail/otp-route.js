import { applyCors, ensureTrustedBrowserRequest } from "../_security.js";
import { PREVIEW_CSP, renderEmailPreview } from "./email-preview.js";
import { ServiceError } from "./errors.js";
import { NO_STORE_HEADER } from "./http.js";
import * as otpLookup from "./otp-lookup.js";

const MAX_JSON_BODY_BYTES = 32 * 1024;
const MESSAGE_ID_RE = /^[A-Za-z0-9_+=-]{1,256}$/;
const MAIL_TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

export function guardOtpRoute(req, res, corsOptions) {
  const { originTrusted } = applyCors(req, res, corsOptions);
  res.setHeader("Cache-Control", NO_STORE_HEADER);

  if (req.method === "OPTIONS") {
    if (originTrusted) {
      res.status(204).end();
    } else {
      res.status(403).json({ error: "Forbidden origin", detail: "Chỉ truy cập từ giao diện cùng địa chỉ." });
    }
    return false;
  }

  if (!corsOptions.methods.includes(req.method)) {
    res.status(405).json({ detail: "Method not allowed" });
    return false;
  }

  return ensureTrustedBrowserRequest(req, res);
}

export function getQueryParams(req) {
  if (req.query && typeof req.query === "object") {
    return (name) => {
      if (!Object.prototype.hasOwnProperty.call(req.query, name)) {
        return undefined;
      }
      const val = req.query[name];
      return Array.isArray(val) ? val[0] : val;
    };
  }
  if (typeof req.url === "string") {
    const qIdx = req.url.indexOf("?");
    if (qIdx !== -1) {
      const hIdx = req.url.indexOf("#", qIdx + 1);
      const queryStr = hIdx === -1 ? req.url.slice(qIdx + 1) : req.url.slice(qIdx + 1, hIdx);
      const params = new URLSearchParams(queryStr);
      return (name) => params.get(name) ?? undefined;
    }
  }
  return () => undefined;
}

export function parseBool(value) {
  if (typeof value === "boolean") return value;
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "true" || normalized === "1";
}

export async function readJsonBody(req) {
  if (req.body !== undefined) {
    if (typeof req.body === "string") {
      if (Buffer.byteLength(req.body, "utf8") > MAX_JSON_BODY_BYTES) {
        throw new Error("Body too large");
      }
      const parsed = JSON.parse(req.body);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Invalid JSON body");
      }
      return parsed;
    }
    if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
      return req.body;
    }
    throw new Error("Invalid JSON body");
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new Error("Body too large");
    }
    chunks.push(buf);
  }
  if (!chunks.length) {
    throw new Error("Empty body");
  }
  const text = chunks.length === 1
    ? chunks[0].toString("utf8")
    : Buffer.concat(chunks, total).toString("utf8");
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid JSON body");
  }
  return parsed;
}

export function sendValidationError(res, fields) {
  return res.status(422).json({
    detail: "Thông tin yêu cầu chưa hợp lệ.",
    code: "validation",
    fields,
  });
}

function sendHtml(res, status, html) {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Content-Security-Policy", PREVIEW_CSP);
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (typeof res.send === "function") {
    return res.status(status).send(html);
  }
  res.statusCode = status;
  return res.end(html);
}

export async function handlePreviewRequest(req, res, getParam = getQueryParams(req)) {
  const target = getParam("target");
  const mode = getParam("mode") ?? "microsoft";
  const messageId = getParam("message_id");
  const mailToken = getParam("mail_token") ?? "";
  const textFallback = parseBool(getParam("text_fallback"));

  const fields = [];
  if (typeof target !== "string" || target.length < 1 || target.length > 4600) {
    fields.push({ loc: ["query", "target"], type: "string_length" });
  }
  if (typeof messageId !== "string" || !MESSAGE_ID_RE.test(messageId)) {
    fields.push({ loc: ["query", "message_id"], type: "string_pattern_mismatch" });
  }
  if (mailToken && (typeof mailToken !== "string" || !MAIL_TOKEN_RE.test(mailToken))) {
    fields.push({ loc: ["query", "mail_token"], type: "string_pattern_mismatch" });
  }
  if (fields.length) {
    return sendValidationError(res, fields);
  }
  if (mode !== "microsoft") {
    return res.status(400).json({ detail: "Chế độ tra cứu không hợp lệ." });
  }

  let status = 200;
  let html;
  try {
    html = await otpLookup.microsoftPreview(target, messageId, {
      mailToken,
      includeText: textFallback,
    });
    if (!html) {
      status = 404;
      html = renderEmailPreview("", { text: "Thư Microsoft này không còn khả dụng." });
    }
  } catch (error) {
    if (error instanceof ServiceError) {
      status = error.status;
      html = renderEmailPreview("", { text: error.message });
    } else {
      return res.status(400).json({ detail: error instanceof Error ? error.message : "Yêu cầu không hợp lệ." });
    }
  }
  return sendHtml(res, status, html);
}
