import { credentialsFor } from "./config.js";
import { mailboxError } from "./errors.js";
import { LOOKUP_TIMEOUT_MS, OTP_MAX_AGE_SECONDS, publicOtpResult } from "./http.js";
import { MAX_MESSAGE_BYTES, fetchMessageInfo, fetchMessages } from "./imap-client.js";
import { readerPool } from "./imap-pool.js";
import {
  AUTH_SUBJECT,
  decodeStr,
  extractSubjectOtp,
  isProviderMessage,
  matchProviderRecipient,
  receivedAt,
  resolveOtpProvider,
  serializeHeaderOtp,
  serializeMessage,
} from "./parsing.js";

const CANDIDATE_LIMIT = 150;
const HEADER_BATCH_SIZE = 12;
const BODY_BATCH_SIZE = 3;
const CACHE_LIMIT = 128;

const SKIP_RECORD = Object.freeze({ otp: null, _skip: true });
const TARGET_PATTERN = /^[a-z0-9][a-z0-9._-]*@(icloud\.com|me\.com|mac\.com)$/;

function readerTarget(value) {
  const target = String(value || "").trim().toLowerCase();
  if (target.length > 254 || !TARGET_PATTERN.test(target)) {
    throw new Error("Dán địa chỉ iCloud hợp lệ, không có +tag.");
  }
  return target;
}

function getMessageCache(client, uidValidity) {
  if (!uidValidity || client._readerValidity !== uidValidity) {
    client._readerCache = new Map();
    client._readerValidity = uidValidity || null;
  }
  return uidValidity ? client._readerCache : new Map();
}

function cachePut(cache, key, value) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
}

function isUsableCacheEntry(entry, minReceivedAt) {
  if (!entry) {
    return false;
  }
  if ("_staleTs" in entry) {
    return minReceivedAt !== null && entry._staleTs < minReceivedAt;
  }
  return true;
}

function candidateBatch(ctx, candidates, offset) {
  const batch = candidates.slice(offset, offset + HEADER_BATCH_SIZE);
  for (let i = 0; i < batch.length; i += 1) {
    const previous = ctx.cache.get(ctx.key(batch[i]));
    if (previous && previous.otp) {
      const prevTs = previous.receivedAt;
      if (ctx.minReceivedAt === null || (prevTs != null && prevTs >= ctx.minReceivedAt)) {
        return batch.slice(0, i + 1);
      }
    }
  }
  return batch;
}

async function scopeMetadata(ctx, batch) {
  const unknown = [];
  for (const uid of batch) {
    if (!isUsableCacheEntry(ctx.cache.get(ctx.key(uid)), ctx.minReceivedAt)) {
      unknown.push(uid);
    }
  }
  if (!unknown.length) {
    return { matched: new Map(), headerRecords: new Map(), staleSeen: false };
  }

  const metadata = await fetchMessageInfo(ctx.client, unknown.join(","), {
    byUid: true,
    deadlineMs: ctx.deadlineMs,
    includeHeaders: true,
  });
  const matched = new Map();
  const headerRecords = new Map();
  let staleSeen = false;

  for (const uid of unknown) {
    const info = metadata.get(uid);
    const recipients = (
      info && info.headers && info.size > 0 && info.size <= MAX_MESSAGE_BYTES
        ? matchProviderRecipient(info.headers, ctx.target, ctx.provider)
        : null
    );
    if (!recipients) {
      if (ctx.canCache) {
        cachePut(ctx.cache, ctx.key(uid), SKIP_RECORD);
      }
      continue;
    }
    const stamp = receivedAt(info.headers, info.metadata);
    const headerOtp = extractSubjectOtp(info.headers, ctx.provider);
    if (headerOtp) {
      const record = serializeHeaderOtp(uid, info.headers, headerOtp, stamp, { recipients });
      if (ctx.canCache) {
        cachePut(ctx.cache, ctx.key(uid), record);
      }
      if (ctx.minReceivedAt !== null && stamp !== null && stamp < ctx.minReceivedAt) {
        staleSeen = true;
        continue;
      }
      headerRecords.set(uid, record);
      continue;
    }
    if (ctx.minReceivedAt !== null && stamp !== null && stamp < ctx.minReceivedAt) {
      staleSeen = true;
      if (ctx.canCache) {
        cachePut(ctx.cache, ctx.key(uid), { otp: null, _staleTs: stamp });
      }
      continue;
    }
    matched.set(uid, info);
  }
  return { matched, headerRecords, staleSeen };
}

