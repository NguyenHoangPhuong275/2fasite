import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const PROJECT_ROOT = path.resolve(__dirname, "..", "..");

const HOSTED_WORKER_DOMAINS = Object.freeze([
  "banker-thaovy3.tokyo",
  "cybersafe.tokyo",
  "hominhquan71.tokyo",
  "kenjaku.online",
  "thaovy-veo3hub.tokyo",
  "vdmov1.tokyo",
  "vywife71.tokyo",
  "aquachina.click",
  "choxin-10k.click",
  "orange-cat.click",
  "tieutam.click",
  "trada-venduong.click",
  "aula-trumveo3mn.io.vn",
  "beninultra-veoultra.io.vn",
  "conthotrangmauden62.io.vn",
  "teaplus-damvitrahoachat.io.vn",
  "thaovy-player963.io.vn",
  "tutukiki-ultraveo.io.vn",
  "11giodemroibaa.io.vn",
  "50ocs-viedong.io.vn",
  "adds-iisdpndns.io.vn",
  "cnchax-dongveo3.io.vn",
  "dailyveo3-dongxr.io.vn",
  "dododo-veoultra3.io.vn",
  "dongdish350.io.vn",
  "dongk3-shinhang.io.vn",
  "dongsp-veo3hub.io.vn",
  "hisunlongan-ghevaoday.io.vn",
  "kingv3-dongxs.io.vn",
  "kingveo3-dongv.io.vn",
  "kysuhem-dongcnc.io.vn",
  "muaxuan2026-thaovy.io.vn",
  "nammoibinhan-longan62.io.vn",
  "netphicgptcapcutbyvdong.io.vn",
  "ngthvycuteee.io.vn",
  "pkingv3-dongxs.io.vn",
  "pr0xy-dnsbynhpv3.io.vn",
  "quachanv3-dongg.io.vn",
  "quanveo3shop.io.vn",
  "sh350-2025vn.io.vn",
  "sh350i-maubac.io.vn",
  "sh350quamanh.io.vn",
  "singlai-vdongg.io.vn",
  "thaovy-dong5932.io.vn",
  "thaovy-dongg275.io.vn",
  "thaovy-veo384.io.vn",
  "trumveo3-dong737.io.vn",
  "tuitenlavyyy.io.vn",
  "tuithichconmeo71.io.vn",
  "tutubeoik3.io.vn",
  "ultra3-donghax.io.vn",
  "vequeantet2026ert.io.vn",
  "viepcs-dongv321.io.vn",
  "vyai-vieshop23.io.vn",
  "zandong-shopveo93.io.vn",
]);

const HOSTED_WORKER_DOMAIN_SET = new Set(HOSTED_WORKER_DOMAINS);
const LINE_SPLIT_RE = /\r?\n/;
const ESCAPE_MAP = Object.freeze({ n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" });
const ESCAPE_RE = /\\([nrt"\\])/g;

let envFileOverride = null;
let envCacheKey = "";
let envCacheValues = null;

export function setEnvFilePath(customPath) {
  envFileOverride = customPath;
  envCacheKey = "";
  envCacheValues = null;
}

function getEnvFilePath() {
  return envFileOverride ?? path.join(PROJECT_ROOT, ".env");
}

function parseDotenv(content) {
  const result = Object.create(null);
  const lines = String(content || "").split(LINE_SPLIT_RE);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const clean = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIndex = clean.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = clean.slice(0, eqIndex).trim();
    if (!key) {
      continue;
    }
    let value = clean.slice(eqIndex + 1).trim();
    if (
      value.length >= 2
      && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      const quoteChar = value[0];
      value = value.slice(1, -1);
      if (quoteChar === '"') {
        value = value.replace(ESCAPE_RE, (_, ch) => ESCAPE_MAP[ch]);
      }
    }
    result[key] = value;
  }

  return result;
}

export function getEnvValues() {
  const envPath = getEnvFilePath();
  let st = null;
  try {
    st = fs.statSync(envPath);
  } catch {
    envCacheKey = "";
    envCacheValues = null;
    return process.env;
  }

  if (!st.isFile()) {
    envCacheKey = "";
    envCacheValues = null;
    return process.env;
  }

  const key = `${envPath}:${st.mtimeMs}:${st.size}`;
  if (envCacheKey === key && envCacheValues) {
    return envCacheValues;
  }

  try {
    const raw = fs.readFileSync(envPath, "utf8");
    envCacheValues = Object.freeze(parseDotenv(raw));
    envCacheKey = key;
    return envCacheValues;
  } catch {
    return process.env;
  }
}

export function getEnvStr(key, defaultValue = "", values = getEnvValues()) {
  const procValue = process.env[key];
  if (typeof procValue === "string" && procValue.trim() !== "") {
    return procValue.trim();
  }
  const value = values[key];
  if (typeof value === "string" && value.trim() !== "") {
    return value.trim();
  }
  return typeof defaultValue === "string" ? defaultValue.trim() : "";
}

export function mergedWorkerDomains(raw = "") {
  if (!raw) {
    return HOSTED_WORKER_DOMAIN_SET;
  }
  const domains = new Set();
  for (const item of String(raw).split(",")) {
    const normalized = item.trim().toLowerCase();
    if (normalized) {
      domains.add(normalized);
    }
  }
  for (const domain of HOSTED_WORKER_DOMAINS) {
    domains.add(domain);
  }
  return domains;
}

export function credentialsFor({ host, port, user, password } = {}) {
  const env = getEnvValues();
  const rawPort = port ?? getEnvStr("DEFAULT_PORT", "", env);
  const parsedPort = rawPort ? Number.parseInt(String(rawPort), 10) : 0;
  const creds = {
    host: String(host || getEnvStr("DEFAULT_HOST", "", env)).trim(),
    port: Number.isInteger(parsedPort) ? parsedPort : 0,
    user: String(user || getEnvStr("DEFAULT_USER", "", env)).trim(),
    password: String(password || getEnvStr("DEFAULT_PASS", "", env)).trim(),
  };
  if (!creds.host || !creds.user || !creds.password || creds.port < 1 || creds.port > 65535) {
    throw new RangeError(
      "Chưa cấu hình hợp lệ DEFAULT_HOST, DEFAULT_PORT, DEFAULT_USER, DEFAULT_PASS trong .env",
    );
  }
  return creds;
}
