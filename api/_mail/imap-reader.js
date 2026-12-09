import { credentialsFor } from "./config.js";
import { mailboxError } from "./errors.js";
import { LOOKUP_TIMEOUT_MS, OTP_MAX_AGE_SECONDS, publicOtpResult } from "./http.js";
import { MAX_MESSAGE_BYTES, fetchMessageInfo, fetchMessages } from "./imap-client.js";
import { readerPool } from "./imap-pool.js";
import {
  AUTH_SUBJECT,
  decodeStr,
  extractSubjectOtp,
  isHiggsfieldMessage,
  matchHiggsfieldRecipient,
  receivedAt,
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

function cacheKey(uid, target) {
  return `${uid}\0${target}`;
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

function candidateBatch(candidates, offset, target, cache, minReceivedAt) {
  const batch = candidates.slice(offset, offset + HEADER_BATCH_SIZE);
  for (let i = 0; i < batch.length; i += 1) {
    const previous = cache.get(cacheKey(batch[i], target));
    if (previous && previous.otp) {
      const prevTs = previous.receivedAt;
      if (minReceivedAt === null || (prevTs != null && prevTs >= minReceivedAt)) {
        return batch.slice(0, i + 1);
      }
    }
  }
  return batch;
}

async function scopeMetadata(client, batch, target, cache, deadlineMs, minReceivedAt) {
  const unknown = [];
  for (const uid of batch) {
    if (!isUsableCacheEntry(cache.get(cacheKey(uid, target)), minReceivedAt)) {
      unknown.push(uid);
    }
  }
  if (!unknown.length) {
    return { matched: new Map(), headerRecords: new Map(), staleSeen: false };
  }

  const metadata = await fetchMessageInfo(client, unknown.join(","), {
    byUid: true,
    deadlineMs,
    includeHeaders: true,
  });
  const matched = new Map();
  const headerRecords = new Map();
  let staleSeen = false;
  const canCache = Boolean(client._readerValidity);

  for (const uid of unknown) {
    const info = metadata.get(uid);
    const recipients = (
      info && info.headers && info.size > 0 && info.size <= MAX_MESSAGE_BYTES
        ? matchHiggsfieldRecipient(info.headers, target)
        : null
    );
    if (!recipients) {
      if (canCache) {
        cachePut(cache, cacheKey(uid, target), SKIP_RECORD);
      }
      continue;
    }
    const stamp = receivedAt(info.headers, info.metadata);
    const headerOtp = extractSubjectOtp(info.headers);
    if (headerOtp) {
      const record = serializeHeaderOtp(uid, info.headers, headerOtp, stamp, { recipients });
      if (canCache) {
        cachePut(cache, cacheKey(uid, target), record);
      }
      if (minReceivedAt !== null && stamp !== null && stamp < minReceivedAt) {
        staleSeen = true;
        continue;
      }
      headerRecords.set(uid, record);
      continue;
    }
    if (minReceivedAt !== null && stamp !== null && stamp < minReceivedAt) {
      staleSeen = true;
      if (canCache) {
        cachePut(cache, cacheKey(uid, target), { otp: null, _staleTs: stamp });
      }
      continue;
    }
    matched.set(uid, info);
  }
  return { matched, headerRecords, staleSeen };
}

async function chunkRecords(client, chunk, target, metadata, headerRecords, cache, deadlineMs) {
  const records = new Map();
  const selected = new Map();
  for (const uid of chunk) {
    const key = cacheKey(uid, target);
    if (headerRecords.has(uid)) {
      records.set(uid, headerRecords.get(uid));
    } else if (cache.has(key)) {
      const cached = cache.get(key);
      cache.delete(key);
      cache.set(key, cached);
      if (!cached._skip) {
        records.set(uid, cached);
      }
    }
    if (metadata.has(uid)) {
      selected.set(uid, metadata.get(uid));
    }
  }

  if (selected.size) {
    const { messages } = await fetchMessages(client, Array.from(selected.keys()).join(","), {
      byUid: true,
      deadlineMs,
      messageFilter: isHiggsfieldMessage,
      metadata: selected,
      batchBodies: true,
    });
    const matchedUids = new Set();
    const canCache = Boolean(client._readerValidity);
    for (const item of messages) {
      const recipients = matchHiggsfieldRecipient(item.msg, target);
      if (recipients) {
        matchedUids.add(item.uid);
        const record = serializeMessage(item.uid, item.msg, item.receivedAt, { recipients });
        records.set(item.uid, record);
        if (canCache) {
          cachePut(cache, cacheKey(item.uid, target), record);
        }
      }
    }
    if (canCache) {
      for (const uid of selected.keys()) {
        if (!matchedUids.has(uid)) {
          cachePut(cache, cacheKey(uid, target), SKIP_RECORD);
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

function isAuthHeader(uid, target, metadata, headerRecords, cache) {
  if (headerRecords.has(uid)) {
    return true;
  }
  const cached = cache.get(cacheKey(uid, target));
  if (cached) {
    return Boolean(cached.otp) || AUTH_SUBJECT.test(cached.subject || "");
  }
  const info = metadata.get(uid);
  if (info?.headers) {
    return AUTH_SUBJECT.test(decodeStr(info.headers.get("Subject", "")));
  }
  return false;
}

async function readLatestOtpRecord(client, target, deadlineMs, minReceivedAt) {
  const { uidValidity } = await client.examineInbox(deadlineMs);
  const cache = getMessageCache(client, uidValidity);
  const candidates = await client.uidSearch(`FROM "higgsfield" TEXT "${target}"`, deadlineMs);
  let checked = 0;
  let staleSeen = false;

  const maxCandidates = Math.min(candidates.length, CANDIDATE_LIMIT);
  for (let offset = 0; offset < maxCandidates; offset += HEADER_BATCH_SIZE) {
    const batch = candidateBatch(candidates, offset, target, cache, minReceivedAt);
    const { matched, headerRecords, staleSeen: batchStale } = await scopeMetadata(
      client,
      batch,
      target,
      cache,
      deadlineMs,
      minReceivedAt,
    );
    if (batchStale) {
      staleSeen = true;
    }

    const authUids = [];
    const otherUids = [];
    for (const uid of batch) {
      if (isAuthHeader(uid, target, matched, headerRecords, cache)) {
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
      const cached = cache.get(cacheKey(uid, target));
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
      const fetched = await chunkRecords(client, chunk, target, matched, headerRecords, cache, deadlineMs);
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
  { maxAgeSeconds = OTP_MAX_AGE_SECONDS, pool = readerPool, tlsOptions = {} } = {},
) {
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
          (client) => readLatestOtpRecord(client, target, deadlineMs, minReceivedAt),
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
