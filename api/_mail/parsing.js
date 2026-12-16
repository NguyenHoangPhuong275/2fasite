const OTP_PATTERN = /(?<!\d)\d{6}(?!\d)/;
const OTP_PATTERN_GLOBAL = new RegExp(OTP_PATTERN.source, "g");
const EXTENDED_OTP_PATTERN_GLOBAL = /(?<!\d)\d{6,8}(?!\d)/g;
const CONTEXT_OTP = /(?:verification|security|one[- ]?time|otp|code|mã)[^\d]{0,40}(\d{6})(?!\d)/i;
const CONTEXT_OTP_GLOBAL = new RegExp(CONTEXT_OTP.source, "gi");
const INBOX_CONTEXT_OTP = /(?:verification|security|single[- ]?use|one[- ]?time|otp|passcode|code|mã(?:\s+bảo\s+mật|\s+xác\s+(?:nhận|minh|thực))?)[^\d]{0,40}(?<!\w)([0-9]{6,8})(?!\w)/i;
const INBOX_CONTEXT_OTP_GLOBAL = new RegExp(INBOX_CONTEXT_OTP.source, "gi");
const SUBJECT_OTP_PATTERNS = Object.freeze([
  /^\s*(\d{6,8})\s+is your (?:[\w.-]+\s+)?(?:verification|security|sign[- ]?in|log[- ]?in|one[- ]?time) code\b/i,
  /^\s*use code (\d{6,8})\s+to (?:log[- ]?in|sign[- ]?in|verify)\b/i,
]);
const SIX_DIGITS_GLOBAL = /(?<![\w])([0-9]{6})(?![\w])/g;
export const AUTH_SUBJECT = /code|verif(?:y|ication)|confirm(?:ation)?|password\s+reset|security|sign[ -]?in|log[ -]?in|mã|xác (?:nhận|thực)/i;

export const OTP_PROVIDERS = Object.freeze({
  higgsfield: Object.freeze({
    id: "higgsfield",
    domains: Object.freeze(["higgsfield.ai"]),
    imapSearchFroms: Object.freeze(["higgsfield"]),
    allowExtendedDigits: false,
  }),
  muse: Object.freeze({
    id: "muse",
    domains: Object.freeze(["muse.ai", "meta.com"]),
    imapSearchFroms: Object.freeze(["muse", "meta"]),
    allowExtendedDigits: true,
  }),
});

export function resolveOtpProvider(provider = "higgsfield") {
  if (provider && typeof provider === "object" && OTP_PROVIDERS[provider.id] === provider) {
    return provider;
  }
  const key = String(provider || "higgsfield").toLowerCase();
  const config = OTP_PROVIDERS[key];
  if (!config) {
    throw new Error("Chế độ tra cứu không hợp lệ.");
  }
  return config;
}

const EMAIL_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
export const EMAIL_PATTERN = new RegExp(`^[a-z0-9][a-z0-9._-]*@${EMAIL_LABEL}(?:\\.${EMAIL_LABEL})+$`);

export const RECIPIENT_HEADERS = Object.freeze([
  "Original-Recipient",
  "X-Original-To",
  "Delivered-To",
  "Envelope-To",
  "X-Forwarded-To",
  "Resent-To",
  "To",
  "Cc",
]);

export const SCOPE_HEADERS = Object.freeze([
  "From",
  "Subject",
  "Date",
  ...RECIPIENT_HEADERS,
  "X-ICLOUD-HME",
  "Authentication-Results",
]);