async function chunkRecords(ctx, chunk, metadata, headerRecords) {
  const records = new Map();
  const selected = new Map();
  for (const uid of chunk) {
    const key = ctx.key(uid);
    if (headerRecords.has(uid)) {
      records.set(uid, headerRecords.get(uid));
    } else if (ctx.cache.has(key)) {
      const cached = ctx.cache.get(key);
      ctx.cache.delete(key);
      ctx.cache.set(key, cached);
      if (!cached._skip) {
        records.set(uid, cached);
      }
    }
    if (metadata.has(uid)) {
      selected.set(uid, metadata.get(uid));
    }
  }

  if (selected.size) {
    const { messages } = await fetchMessages(ctx.client, Array.from(selected.keys()).join(","), {
      byUid: true,
      deadlineMs: ctx.deadlineMs,
      messageFilter: (msg) => isProviderMessage(msg, ctx.provider),
      metadata: selected,
      batchBodies: true,
    });
    const matchedUids = new Set();
    for (const item of messages) {
      const recipients = matchProviderRecipient(item.msg, ctx.target, ctx.provider);
      if (recipients) {
        matchedUids.add(item.uid);
        const record = serializeMessage(item.uid, item.msg, item.receivedAt, {
          recipients,
          allowExtendedDigits: ctx.provider.allowExtendedDigits,
        });
        records.set(item.uid, record);
        if (ctx.canCache) {
          cachePut(ctx.cache, ctx.key(item.uid), record);
        }
      }
    }
    if (ctx.canCache) {
      for (const uid of selected.keys()) {
        if (!matchedUids.has(uid)) {
          cachePut(ctx.cache, ctx.key(uid), SKIP_RECORD);
        }
      }
    }
  }

  const ordered = [];
  for (const uid of chunk) {
    const rec = records.get(uid);
    if (rec) {
      ordered.push(rec);
    }
  }
  return ordered;
}

function isAuthHeader(ctx, uid, metadata, headerRecords) {
  if (headerRecords.has(uid)) {
    return true;
  }
  const cached = ctx.cache.get(ctx.key(uid));
  if (cached) {
    return Boolean(cached.otp) || AUTH_SUBJECT.test(cached.subject || "");
  }
  const info = metadata.get(uid);
  if (info?.headers) {
    return AUTH_SUBJECT.test(decodeStr(info.headers.get("Subject", "")));
  }
  return false;
}

async function searchCandidateUids(ctx) {
  const fromTerms = ctx.provider.imapSearchFroms;
  if (fromTerms.length === 1) {
    return ctx.client.uidSearch(`FROM "${fromTerms[0]}" TEXT "${ctx.target}"`, ctx.deadlineMs);
  }
  const combined = new Set();
  for (const term of fromTerms) {
    const found = await ctx.client.uidSearch(`FROM "${term}" TEXT "${ctx.target}"`, ctx.deadlineMs);
    for (const uid of found) {
      combined.add(uid);
    }
  }
  return Array.from(combined).sort((a, b) => b - a);
}

