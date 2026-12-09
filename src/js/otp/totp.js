const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_LOOKUP = new Map(
  BASE32_ALPHABET.split("").map((char, index) => [char, index]),
);
const SHA1_BLOCK_SIZE = 64;
const MAX_SAFE_OTP_DIGITS = 10;
const NORMALIZE_SECRET_RE = /[\s-]+/g;
const VALID_BASE32_RE = /^[A-Z2-7]+=*$/;
const TRAILING_PADDING_RE = /=+$/;
const AMBIGUOUS_DIGIT_RE = /[01]/;
const LABELED_SECRET_RE = /(?:^|[?&\s|;,])secret\s*[:=]\s*([A-Za-z0-9=\s-]+)/gi;
const SECRET_PREFIX_RE = /^.*?secret\s*[:=]\s*/i;
const FIELD_SPLIT_RE = /[|;,\r\n]+/;
const TOKEN_SPLIT_RE = /[^A-Za-z0-9=-]+/;
const OTPAUTH_PREFIX_RE = /^otpauth:\/\//i;
const OTPAUTH_PROTOCOL_RE = /^otpauth:$/i;
const OTPAUTH_TOTP_HOST_RE = /^totp$/i;

function getOtpAuth() {
  return globalThis.OTPAuth || null;
}

function normalizeSecret(value) {
  return value
    .replace(NORMALIZE_SECRET_RE, "")
    .toUpperCase();
}

function isValidBase32(value) {
  return VALID_BASE32_RE.test(value);
}

function leftRotate(value, shift) {
  return ((value << shift) | (value >>> (32 - shift))) >>> 0;
}

function decodeBase32(base32Secret) {
  const compact = normalizeSecret(base32Secret).replace(TRAILING_PADDING_RE, "");
  if (!compact || !isValidBase32(compact)) {
    throw new Error("Invalid Base32 secret.");
  }
  const lengthMod = compact.length % 8;
  if (lengthMod === 1 || lengthMod === 3 || lengthMod === 6) {
    throw new Error("Invalid Base32 secret.");
  }

  let bitsBuffer = 0;
  let bitsCount = 0;
  const out = [];

  for (const char of compact) {
    const value = BASE32_LOOKUP.get(char);
    if (value === undefined) {
      throw new Error("Invalid Base32 secret.");
    }

    bitsBuffer = (bitsBuffer << 5) | value;
    bitsCount += 5;

    while (bitsCount >= 8) {
      bitsCount -= 8;
      out.push((bitsBuffer >> bitsCount) & 0xff);
    }
  }

  if (!out.length) {
    throw new Error("Invalid Base32 secret.");
  }
  if (bitsCount > 0) {
    const remainderMask = (1 << bitsCount) - 1;
    if ((bitsBuffer & remainderMask) !== 0) {
      throw new Error("Invalid Base32 secret.");
    }
  }

  return Uint8Array.from(out);
}

function mapAmbiguousBase32(value, oneAs = "L") {
  return value
    .replace(/0/g, "O")
    .replace(/1/g, oneAs);
}

function collectRawSecretCandidates(raw) {
  const input = String(raw || "").trim();
  const candidates = [];
  const seen = new Set();

  const push = (value) => {
    const normalized = normalizeSecret(String(value || ""));
    if (!normalized || seen.has(normalized)) {
      return;
    }
    seen.add(normalized);
    candidates.push(normalized);
  };

  const labeledMatches = input.match(LABELED_SECRET_RE) || [];
  for (const match of labeledMatches) {
    const value = match.replace(SECRET_PREFIX_RE, "");
    const tokens = value
      .split(TOKEN_SPLIT_RE)
      .map((token) => token.trim())
      .filter(Boolean);

    for (const token of tokens) {
      push(token);
    }
  }

  for (const field of input.split(FIELD_SPLIT_RE)) {
    push(field);
  }

  const splitTokens = input
    .split(TOKEN_SPLIT_RE)
    .map((token) => token.trim())
    .filter(Boolean);

  for (const token of splitTokens) {
    push(token);
  }

  push(input);

  return candidates;
}