export const RFC822_PREFIX_RE = /^rfc822\s*;\s*/i;
const HME_FIELD_RE = /(?:^|;)\s*([a-z])=([^;]*)/g;
const DKIM_PASS_RE = /^dkim-verifier\.icloud\.com\s*;\s*dkim=pass\b/;
const DKIM_DOMAIN_RE = /\bheader\.d\s*=\s*([^\s;]+)/;
const SPF_PASS_RE = /^spf\.icloud\.com\s*;\s*spf=pass\b/;
const SPF_MAILFROM_RE = /\bsmtp\.mailfrom\s*=\s*([^\s;]+)/;
const ENCODED_WORD_RE = /=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g;
const ADJACENT_ENCODED_WORD_RE = /\?=\s+=\?/g;
const QP_SOFT_BREAK_RE = /=\r?\n/g;
const WS_STRIP_RE = /\s+/g;
const HTML_ENTITY_RE = /&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g;
const HTML_TOKEN_RE = /<!--[\s\S]*?-->|<\/?([a-zA-Z][a-zA-Z0-9:-]*)(?:\s[^<>]*?)?\/?>|([^<]+)/g;
const HEADER_UNFOLD_RE = /\r?\n[ \t]+/g;
const LINE_SPLIT_RE = /\r?\n/;
const CHARSET_PARAM_RE = /(?:^|;)\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]+))/i;
const BOUNDARY_PARAM_RE = /(?:^|;)\s*boundary\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]+))/i;
const ADDR_COMMENT_RE = /\((?:[^()\\]|\\.)*\)/g;
const ADDR_ANGLE_RE = /<([^<>]+)>/;
const ADDR_QUOTED_RE = /^"(.*)"$/;
const ADDR_BARE_RE = /[^\s<>",;]+@[^\s<>",;]+/;
const TRIM_QUOTES_RE = /^"+|"+$/g;
const TRIM_ANGLE_QUOTES_RE = /^["<>]+|["<>]+$/g;
const INTERNALDATE_RE = /INTERNALDATE\s+"([^"]+)"/i;
const INTERNALDATE_PARTS_RE = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+([+-])(\d{2})(\d{2})$/;

const MONTHS = Object.freeze({
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
});
const NAMED_ENTITIES = Object.freeze({
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  copy: "©",
});

const MAX_DECODERS = 16;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const TEXT_DECODERS = new Map();

function decodeBytesWithCharset(bytes, charset) {
  const normalized = String(charset || "utf-8").trim().toLowerCase();
  if (!normalized || normalized === "utf-8" || normalized === "utf8") {
    return UTF8_DECODER.decode(bytes);
  }
  let decoder = TEXT_DECODERS.get(normalized);
  if (!decoder) {
    try {
      decoder = new TextDecoder(normalized, { fatal: false });
    } catch {
      return UTF8_DECODER.decode(bytes);
    }
    if (TEXT_DECODERS.size >= MAX_DECODERS) {
      const oldest = TEXT_DECODERS.keys().next().value;
      TEXT_DECODERS.delete(oldest);
    }
    TEXT_DECODERS.set(normalized, decoder);
  }
  return decoder.decode(bytes);
}

function hexVal(code) {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function decodeQuotedPrintableBytes(text, { underscoreAsSpace = false } = {}) {
  const input = String(text || "").replace(QP_SOFT_BREAK_RE, "");
  const out = [];
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 0x3d && i + 2 < input.length) {
      const hi = hexVal(input.charCodeAt(i + 1));
      const lo = hexVal(input.charCodeAt(i + 2));
      if (hi !== -1 && lo !== -1) {
        out.push((hi << 4) | lo);
        i += 2;
        continue;
      }
    }
    if (underscoreAsSpace && code === 0x5f) {
      out.push(0x20);
      continue;
    }
    if (code < 128) {
      out.push(code);
    } else {
      const cp = input.codePointAt(i);
      const ch = cp > 0xffff ? input.slice(i, i + 2) : input[i];
      if (cp > 0xffff) {
        i += 1;
      }
      const encoded = Buffer.from(ch, "utf8");
      for (const byte of encoded) {
        out.push(byte);
      }
    }
  }
  return Uint8Array.from(out);
}

export function decodeStr(value) {
  if (typeof value !== "string" || !value) {
    return "";
  }
  if (!value.includes("=?")) {
    return value;
  }
  const collapsed = value.replace(ADJACENT_ENCODED_WORD_RE, "?==?");
  return collapsed.replace(ENCODED_WORD_RE, (full, charset, encoding, data) => {
    try {
      const bytes = encoding === "B" || encoding === "b"
        ? Buffer.from(data.replace(WS_STRIP_RE, ""), "base64")
        : decodeQuotedPrintableBytes(data, { underscoreAsSpace: true });
      return decodeBytesWithCharset(bytes, charset);
    } catch {
      return full;
    }
  });
}

