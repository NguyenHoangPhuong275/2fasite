function encodeSigPart(value) {
  if (value == null) return "-";
  const str = String(value);
  return `${str.length}:${str}`;
}

export function cacheSignature(a, b, c, d) {
  return `${encodeSigPart(a)}|${encodeSigPart(b)}|${encodeSigPart(c)}|${encodeSigPart(d)}`;
}

export class ParsedMessageCache {
  constructor({ capacity = 256, ttlMs = 60_000, nowFn = () => performance.now() } = {}) {
    this.capacity = capacity;
    this.ttlMs = ttlMs;
    this.nowFn = nowFn;
    this._messages = new Map();
  }

  clear() {
    this._messages.clear();
  }

  getByKey(scope, id, signature) {
    const key = `${scope}\0${id ?? ""}`;
    const entry = this._messages.get(key);
    if (!entry) {
      return null;
    }
    if (entry.expires > this.nowFn() && entry.signature === signature) {
      this._messages.delete(key);
      this._messages.set(key, entry);
      return { ...entry.parsed };
    }
    this._messages.delete(key);
    return null;
  }

  putByKey(scope, id, signature, parsed) {
    if (typeof parsed?.subject === "string" && parsed.subject.length > 2048) {
      return;
    }
    const key = `${scope}\0${id ?? ""}`;
    this._messages.delete(key);
    this._messages.set(key, {
      expires: this.nowFn() + this.ttlMs,
      signature,
      parsed: { ...parsed },
    });
    while (this._messages.size > this.capacity) {
      const oldest = this._messages.keys().next().value;
      this._messages.delete(oldest);
    }
  }
}

class WorkerMessageCache extends ParsedMessageCache {
  constructor(options = {}) {
    super(options);
    this._heads = new Map();
  }

  clear() {
    super.clear();
    this._heads.clear();
  }

  known(scope) {
    const entry = this._heads.get(scope);
    if (entry && entry.expires > this.nowFn()) {
      return entry.messageId;
    }
    this._heads.delete(scope);
    return "";
  }

  rememberHead(scope, messageId) {
    this._heads.delete(scope);
    this._heads.set(scope, { expires: this.nowFn() + this.ttlMs, messageId });
    while (this._heads.size > this.capacity) {
      const oldest = this._heads.keys().next().value;
      this._heads.delete(oldest);
    }
  }

  get(scope, summary, revision) {
    const sig = cacheSignature(summary?.receivedAt, summary?.from, summary?.subject, revision);
    return this.getByKey(scope, summary?.id, sig);
  }

  put(scope, summary, revision, parsed) {
    const sig = cacheSignature(summary?.receivedAt, summary?.from, summary?.subject, revision);
    this.putByKey(scope, summary?.id, sig, parsed);
  }
}

export const messageCache = new WorkerMessageCache();