function bytesEqual(left, right) {
  if (left.length !== right.length) {
    return false;
  }

  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) {
      return false;
    }
  }

  return true;
}

function ensureNotAmbiguousCandidate(candidate) {
  if (!AMBIGUOUS_DIGIT_RE.test(candidate)) {
    return;
  }

  const mappedCandidates = [
    mapAmbiguousBase32(candidate, "L"),
    mapAmbiguousBase32(candidate, "I"),
  ];
  const decoded = [];
  const seen = new Set();

  for (const mapped of mappedCandidates) {
    if (!mapped || seen.has(mapped) || !isValidBase32(mapped)) {
      continue;
    }
    seen.add(mapped);

    try {
      decoded.push(decodeBase32(mapped));
    } catch {
    }
  }

  if (decoded.length >= 2) {
    const first = decoded[0];
    for (let i = 1; i < decoded.length; i += 1) {
      if (!bytesEqual(first, decoded[i])) {
        throw new Error("Ambiguous secret: replace 0->O and 1->I or 1->L before generating OTP.");
      }
    }
  }
}

function sha1(messageBytes) {
  const message = messageBytes instanceof Uint8Array ? messageBytes : Uint8Array.from(messageBytes);
  const messageLength = message.length;
  const bitLength = BigInt(messageLength) * 8n;
  const paddedLength = Math.ceil((messageLength + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(message, 0);
  padded[messageLength] = 0x80;

  for (let i = 0; i < 8; i += 1) {
    padded[paddedLength - 1 - i] = Number((bitLength >> BigInt(i * 8)) & 0xffn);
  }

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;

  const words = new Uint32Array(80);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const index = offset + i * 4;
      words[i] = (
        (padded[index] << 24)
        | (padded[index + 1] << 16)
        | (padded[index + 2] << 8)
        | padded[index + 3]
      ) >>> 0;
    }

    for (let i = 16; i < 80; i += 1) {
      words[i] = leftRotate(
        words[i - 3] ^ words[i - 8] ^ words[i - 14] ^ words[i - 16],
        1,
      );
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;

    for (let i = 0; i < 80; i += 1) {
      let f = 0;
      let k = 0;

      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }

      const temp = (leftRotate(a, 5) + f + e + k + words[i]) >>> 0;
      e = d;
      d = c;
      c = leftRotate(b, 30);
      b = a;
      a = temp;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  const digest = new Uint8Array(20);
  const view = new DataView(digest.buffer);
  view.setUint32(0, h0, false);
  view.setUint32(4, h1, false);
  view.setUint32(8, h2, false);
  view.setUint32(12, h3, false);
  view.setUint32(16, h4, false);

  return digest;
}

function createHmacSha1Pads(keyBytes) {
  const key = keyBytes.length > SHA1_BLOCK_SIZE ? sha1(keyBytes) : keyBytes;
  const innerPad = new Uint8Array(SHA1_BLOCK_SIZE);
  const outerPad = new Uint8Array(SHA1_BLOCK_SIZE);

  for (let i = 0; i < SHA1_BLOCK_SIZE; i += 1) {
    const byte = i < key.length ? key[i] : 0;
    innerPad[i] = byte ^ 0x36;
    outerPad[i] = byte ^ 0x5c;
  }

  return { innerPad, outerPad };
}

function hmacSha1WithPads({ innerPad, outerPad }, messageBytes) {
  const innerInput = new Uint8Array(SHA1_BLOCK_SIZE + messageBytes.length);
  innerInput.set(innerPad, 0);
  innerInput.set(messageBytes, SHA1_BLOCK_SIZE);

  const innerHash = sha1(innerInput);
  const outerInput = new Uint8Array(SHA1_BLOCK_SIZE + innerHash.length);
  outerInput.set(outerPad, 0);
  outerInput.set(innerHash, SHA1_BLOCK_SIZE);

  return sha1(outerInput);
}

function counterToBytes(counter) {
  const output = new Uint8Array(8);
  let value = BigInt(counter);

  for (let i = 7; i >= 0; i -= 1) {
    output[i] = Number(value & 0xffn);
    value >>= 8n;
  }

  return output;
}

function generateHotp(hmacPads, counter, digits) {
  const hash = hmacSha1WithPads(hmacPads, counterToBytes(counter));
  const offset = hash[hash.length - 1] & 0x0f;
  const binary = (
    ((hash[offset] & 0x7f) << 24)
    | ((hash[offset + 1] & 0xff) << 16)
    | ((hash[offset + 2] & 0xff) << 8)
    | (hash[offset + 3] & 0xff)
  ) >>> 0;
  const code = binary % (10 ** digits);
  return String(code).padStart(digits, "0");
}

class FallbackTotp {
  constructor({ secretBytes, digits = 6, period = 30, algorithm = "SHA1" }) {
    if (algorithm !== "SHA1") {
      throw new Error("Unsupported algorithm without OTPAuth library.");
    }
    if (!Number.isInteger(digits) || digits <= 0 || digits > MAX_SAFE_OTP_DIGITS) {
      throw new Error("Invalid TOTP digits.");
    }
    if (!Number.isInteger(period) || period <= 0) {
      throw new Error("Invalid TOTP period.");
    }

    this.hmacPads = createHmacSha1Pads(secretBytes);
    this.digits = digits;
    this.period = period;
  }

  generate({ timestamp = Date.now() } = {}) {
    const now = Number(timestamp);
    if (!Number.isFinite(now) || now < 0) {
      throw new Error("Invalid TOTP timestamp.");
    }
    const counter = Math.floor(now / (this.period * 1000));
    return generateHotp(this.hmacPads, counter, this.digits);
  }
}

function parseOtpauthUriWithFallback(raw) {
  let parsedUrl;

  try {
    parsedUrl = new URL(raw);
  } catch {
    throw new Error("Invalid otpauth URI.");
  }

  if (!OTPAUTH_PROTOCOL_RE.test(parsedUrl.protocol) || !OTPAUTH_TOTP_HOST_RE.test(parsedUrl.hostname)) {
    throw new Error("URI is not a TOTP.");
  }

  const secret = parsedUrl.searchParams.get("secret") || "";
  if (!secret) {
    throw new Error("Missing secret in otpauth URI.");
  }

  const algorithm = (parsedUrl.searchParams.get("algorithm") || "SHA1").toUpperCase();
  const digits = Number.parseInt(parsedUrl.searchParams.get("digits") || "6", 10);
  const period = Number.parseInt(parsedUrl.searchParams.get("period") || "30", 10);
  const secretBytes = decodeBase32(secret);

  return new FallbackTotp({
    secretBytes,
    digits,
    period,
    algorithm,
  });
}

export function parseInputToTotp(raw) {
  if (!raw) {
    return null;
  }

  const OTPAuth = getOtpAuth();

  if (OTPAUTH_PREFIX_RE.test(raw)) {
    if (OTPAuth) {
      const parsed = OTPAuth.URI.parse(raw);
      if (!(parsed instanceof OTPAuth.TOTP)) {
        throw new Error("URI is not a TOTP.");
      }
      return parsed;
    }

    return parseOtpauthUriWithFallback(raw);
  }

  const rawCandidates = collectRawSecretCandidates(raw);
  const seen = new Set();
  const normalizedCandidates = [];

  for (const baseCandidate of rawCandidates) {
    ensureNotAmbiguousCandidate(baseCandidate);
    const options = [
      baseCandidate,
      mapAmbiguousBase32(baseCandidate, "L"),
      mapAmbiguousBase32(baseCandidate, "I"),
    ];

    for (const option of options) {
      if (!option || seen.has(option)) {
        continue;
      }
      seen.add(option);
      normalizedCandidates.push(option);
    }
  }

  normalizedCandidates.sort((a, b) => b.length - a.length);

  for (const candidate of normalizedCandidates) {
    if (!isValidBase32(candidate)) {
      continue;
    }
    try {
      return new FallbackTotp({
        secretBytes: decodeBase32(candidate),
        digits: 6,
        period: 30,
        algorithm: "SHA1",
      });
    } catch {
    }
  }

  throw new Error("Invalid Base32 secret.");
}