export function decodeHtmlEntities(text) {
  const str = String(text || "");
  if (!str.includes("&")) {
    return str;
  }
  return str.replace(HTML_ENTITY_RE, (full, entity) => {
    if (entity[0] === "#") {
      const isHex = entity[1] === "x" || entity[1] === "X";
      const cp = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    const lower = entity.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : full;
  });
}

function extractHtmlMailText(html) {
  if (typeof html !== "string" || !html) {
    return "";
  }
  const parts = [];
  HTML_TOKEN_RE.lastIndex = 0;
  let ignoredDepth = 0;
  let match;

  while ((match = HTML_TOKEN_RE.exec(html)) !== null) {
    const full = match[0];
    if (full.startsWith("<!--")) {
      continue;
    }
    const rawTag = match[1];
    const textNode = match[2];
    if (textNode !== undefined) {
      if (!ignoredDepth) {
        parts.push(decodeHtmlEntities(textNode));
      }
      continue;
    }
    if (!rawTag) {
      continue;
    }
    const tag = rawTag.toLowerCase();
    const isEnd = full.startsWith("</");
    const isSelfClosing = full.endsWith("/>");
    if (tag === "style" || tag === "script") {
      if (isEnd) {
        ignoredDepth = Math.max(0, ignoredDepth - 1);
      } else if (!isSelfClosing) {
        ignoredDepth += 1;
      }
      continue;
    }
    if (ignoredDepth) {
      continue;
    }
    if (tag === "br" || tag === "p" || tag === "div" || tag === "tr" || tag === "li") {
      parts.push("\n");
    }
  }

  return parts.join("");
}

function splitHeaderAndBody(rawBuffer) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(String(rawBuffer || ""), "utf8");
  let sepIndex = buf.indexOf("\r\n\r\n");
  let sepLen = 4;
  const lfIndex = buf.indexOf("\n\n");
  if (lfIndex !== -1 && (sepIndex === -1 || lfIndex < sepIndex)) {
    sepIndex = lfIndex;
    sepLen = 2;
  }
  if (sepIndex === -1) {
    return { headerText: buf.toString("latin1"), bodyBuffer: Buffer.alloc(0) };
  }
  return {
    headerText: buf.subarray(0, sepIndex).toString("latin1"),
    bodyBuffer: buf.subarray(sepIndex + sepLen),
  };
}

function parseHeadersMap(headerText) {
  const headers = new Map();
  const unfolded = String(headerText || "").replace(HEADER_UNFOLD_RE, " ");
  const lines = unfolded.split(LINE_SPLIT_RE);
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) {
      continue;
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (!name) {
      continue;
    }
    const existing = headers.get(name);
    if (existing) {
      existing.push(value);
    } else {
      headers.set(name, [value]);
    }
  }
  return headers;
}

function extractHeaderParam(headerValue, regex) {
  const match = regex.exec(String(headerValue || ""));
  return match ? (match[1] ?? match[2] ?? match[3] ?? "").trim() : "";
}

