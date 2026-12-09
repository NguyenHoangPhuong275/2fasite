import tls from "node:tls";
import { SCOPE_HEADERS, parseMimeMessage, receivedAt } from "./parsing.js";

const SOCKET_TIMEOUT_MS = 10_000;
const LOGOUT_TIMEOUT_MS = 1_000;
export const MAX_MESSAGE_BYTES = 1024 * 1024;
const MAX_FETCH_BYTES = 4 * MAX_MESSAGE_BYTES;
const MAX_LINE_BYTES = 100_000;

const FETCH_SPEC = "(UID INTERNALDATE RFC822.SIZE)";
const FETCH_SPEC_WITH_HEADERS = `(UID INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (${SCOPE_HEADERS.join(" ")})])`;
const UID_RE = /\bUID (\d+)\b/i;
const SIZE_RE = /\bRFC822\.SIZE (\d+)\b/i;
const LITERAL_END_RE = /\{(\d+)\}\r?\n$/;
const UIDVALIDITY_RE = /\[UIDVALIDITY (\d+)\]/i;
const EXISTS_RE = /^\*\s+(\d+)\s+EXISTS\b/i;
const CRLF_RE = /[\r\n]/;
const SEARCH_LINE_RE = /^\*\s+SEARCH(?:\s+(.*))?$/i;
const WS_SPLIT_RE = /\s+/;
const DIGITS_RE = /^\d+$/;
const GREETING_RE = /^\*\s+(OK|PREAUTH)\b/i;
const FETCH_LINE_RE = /^\*\s+\d+\s+FETCH\b/i;