async function readLatestOtpRecord(client, target, deadlineMs, minReceivedAt, providerConfig) {
  const { uidValidity } = await client.examineInbox(deadlineMs);
  const cache = getMessageCache(client, uidValidity);
  const ctx = {
    client,
    target,
    cache,
    deadlineMs,
    minReceivedAt,
    provider: providerConfig,
    canCache: Boolean(client._readerValidity),
    key: (uid) => `${providerConfig.id}\0${uid}\0${target}`,
  };
  const candidates = await searchCandidateUids(ctx);
  let checked = 0;
  let staleSeen = false;

  const maxCandidates = Math.min(candidates.length, CANDIDATE_LIMIT);
  for (let offset = 0; offset < maxCandidates; offset += HEADER_BATCH_SIZE) {
    const batch = candidateBatch(ctx, candidates, offset);
    const { matched, headerRecords, staleSeen: batchStale } = await scopeMetadata(ctx, batch);
    if (batchStale) {
      staleSeen = true;
    }

    const authUids = [];
    const otherUids = [];
    for (const uid of batch) {
      if (isAuthHeader(ctx, uid, matched, headerRecords)) {
        authUids.push(uid);
      } else {
        otherUids.push(uid);
      }
    }
    const orderedBatch = otherUids.length ? authUids.concat(otherUids) : authUids;

    const selected = [];
    for (const uid of orderedBatch) {
      if (headerRecords.has(uid)) {
        selected.push(uid);
        break;
      }
      const cached = cache.get(ctx.key(uid));
      if (isUsableCacheEntry(cached, minReceivedAt)) {
        if ("_staleTs" in cached) {
          staleSeen = true;
          continue;
        }
        if (!cached._skip) {
          const cachedTs = cached.receivedAt;
          if (minReceivedAt !== null && cachedTs !== null && cachedTs < minReceivedAt) {
            staleSeen = true;
            continue;
          }
          selected.push(uid);
          if (cached.otp) {
            break;
          }
        }
      } else if (matched.has(uid)) {
        selected.push(uid);
      }
    }

    checked += batch.length;

    for (let idx = 0; idx < selected.length; idx += BODY_BATCH_SIZE) {
      const chunk = selected.slice(idx, idx + BODY_BATCH_SIZE);
      const fetched = await chunkRecords(ctx, chunk, matched, headerRecords);
      for (const record of fetched) {
        if (!record.otp) {
          continue;
        }
        const recTs = record.receivedAt;
        if (minReceivedAt !== null && recTs !== null && recTs < minReceivedAt) {
          staleSeen = true;
          continue;
        }
        return { target, record, searchLimited: false, staleSeen };
      }
    }
  }

  return {
    target,
    record: null,
    searchLimited: checked < candidates.length,
    staleSeen,
  };
}

export async function latestOtp(
  rawTarget,
  { maxAgeSeconds = OTP_MAX_AGE_SECONDS, pool = readerPool, tlsOptions = {}, provider = "higgsfield" } = {},
) {
  const providerConfig = resolveOtpProvider(provider);
  const target = readerTarget(rawTarget);
  const deadlineMs = performance.now() + LOOKUP_TIMEOUT_MS;
  const minReceivedAt = maxAgeSeconds != null && maxAgeSeconds > 0
    ? (Date.now() / 1000) - maxAgeSeconds
    : null;

  let result;
  try {
    const credentials = credentialsFor();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        result = await pool.withSession(
          credentials,
          deadlineMs,
          (client) => readLatestOtpRecord(client, target, deadlineMs, minReceivedAt, providerConfig),
          tlsOptions,
        );
        break;
      } catch (error) {
        const isTransientDisconnect = (
          error?.code === "IMAP_ABORT"
          || error?.code === "ECONNRESET"
          || error?.code === "EPIPE"
        );
        if (attempt > 0 || !isTransientDisconnect || performance.now() >= deadlineMs) {
          throw error;
        }
      }
    }
  } catch (error) {
    throw mailboxError(error);
  }

  if (!result.record) {
    return {
      found: false,
      target: result.target,
      searchLimited: result.searchLimited,
      message: result.staleSeen
        ? "Chưa có mã mới trong 15 phút qua."
        : "Chưa có mã mới.",
    };
  }
  return publicOtpResult(result.target, result.record);
}