function createMimeMessage(headers, bodyBuffer) {
  return {
    headers,
    bodyBuffer,
    get(name, fallback = "") {
      const values = headers.get(String(name).toLowerCase());
      return values && values.length ? values[0] : fallback;
    },
    getAll(name) {
      return headers.get(String(name).toLowerCase()) || [];
    },
    getContentType() {
      const raw = this.get("content-type", "text/plain");
      const semi = raw.indexOf(";");
      return (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase() || "text/plain";
    },
    getContentCharset() {
      return extractHeaderParam(this.get("content-type", ""), CHARSET_PARAM_RE) || "utf-8";
    },
    getContentDisposition() {
      const raw = this.get("content-disposition", "");
      const semi = raw.indexOf(";");
      return (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase();
    },
    getBoundary() {
      return extractHeaderParam(this.get("content-type", ""), BOUNDARY_PARAM_RE);
    },
    getTransferEncoding() {
      return this.get("content-transfer-encoding", "").trim().toLowerCase();
    },
    isMultipart() {
      return this.getContentType().startsWith("multipart/");
    },
  };
}

export function parseMimeMessage(rawInput) {
  const { headerText, bodyBuffer } = splitHeaderAndBody(rawInput);
  return createMimeMessage(parseHeadersMap(headerText), bodyBuffer);
}

function splitMultipartParts(bodyBuffer, boundary) {
  if (!boundary) {
    return [];
  }
  const delim = Buffer.from(`--${boundary}`, "latin1");
  let pos = bodyBuffer.indexOf(delim);
  if (pos === -1) {
    return [];
  }
  const parts = [];
  while (pos !== -1) {
    let start = pos + delim.length;
    const nextPos = bodyBuffer.indexOf(delim, start);
    let end = nextPos === -1 ? bodyBuffer.length : nextPos;
    if (end - start >= 2 && bodyBuffer[start] === 0x2d && bodyBuffer[start + 1] === 0x2d) {
      break;
    }
    if (end - start >= 2 && bodyBuffer[start] === 0x0d && bodyBuffer[start + 1] === 0x0a) {
      start += 2;
    } else if (end - start >= 1 && bodyBuffer[start] === 0x0a) {
      start += 1;
    }
    if (end - start >= 2 && bodyBuffer[end - 2] === 0x0d && bodyBuffer[end - 1] === 0x0a) {
      end -= 2;
    } else if (end - start >= 1 && bodyBuffer[end - 1] === 0x0a) {
      end -= 1;
    }
    if (end > start) {
      parts.push(parseMimeMessage(bodyBuffer.subarray(start, end)));
    }
    pos = nextPos;
  }
  return parts;
}

function* walkBodyParts(msg, depth = 0) {
  if (depth > 8 || msg.getContentDisposition() === "attachment") {
    return;
  }
  if (msg.isMultipart()) {
    const boundary = msg.getBoundary();
    for (const part of splitMultipartParts(msg.bodyBuffer, boundary)) {
      yield* walkBodyParts(part, depth + 1);
    }
    return;
  }
  yield msg;
}

function decodePartPayload(part) {
  const encoding = part.getTransferEncoding();
  const raw = part.bodyBuffer;
  if (!raw || !raw.length) {
    return "";
  }
  let decodedBytes;
  if (encoding === "base64") {
    decodedBytes = Buffer.from(raw.toString("latin1").replace(WS_STRIP_RE, ""), "base64");
  } else if (encoding === "quoted-printable") {
    decodedBytes = decodeQuotedPrintableBytes(raw.toString("latin1"));
  } else {
    decodedBytes = raw;
  }
  return decodeBytesWithCharset(decodedBytes, part.getContentCharset());
}

export function extractBodyAndOtp(msg, { allowExtendedDigits = false } = {}) {
  const plain = [];
  const html = [];
  for (const part of walkBodyParts(msg)) {
    const ct = part.getContentType();
    if (ct !== "text/plain" && ct !== "text/html") {
      continue;
    }
    const text = decodePartPayload(part);
    if (!text) {
      continue;
    }
    if (ct === "text/plain") {
      plain.push(text);
    } else {
      html.push(text);
    }
  }
  let body = plain.join("\n").trim();
  if (!body && html.length) {
    body = extractHtmlMailText(html.join("\n")).trim();
  }
  const contextual = CONTEXT_OTP.exec(body);
  if (contextual) {
    return { body, otp: contextual[1] };
  }
  if (allowExtendedDigits) {
    const extended = INBOX_CONTEXT_OTP.exec(body);
    if (extended) {
      return { body, otp: extended[1] };
    }
  }
  const match = OTP_PATTERN.exec(body);
  const otp = match ? match[0] : null;
  return { body, otp };
}

export function parseAddresses(rawHeaderValues) {
  const values = Array.isArray(rawHeaderValues) ? rawHeaderValues : [rawHeaderValues];
  const results = [];

  for (const raw of values) {
    if (typeof raw !== "string" || !raw.trim()) {
      continue;
    }
    const text = raw.includes("(") ? raw.replace(ADDR_COMMENT_RE, " ") : raw;
    const tokens = [];
    let current = "";
    let inQuotes = false;
    let escaped = false;
    let angleDepth = 0;

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (escaped) {
        current += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\" && inQuotes) {
        current += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
        current += ch;
        continue;
      }
      if (!inQuotes) {
        if (ch === "<") angleDepth += 1;
        else if (ch === ">" && angleDepth > 0) angleDepth -= 1;
        else if (ch === "," && angleDepth === 0) {
          const trimmed = current.trim();
          if (trimmed) tokens.push(trimmed);
          current = "";
          continue;
        }
      }
      current += ch;
    }
    const tail = current.trim();
    if (tail) {
      tokens.push(tail);
    }

    for (const token of tokens) {
      const angle = ADDR_ANGLE_RE.exec(token);
      if (angle) {
        const addr = angle[1].trim();
        const name = token.slice(0, angle.index).trim().replace(ADDR_QUOTED_RE, "$1");
        if (addr.includes("@")) {
          results.push({ name, address: addr });
        }
        continue;
      }
      const bare = ADDR_BARE_RE.exec(token);
      if (bare) {
        results.push({ name: "", address: bare[0].trim() });
      }
    }
  }

  return results;
}

export function addressHasPlusTag(addr) {
  if (typeof addr !== "string") return false;
  const at = addr.indexOf("@");
  if (at <= 0) return false;
  const plus = addr.indexOf("+");
  return plus !== -1 && plus < at;
}

function recipientAddresses(msg) {
  const addresses = [];
  for (const key of RECIPIENT_HEADERS) {
    for (const raw of msg.getAll(key)) {
      const header = decodeStr(raw).replace(RFC822_PREFIX_RE, "");
      for (const item of parseAddresses([header])) {
        if (item.address.includes("@")) {
          addresses.push(item.address.toLowerCase());
        }
      }
    }
  }
  return addresses;
}

function matchesProviderDomain(domain, providerConfig) {
  const normalized = String(domain || "").toLowerCase();
  return providerConfig.domains.some(
    (allowed) => normalized === allowed || normalized.endsWith(`.${allowed}`),
  );
}

function authenticatedProviderRelay(msg, recipients, providerConfig) {
  const recipientSet = new Set(recipients);
  let originalSender = false;
  for (const header of msg.getAll("X-ICLOUD-HME")) {
    const fields = Object.create(null);
    const lower = header.toLowerCase();
    HME_FIELD_RE.lastIndex = 0;
    let m;
    while ((m = HME_FIELD_RE.exec(lower)) !== null) {
      fields[m[1]] = m[2].trim();
    }
    const sender = fields.s || "";
    const at = sender.indexOf("@");
    if (
      at > 0
      && sender.indexOf("@", at + 1) === -1
      && recipientSet.has(fields.p || "")
      && matchesProviderDomain(sender.slice(at + 1), providerConfig)
    ) {
      originalSender = true;
    }
  }
  if (!originalSender) {
    return false;
  }
  for (const header of msg.getAll("Authentication-Results")) {
    const normalized = header.replace(WS_STRIP_RE, " ").trim().toLowerCase();
    if (DKIM_PASS_RE.test(normalized)) {
      const domainMatch = DKIM_DOMAIN_RE.exec(normalized);
      if (domainMatch && matchesProviderDomain(domainMatch[1].replace(TRIM_QUOTES_RE, ""), providerConfig)) {
        return true;
      }
    }
    if (SPF_PASS_RE.test(normalized)) {
      const senderMatch = SPF_MAILFROM_RE.exec(normalized);
      if (senderMatch) {
        const cleaned = senderMatch[1].replace(TRIM_ANGLE_QUOTES_RE, "");
        const at = cleaned.lastIndexOf("@");
        const domain = at !== -1 ? cleaned.slice(at + 1) : cleaned;
        if (matchesProviderDomain(domain, providerConfig)) {
          return true;
        }
      }
    }
  }
  return false;
}

function hasValidProviderSender(msg, recipients, providerConfig) {
  const senders = parseAddresses(msg.getAll("From").map((value) => decodeStr(value)));
  if (senders.length !== 1) {
    return false;
  }
  const sender = senders[0].address.toLowerCase();
  const at = sender.indexOf("@");
  if (at <= 0 || sender.indexOf("@", at + 1) !== -1) {
    return false;
  }
  const domain = sender.slice(at + 1);
  return matchesProviderDomain(domain, providerConfig)
    || (domain === "icloud.com" && authenticatedProviderRelay(msg, recipients, providerConfig));
}

export function isProviderMessage(msg, provider = "higgsfield") {
  const providerConfig = resolveOtpProvider(provider);
  const recipients = recipientAddresses(msg);
  if (!recipients.length || recipients.some(addressHasPlusTag)) {
    return false;
  }
  return hasValidProviderSender(msg, recipients, providerConfig);
}

export function matchProviderRecipient(msg, target, provider = "higgsfield") {
  const providerConfig = resolveOtpProvider(provider);
  const recipients = recipientAddresses(msg);
  if (!recipients.length || !recipients.includes(target) || recipients.some(addressHasPlusTag)) {
    return null;
  }
  return hasValidProviderSender(msg, recipients, providerConfig) ? recipients : null;
}

export function isDirectProviderSender(sender, target, provider = "higgsfield") {
  const providerConfig = resolveOtpProvider(provider);
  if (typeof sender !== "string" || !sender || sender.includes("\r") || sender.includes("\n")) {
    return false;
  }
  if (typeof target !== "string" || !target.includes("@") || addressHasPlusTag(target)) {
    return false;
  }
  const parsedSenders = parseAddresses([decodeStr(sender)]);
  if (parsedSenders.length !== 1) {
    return false;
  }
  const addr = parsedSenders[0].address.toLowerCase();
  const at = addr.indexOf("@");
  if (at <= 0 || addr.indexOf("@", at + 1) !== -1) {
    return false;
  }
  return matchesProviderDomain(addr.slice(at + 1), providerConfig);
}

export function isHiggsfieldMessage(msg) {
  return isProviderMessage(msg, "higgsfield");
}

export function matchHiggsfieldRecipient(msg, target) {
  return matchProviderRecipient(msg, target, "higgsfield");
}

export function isDirectHiggsfieldSender(sender, target) {
  return isDirectProviderSender(sender, target, "higgsfield");
}

function matchSubjectOtp(subject, allowExtendedDigits = false) {
  if (typeof subject !== "string" || !subject) {
    return null;
  }
  for (const pattern of SUBJECT_OTP_PATTERNS) {
    const match = pattern.exec(subject);
    if (!match) {
      continue;
    }
    const code = match[1];
    if (!allowExtendedDigits && code.length !== 6) {
      return null;
    }
    const allMatches = subject.match(allowExtendedDigits ? EXTENDED_OTP_PATTERN_GLOBAL : OTP_PATTERN_GLOBAL) || [];
    return allMatches.length === 1 ? code : null;
  }
  return null;
}

export function hasSubjectOtp(summary, { allowExtendedDigits = false } = {}) {
  return matchSubjectOtp(summary?.subject, allowExtendedDigits) !== null;
}

export function extractSubjectOtp(msg, { allowExtendedDigits = false } = {}) {
  return matchSubjectOtp(decodeStr(msg.get("Subject", "")).trim(), allowExtendedDigits);
}

function getWorkerSources(record) {
  const subject = typeof record?.subject === "string" ? record.subject : "";
  const plain = typeof record?.text === "string" ? record.text : "";
  const rawHtml = typeof record?.html === "string" ? record.html : "";
  const html = rawHtml ? extractHtmlMailText(rawHtml) : "";
  return { subject, plain, html };
}

function collectPatternMatches(regex, source, candidates) {
  if (!source) return true;
  regex.lastIndex = 0;
  let m;
  while ((m = regex.exec(source)) !== null) {
    candidates.add(m[1]);
    if (candidates.size > 1) {
      return false;
    }
  }
  return true;
}

function extractWorkerOtpFromSources(subject, plain, html) {
  const candidates = new Set();
  if (
    !collectPatternMatches(CONTEXT_OTP_GLOBAL, subject, candidates)
    || !collectPatternMatches(CONTEXT_OTP_GLOBAL, plain, candidates)
    || !collectPatternMatches(CONTEXT_OTP_GLOBAL, html, candidates)
  ) {
    return null;
  }
  if (AUTH_SUBJECT.test(subject) && !collectPatternMatches(SIX_DIGITS_GLOBAL, subject, candidates)) {
    return null;
  }
  if (!candidates.size) {
    if (
      !collectPatternMatches(SIX_DIGITS_GLOBAL, plain, candidates)
      || !collectPatternMatches(SIX_DIGITS_GLOBAL, html, candidates)
    ) {
      return null;
    }
  }
  return candidates.size === 1 ? candidates.values().next().value : null;
}

export function extractWorkerOtp(record) {
  const { subject, plain, html } = getWorkerSources(record);
  return extractWorkerOtpFromSources(subject, plain, html);
}

export function extractInboxOtp(record) {
  const { subject, plain, html } = getWorkerSources(record);
  const six = extractWorkerOtpFromSources(subject, plain, html);
  if (six !== null) {
    return six;
  }
  const candidates = new Set();
  if (
    !collectPatternMatches(INBOX_CONTEXT_OTP_GLOBAL, subject, candidates)
    || !collectPatternMatches(INBOX_CONTEXT_OTP_GLOBAL, plain, candidates)
    || !collectPatternMatches(INBOX_CONTEXT_OTP_GLOBAL, html, candidates)
  ) {
    return null;
  }
  return candidates.size === 1 ? candidates.values().next().value : null;
}

export function extractProviderOtp(record, provider = "higgsfield") {
  const providerConfig = resolveOtpProvider(provider);
  return providerConfig.allowExtendedDigits ? extractInboxOtp(record) : extractWorkerOtp(record);
}

function parseInternalDate(metadata) {
  const text = Buffer.isBuffer(metadata) ? metadata.toString("latin1") : String(metadata || "");
  const match = INTERNALDATE_RE.exec(text);
  if (!match) {
    return null;
  }
  const parts = INTERNALDATE_PARTS_RE.exec(match[1].trim());
  if (!parts) {
    return null;
  }
  const month = MONTHS[parts[2].toLowerCase()];
  if (month === undefined) {
    return null;
  }
  const day = Number.parseInt(parts[1], 10);
  const year = Number.parseInt(parts[3], 10);
  const hour = Number.parseInt(parts[4], 10);
  const min = Number.parseInt(parts[5], 10);
  const sec = Number.parseInt(parts[6], 10);
  const sign = parts[7] === "-" ? -1 : 1;
  const tzHours = Number.parseInt(parts[8], 10);
  const tzMins = Number.parseInt(parts[9], 10);
  const utcMs = Date.UTC(year, month, day, hour, min, sec) - sign * ((tzHours * 60 + tzMins) * 60 * 1000);
  return Number.isFinite(utcMs) ? utcMs / 1000 : null;
}

export function receivedAt(msg, metadata) {
  const internal = parseInternalDate(metadata);
  if (internal !== null) {
    return internal;
  }
  const dateHeader = msg.get("Date", "");
  if (!dateHeader) {
    return null;
  }
  const ms = Date.parse(dateHeader);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

export function formatRfc2822Date(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) {
    return "";
  }
  return new Date(seconds * 1000).toUTCString();
}

function validTimestamp(stamp) {
  return typeof stamp === "number" && Number.isFinite(stamp) ? stamp : null;
}

export function serializeHeaderOtp(uid, msg, otp, receivedTimestamp = null, { recipients } = {}) {
  const to = decodeStr(msg.get("To", ""));
  const addresses = recipients ?? recipientAddresses(msg);
  const subject = decodeStr(msg.get("Subject", ""));
  return {
    id: String(uid),
    subject,
    from: decodeStr(msg.get("From", "")),
    to,
    originalRecipient: msg.get("Original-Recipient", ""),
    recipient: addresses[0] || to,
    date: msg.get("Date", ""),
    receivedAt: validTimestamp(receivedTimestamp),
    otp,
    snippet: subject.slice(0, 200) + (subject.length > 200 ? "…" : ""),
  };
}

export function serializeMessage(
  uid,
  msg,
  receivedTimestamp = null,
  { includeBody = false, recipients, allowExtendedDigits = false } = {},
) {
  const { body, otp } = extractBodyAndOtp(msg, { allowExtendedDigits });
  const to = decodeStr(msg.get("To", ""));
  const addresses = recipients ?? recipientAddresses(msg);
  const snippet = body.replace(WS_STRIP_RE, " ").trim();
  const base = {
    id: String(uid),
    subject: decodeStr(msg.get("Subject", "")),
    from: decodeStr(msg.get("From", "")),
    to,
    originalRecipient: msg.get("Original-Recipient", ""),
    recipient: addresses[0] || to,
    date: msg.get("Date", ""),
    receivedAt: validTimestamp(receivedTimestamp),
    otp,
    snippet: snippet.slice(0, 200) + (snippet.length > 200 ? "…" : ""),
  };
  if (includeBody) {
    base.body = body;
  }
  return base;
}
