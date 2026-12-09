import { decodeHtmlEntities } from "./parsing.js";

export const EMAIL_BODY_LIMIT = 20_000;
const EMAIL_HTML_LIMIT = 250_000;

export const PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; "
  + "base-uri 'none'; form-action 'none'; frame-ancestors 'self'; "
  + "sandbox allow-popups allow-popups-to-escape-sandbox";

const ALLOWED_TAGS = new Set(
  "a b blockquote br center div em h1 h2 h3 hr i img li ol p small span strong table tbody td th thead tr u ul".split(" "),
);
const VOID_TAGS = new Set(["br", "hr", "img"]);
const SKIP_TAGS = new Set(["head", "script", "style", "template", "iframe", "object", "svg", "math"]);
const SAFE_ATTR_NAMES = [
  "align", "valign", "width", "height", "border",
  "cellpadding", "cellspacing", "colspan", "rowspan", "bgcolor",
];
const SAFE_STYLE_RE = /^[\w\s:#.,;%()"'!+\-]*$/;
const SAFE_ATTR_RE = /^[\w#% .-]{1,32}$/;
const CSS_URL_RE = /\burl\s*\(/i;
const CTRL_URL_RE = /[\x00-\x20\x7f\\]/;
const URL_PATH_DELIM_RE = /[/?#]/;
const NEWLINE_NORM_RE = /\r\n?|[\u2028\u2029]/g;
const WS_INLINE_RE = /[^\S\n]+/g;
const WS_NEWLINE_RE = / *\n */g;
const MULTI_NL_RE = /\n{3,}/g;
const INVISIBLE_RE = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const ATTR_RE = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const HTML_TOKEN_RE = /<!--[\s\S]*?-->|<\/?([a-zA-Z][a-zA-Z0-9:-]*)(\s[^<>]*?)?\/?>|([^<]+)/g;
const ESCAPE_HTML_RE = /[&<>"']/g;
const ESCAPE_HTML_MAP = Object.freeze({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#x27;",
});

const TEXT_SKIP_TAGS = new Set(["head", "script", "style"]);
const TEXT_BREAK_TAGS = new Set(["br", "hr"]);
const TEXT_BLOCK_TAGS = new Set([
  "address", "article", "blockquote", "div", "footer",
  "h1", "h2", "h3", "h4", "li", "p", "section", "tr",
]);

const PREVIEW_STYLE =
  "<title>Microsoft email</title><style>body{margin:0;color:#171717;background:#fff;"
  + "font:16px system-ui,sans-serif;overflow-wrap:anywhere}"
  + "img{max-width:100%;height:auto}table,td,th{max-width:100%!important;min-width:0!important}"
  + "body.plain{color:#f4f0e8;background:#251719;font-size:14px;line-height:1.65}"
  + "pre{font:inherit;white-space:pre-wrap;margin:0;padding:16px}.plain p{margin:0 16px 16px}"
  + "</style></head>";

function escapeHtml(value) {
  const str = String(value || "");
  return str.replace(ESCAPE_HTML_RE, (ch) => ESCAPE_HTML_MAP[ch]);
}

function parseAttributes(attrString) {
  const attrs = Object.create(null);
  ATTR_RE.lastIndex = 0;
  let match;
  while ((match = ATTR_RE.exec(attrString)) !== null) {
    const name = match[1].toLowerCase();
    const rawVal = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[name] = decodeHtmlEntities(rawVal);
  }
  return attrs;
}

function allowedUrl(value) {
  if (typeof value !== "string" || !value || !value.startsWith("https://") || CTRL_URL_RE.test(value)) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  const host = parsed.hostname || "";
  const port = parsed.port;
  if (
    parsed.protocol !== "https:"
    || !host
    || parsed.username
    || parsed.password
    || (port !== "" && port !== "443")
  ) {
    return false;
  }
  const rawAfterScheme = value.slice("https://".length);
  const slashIdx = rawAfterScheme.search(URL_PATH_DELIM_RE);
  const rawAuthority = (slashIdx === -1 ? rawAfterScheme : rawAfterScheme.slice(0, slashIdx)).toLowerCase();
  const lowerHost = host.toLowerCase();
  const expectedNetloc = port ? `${lowerHost}:${port}` : lowerHost;
  return rawAuthority === expectedNetloc || rawAuthority === `${lowerHost}:443`;
}

function htmlToPlainText(source) {
  const parts = [];
  const skipped = [];
  HTML_TOKEN_RE.lastIndex = 0;
  let match;

  while ((match = HTML_TOKEN_RE.exec(source)) !== null) {
    const full = match[0];
    if (full.startsWith("<!--")) {
      continue;
    }
    const rawTag = match[1];
    const textNode = match[3];
    if (textNode !== undefined) {
      if (!skipped.length) {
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
    if (!isEnd && tag === "body" && skipped.length && skipped[skipped.length - 1] === "head") {
      skipped.pop();
    }
    if (TEXT_SKIP_TAGS.has(tag)) {
      if (isEnd) {
        const idx = skipped.lastIndexOf(tag);
        if (idx !== -1) skipped.splice(idx);
      } else if (!isSelfClosing) {
        skipped.push(tag);
      }
      continue;
    }
    if (skipped.length) {
      continue;
    }
    if (isEnd) {
      if (TEXT_BLOCK_TAGS.has(tag)) {
        parts.push("\n");
      }
      continue;
    }
    if (TEXT_BREAK_TAGS.has(tag)) {
      parts.push("\n");
    } else if (TEXT_BLOCK_TAGS.has(tag)) {
      parts.push("\n");
      if (tag === "li") {
        parts.push("• ");
      }
    }
  }
  return parts.join("");
}

export function emailPlainText(record) {
  const text = record?.text;
  let body;
  if (typeof text === "string" && text.trim()) {
    body = text.trim();
  } else {
    const source = record?.html;
    if (typeof source !== "string" || !source) {
      return { text: "", truncated: false };
    }
    body = htmlToPlainText(source);
  }
  body = body
    .replace(NEWLINE_NORM_RE, "\n")
    .replace(WS_INLINE_RE, " ")
    .replace(WS_NEWLINE_RE, "\n")
    .replace(MULTI_NL_RE, "\n\n")
    .trim()
    .replace(INVISIBLE_RE, "");
  return {
    text: body.slice(0, EMAIL_BODY_LIMIT),
    truncated: body.length > EMAIL_BODY_LIMIT,
  };
}

export function emailHtml(record) {
  const source = record?.html;
  return typeof source === "string" && source.trim() && source.length <= EMAIL_HTML_LIMIT ? source : "";
}

function sanitizePreviewHtml(source) {
  const parts = [];
  const skipped = [];
  HTML_TOKEN_RE.lastIndex = 0;
  let match;

  while ((match = HTML_TOKEN_RE.exec(source)) !== null) {
    const full = match[0];
    if (full.startsWith("<!--")) {
      continue;
    }
    const rawTag = match[1];
    const rawAttrs = match[2] || "";
    const textNode = match[3];
    if (textNode !== undefined) {
      if (!skipped.length) {
        parts.push(escapeHtml(decodeHtmlEntities(textNode)));
      }
      continue;
    }
    if (!rawTag) {
      continue;
    }
    const tag = rawTag.toLowerCase();
    const isEnd = full.startsWith("</");
    const isSelfClosing = full.endsWith("/>");

    if (!isEnd && tag === "body" && skipped.length && skipped[skipped.length - 1] === "head") {
      skipped.pop();
    }

    if (isEnd) {
      if (skipped.length) {
        const idx = skipped.lastIndexOf(tag);
        if (idx !== -1) {
          skipped.splice(idx);
        }
      } else if (ALLOWED_TAGS.has(tag) && !VOID_TAGS.has(tag)) {
        parts.push(`</${tag}>`);
      }
      continue;
    }

    if (SKIP_TAGS.has(tag)) {
      if (!isSelfClosing) {
        skipped.push(tag);
      }
      continue;
    }

    if (skipped.length || !ALLOWED_TAGS.has(tag)) {
      continue;
    }

    if (!rawAttrs) {
      if (tag !== "img") {
        parts.push(`<${tag}>`);
      }
      continue;
    }

    const attrs = parseAttributes(rawAttrs);
    let attrHtml = "";

    if (tag === "img") {
      if (!allowedUrl(attrs.src)) {
        continue;
      }
      attrHtml += ` src="${escapeHtml(attrs.src)}" alt="${escapeHtml(attrs.alt || "")}" referrerpolicy="no-referrer"`;
    }
    if (tag === "a" && allowedUrl(attrs.href)) {
      attrHtml += ` href="${escapeHtml(attrs.href)}" target="_blank" rel="noopener noreferrer"`;
    }
    for (const name of SAFE_ATTR_NAMES) {
      const val = attrs[name];
      if (val && SAFE_ATTR_RE.test(val)) {
        attrHtml += ` ${name}="${escapeHtml(val)}"`;
      }
    }
    if (attrs.style && SAFE_STYLE_RE.test(attrs.style) && !CSS_URL_RE.test(attrs.style)) {
      attrHtml += ` style="${escapeHtml(attrs.style)}"`;
    }

    parts.push(`<${tag}${attrHtml}>`);
  }

  return parts.join("");
}

export function renderEmailPreview(source = "", { text = "", truncated = false } = {}) {
  let body;
  if (source) {
    body = sanitizePreviewHtml(source);
  } else {
    body = `<pre>${escapeHtml(text || "Không có nội dung văn bản trong thư.")}</pre>`;
    if (truncated) {
      body += "<p>Nội dung dài, phần còn lại đã được rút gọn.</p>";
    }
  }
  const lang = source ? "en" : "vi";
  const colorScheme = source ? "" : '<meta name="color-scheme" content="dark">';
  return (
    `<!doctype html><html lang="${lang}"><head><meta charset="utf-8">`
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + colorScheme
    + PREVIEW_STYLE
    + `${source ? "<body>" : '<body class="plain">'}${body}</body></html>`
  );
}