function makeImapError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function imapQuote(value) {
  const str = String(value ?? "");
  if (CRLF_RE.test(str)) {
    throw makeImapError("Invalid IMAP argument.", "IMAP_ERROR");
  }
  const escaped = str.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

export class GuardedImapClient {
  constructor(socket) {
    this.socket = socket;
    this._chunks = [];
    this._bufferedBytes = 0;
    this.closed = false;
    this.error = null;
    this.waiters = [];
    this.tagCounter = 0;
    this._readerCache = new Map();
    this._readerValidity = null;

    socket.setNoDelay(true);
    socket.on("data", (chunk) => {
      if (!chunk.length) {
        return;
      }
      this._bufferedBytes += chunk.length;
      if (this._bufferedBytes > MAX_FETCH_BYTES) {
        this.error = makeImapError("IMAP response exceeds the safety limit", "IMAP_ERROR");
        this.destroy();
        return;
      }
      this._chunks.push(chunk);
      this._notify();
    });
    socket.on("error", (err) => {
      this.error = err;
      this.closed = true;
      this._notify();
    });
    socket.on("close", () => {
      this.closed = true;
      this._notify();
    });
    socket.on("end", () => {
      this.closed = true;
      this._notify();
    });
  }

  _notify() {
    while (this.waiters.length) {
      const wake = this.waiters.shift();
      wake();
    }
  }

  _remainingMs(deadlineMs) {
    const rem = deadlineMs == null ? SOCKET_TIMEOUT_MS : deadlineMs - performance.now();
    if (rem <= 0) {
      throw makeImapError("Đã hết thời gian chờ hộp thư.", "IMAP_TIMEOUT");
    }
    return Math.min(SOCKET_TIMEOUT_MS, rem);
  }

  async _waitData(deadlineMs) {
    if (this.error) {
      throw this.error;
    }
    if (this.closed) {
      throw makeImapError("Kết nối IMAP đã đóng.", "IMAP_ABORT");
    }
    const waitMs = this._remainingMs(deadlineMs);
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this.waiters.indexOf(onWake);
        if (idx !== -1) this.waiters.splice(idx, 1);
        this.destroy();
        reject(makeImapError("Đã hết thời gian chờ hộp thư.", "IMAP_TIMEOUT"));
      }, waitMs);

      const onWake = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      this.waiters.push(onWake);
    });
  }

  async readLine(deadlineMs) {
    let scanChunkIdx = 0;
    let scannedBytes = 0;
    while (true) {
      while (scanChunkIdx < this._chunks.length) {
        const chunk = this._chunks[scanChunkIdx];
        const nlIdx = chunk.indexOf(0x0a);
        if (nlIdx !== -1) {
          const lineLen = scannedBytes + nlIdx + 1;
          if (lineLen > MAX_LINE_BYTES) {
            this.destroy();
            throw makeImapError("IMAP response line exceeds the safety limit", "IMAP_ERROR");
          }
          let line;
          if (scanChunkIdx === 0) {
            line = chunk.subarray(0, nlIdx + 1);
            if (nlIdx + 1 === chunk.length) {
              this._chunks.shift();
            } else {
              this._chunks[0] = chunk.subarray(nlIdx + 1);
            }
          } else {
            const parts = this._chunks.splice(0, scanChunkIdx);
            parts.push(chunk.subarray(0, nlIdx + 1));
            if (nlIdx + 1 === chunk.length) {
              this._chunks.shift();
            } else {
              this._chunks[0] = chunk.subarray(nlIdx + 1);
            }
            line = Buffer.concat(parts, lineLen);
          }
          this._bufferedBytes -= lineLen;
          return line;
        }
        scannedBytes += chunk.length;
        scanChunkIdx += 1;
      }
      if (this._bufferedBytes > MAX_LINE_BYTES) {
        this.destroy();
        throw makeImapError("IMAP response line exceeds the safety limit", "IMAP_ERROR");
      }
      await this._waitData(deadlineMs);
    }
  }

  async readExact(size, deadlineMs) {
    if (size > MAX_MESSAGE_BYTES + 1) {
      this.destroy();
      throw makeImapError("IMAP literal exceeds the safety limit", "IMAP_ERROR");
    }
    if (size === 0) {
      return Buffer.alloc(0);
    }
    while (this._bufferedBytes < size) {
      await this._waitData(deadlineMs);
    }
    const first = this._chunks[0];
    if (first.length >= size) {
      const data = first.subarray(0, size);
      if (first.length === size) {
        this._chunks.shift();
      } else {
        this._chunks[0] = first.subarray(size);
      }
      this._bufferedBytes -= size;
      return data;
    }
    const parts = [];
    let remaining = size;
    while (remaining > 0) {
      const chunk = this._chunks[0];
      if (chunk.length <= remaining) {
        parts.push(this._chunks.shift());
        remaining -= chunk.length;
      } else {
        parts.push(chunk.subarray(0, remaining));
        this._chunks[0] = chunk.subarray(remaining);
        remaining = 0;
      }
    }
    this._bufferedBytes -= size;
    return Buffer.concat(parts, size);
  }

  async writeCommand(line, deadlineMs) {
    this._remainingMs(deadlineMs);
    if (this.closed || this.error) {
      throw makeImapError("Kết nối IMAP đã đóng.", "IMAP_ABORT");
    }
    await new Promise((resolve, reject) => {
      this.socket.write(line, "utf8", (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async command(cmd, deadlineMs) {
    this.tagCounter += 1;
    const tag = `A${String(this.tagCounter).padStart(4, "0")}`;
    await this.writeCommand(`${tag} ${cmd}\r\n`, deadlineMs);

    const untagged = [];
    while (true) {
      const rawLine = await this.readLine(deadlineMs);
      let lineText = rawLine.toString("latin1");

      if (lineText.startsWith(`${tag} `)) {
        const rest = lineText.slice(tag.length + 1).trim();
        const spaceIdx = rest.indexOf(" ");
        const status = (spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)).toUpperCase();
        const message = spaceIdx === -1 ? "" : rest.slice(spaceIdx + 1);
        return { status, message, untagged };
      }

      const literals = [];
      let combinedMeta = lineText;
      let litMatch = LITERAL_END_RE.exec(lineText);
      while (litMatch) {
        const litLen = Number.parseInt(litMatch[1], 10);
        const litBytes = await this.readExact(litLen, deadlineMs);
        literals.push(litBytes);
        const contRaw = await this.readLine(deadlineMs);
        lineText = contRaw.toString("latin1");
        combinedMeta += lineText;
        litMatch = LITERAL_END_RE.exec(lineText);
      }

      untagged.push({ meta: combinedMeta, literals });
    }
  }

  async login(user, password, deadlineMs) {
    const res = await this.command(`LOGIN ${imapQuote(user)} ${imapQuote(password)}`, deadlineMs);
    if (res.status !== "OK") {
      throw makeImapError("Không thể đăng nhập hộp thư. Kiểm tra tài khoản và mật khẩu.", "IMAP_AUTH");
    }
  }

  async examineInbox(deadlineMs) {
    const res = await this.command("EXAMINE INBOX", deadlineMs);
    if (res.status !== "OK") {
      throw makeImapError("Không thể mở hộp thư đến.", "IMAP_ERROR");
    }
    let exists = 0;
    let uidValidity = null;
    for (const item of res.untagged) {
      const text = item.meta;
      const ex = EXISTS_RE.exec(text);
      if (ex) {
        exists = Number.parseInt(ex[1], 10);
      }
      const uv = UIDVALIDITY_RE.exec(text);
      if (uv) {
        uidValidity = uv[1];
      }
    }
    return { exists, uidValidity };
  }

  async uidSearch(criteria, deadlineMs) {
    const res = await this.command(`UID SEARCH ${criteria}`, deadlineMs);
    if (res.status !== "OK") {
      throw makeImapError("Không thể tìm thư từ máy chủ IMAP.", "IMAP_ERROR");
    }
    const uids = new Set();
    for (const item of res.untagged) {
      const searchMatch = SEARCH_LINE_RE.exec(item.meta.trim());
      if (!searchMatch || !searchMatch[1]) {
        continue;
      }
      for (const token of searchMatch[1].trim().split(WS_SPLIT_RE)) {
        if (DIGITS_RE.test(token)) {
          uids.add(Number.parseInt(token, 10));
        }
      }
    }
    return Array.from(uids).sort((a, b) => b - a);
  }

  async logout(deadlineMs) {
    try {
      const cleanupDeadline = Math.min(
        deadlineMs ?? Infinity,
        performance.now() + LOGOUT_TIMEOUT_MS,
      );
      if (!this.closed && !this.error) {
        await this.command("LOGOUT", cleanupDeadline);
      }
    } catch {
      // Ignore logout cleanup errors
    } finally {
      this.destroy();
    }
  }

  destroy() {
    this.closed = true;
    this._chunks = [];
    this._bufferedBytes = 0;
    this._readerCache.clear();
    try {
      this.socket.destroy();
    } catch {
      // Ignore socket close error
    }
    this._notify();
  }
}

export async function connectImap(creds, deadlineMs, tlsOptions = {}) {
  const remaining = deadlineMs == null ? SOCKET_TIMEOUT_MS : deadlineMs - performance.now();
  if (remaining <= 0) {
    throw makeImapError("Đã hết thời gian chờ hộp thư.", "IMAP_TIMEOUT");
  }
  const connectTimeout = Math.max(100, Math.min(SOCKET_TIMEOUT_MS, remaining));

  const socket = await new Promise((resolve, reject) => {
    let settled = false;
    const sock = tls.connect({
      host: creds.host,
      port: creds.port,
      servername: creds.host,
      ...tlsOptions,
    });
    const cleanup = () => {
      clearTimeout(timer);
      sock.off("secureConnect", onConnect);
      sock.off("error", onError);
      sock.off("close", onClose);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(sock);
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      reject(err);
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(makeImapError("Kết nối IMAP đã đóng.", "IMAP_ABORT"));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      reject(makeImapError("Đã hết thời gian chờ hộp thư.", "IMAP_TIMEOUT"));
    }, connectTimeout);

    sock.once("secureConnect", onConnect);
    sock.once("error", onError);
    sock.once("close", onClose);
  });

  const client = new GuardedImapClient(socket);
  try {
    const greeting = (await client.readLine(deadlineMs)).toString("latin1").trim();
    const greetingMatch = GREETING_RE.exec(greeting);
    if (!greetingMatch) {
      throw makeImapError("Máy chủ IMAP không phản hồi hợp lệ.", "IMAP_ABORT");
    }
    if (greetingMatch[1].toUpperCase() === "OK") {
      await client.login(creds.user, creds.password, deadlineMs);
    }
    return client;
  } catch (error) {
    client.destroy();
    throw error;
  }
}

export async function fetchMessageInfo(client, ids, { byUid = false, deadlineMs, includeHeaders = false } = {}) {
  const spec = includeHeaders ? FETCH_SPEC_WITH_HEADERS : FETCH_SPEC;
  const cmd = byUid ? `UID FETCH ${ids} ${spec}` : `FETCH ${ids} ${spec}`;
  const res = await client.command(cmd, deadlineMs);
  if (res.status !== "OK") {
    throw makeImapError("Không thể tải thư từ máy chủ IMAP.", "IMAP_ERROR");
  }

  const metadata = new Map();
  for (const item of res.untagged) {
    if (!FETCH_LINE_RE.test(item.meta)) {
      continue;
    }
    const uidMatch = UID_RE.exec(item.meta);
    const sizeMatch = SIZE_RE.exec(item.meta);
    if (!uidMatch || !sizeMatch) {
      continue;
    }
    const uid = Number.parseInt(uidMatch[1], 10);
    const size = Number.parseInt(sizeMatch[1], 10);
    const headers = item.literals.length ? parseMimeMessage(item.literals[0]) : null;
    metadata.set(uid, {
      uid,
      size,
      metadata: item.meta,
      headers,
    });
  }
  return metadata;
}

export async function fetchMessages(
  client,
  ids,
  { byUid = false, deadlineMs, messageFilter = null, metadata = null, batchBodies = false } = {},
) {
  const metaMap = metadata ?? await fetchMessageInfo(client, ids, {
    byUid,
    deadlineMs,
    includeHeaders: Boolean(messageFilter),
  });

  const eligible = [];
  const sortedUids = Array.from(metaMap.keys()).sort((a, b) => b - a);
  for (const uid of sortedUids) {
    const info = metaMap.get(uid);
    if (!(info.size > 0 && info.size <= MAX_MESSAGE_BYTES)) {
      continue;
    }
    if (messageFilter && (!info.headers || !messageFilter(info.headers))) {
      continue;
    }
    eligible.push(info);
  }

  const result = [];
  let budget = MAX_FETCH_BYTES;
  const pending = [...eligible];
  const maxChunkLen = batchBodies ? 3 : 1;

  while (pending.length) {
    const chunk = [];
    let bound = 0;
    while (pending.length && chunk.length < maxChunkLen) {
      const info = pending.shift();
      const requested = Math.max(bound, info.size + 1);
      if (requested * (chunk.length + 1) > budget) {
        if (chunk.length) {
          pending.unshift(info);
          break;
        }
        continue;
      }
      bound = requested;
      chunk.push(info);
    }
    if (!chunk.length) {
      continue;
    }

    budget -= bound * chunk.length;
    const expected = new Map(chunk.map((info) => [info.uid, info]));
    const uidList = Array.from(expected.keys()).join(",");
    const res = await client.command(`UID FETCH ${uidList} (UID BODY.PEEK[]<0.${bound}>)`, deadlineMs);
    if (res.status !== "OK") {
      throw makeImapError("Không thể tải thư từ máy chủ IMAP.", "IMAP_ERROR");
    }

    for (const item of res.untagged) {
      if (!FETCH_LINE_RE.test(item.meta) || !item.literals.length) {
        continue;
      }
      const uidMatch = UID_RE.exec(item.meta);
      if (!uidMatch) continue;
      const uid = Number.parseInt(uidMatch[1], 10);
      const info = expected.get(uid);
      const rawBytes = item.literals[0];
      if (!info || rawBytes.length !== info.size) {
        continue;
      }
      const msg = parseMimeMessage(rawBytes);
      if (messageFilter && !messageFilter(msg)) {
        continue;
      }
      result.push({
        uid: info.uid,
        msg,
        receivedAt: receivedAt(msg, info.metadata),
      });
      expected.delete(info.uid);
    }
  }

  result.sort((a, b) => b.uid - a.uid);
  return {
    messages: result,
    latestUid: sortedUids[0] ?? 0,
  };
}
