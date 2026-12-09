import { emailHtml, emailPlainText, renderEmailPreview } from "./email-preview.js";
import { extractInboxOtp, formatRfc2822Date } from "./parsing.js";

const WS_COLLAPSE_RE = /\s+/g;

export const SKIP_PARSED = Object.freeze({
  otp: null,
  subject: "",
  receivedAt: 0,
  date: "",
  _skip: true,
});

export function minStampFromMaxAge(maxAgeSeconds) {
  return maxAgeSeconds != null && maxAgeSeconds > 0
    ? Date.now() - maxAgeSeconds * 1000
    : null;
}

export async function fetchDetailWaves(items, { waveSize, getId, fetchOne }) {
  const detailMap = new Map();
  for (let i = 0; i < items.length; i += waveSize) {
    const slice = items.slice(i, i + waveSize);
    const fetched = await Promise.all(
      slice.map(async (item) => {
        const id = getId(item);
        return [id, await fetchOne(id, item)];
      }),
    );
    for (const [id, detail] of fetched) {
      detailMap.set(id, detail);
    }
  }
  return detailMap;
}

export function buildInboxItem({
  id,
  sender,
  subject,
  snippetRaw,
  stampMs,
  summaryOnly,
  fallbackOtp = null,
  content = null,
}) {
  const snippet = snippetRaw.replace(WS_COLLAPSE_RE, " ").trim().slice(0, 180);
  let otp = extractInboxOtp({ subject, text: snippetRaw, html: "" });
  if (otp === null && fallbackOtp !== null) {
    otp = fallbackOtp;
  }

  const item = {
    id,
    from: sender,
    subject,
    snippet,
    otp,
    receivedAt: stampMs / 1000,
    date: formatRfc2822Date(stampMs / 1000),
  };

  if (!summaryOnly && content) {
    const { text: body, truncated } = emailPlainText(content);
    if (otp === null) {
      item.otp = extractInboxOtp(content);
    }
    item.body = body;
    item.bodyTruncated = truncated;
    item.hasHtml = Boolean(emailHtml(content));
  }

  return item;
}

export function renderContentPreview(content, includeText = false) {
  const source = emailHtml(content);
  if (source) {
    return renderEmailPreview(source);
  }
  if (includeText) {
    const { text, truncated } = emailPlainText(content);
    return renderEmailPreview("", { text, truncated });
  }
  return null;
}
