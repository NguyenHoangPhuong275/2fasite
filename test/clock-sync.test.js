import assert from "node:assert/strict";
import test from "node:test";
import { createClockSync } from "../src/js/otp/clock-sync.js";

test("uses the midpoint of a server-time request", async () => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const values = [1000, 1100, 1100, 1200];
  Date.now = () => values.shift() ?? 1200;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ serverTime: 6050 }),
  });

  try {
    const clock = createClockSync();
    assert.equal(await clock.syncClock(), true);
    assert.equal(clock.hasAuthoritativeTime(), true);
    assert.equal(clock.getSyncedNow(), 6200);
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
  }
});

test("falls back to the device clock when the API is unavailable", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("offline");
  };

  try {
    const clock = createClockSync();
    const before = Date.now();
    assert.equal(await clock.syncClock(), true);
    const value = clock.getSyncedNow();
    const after = Date.now();
    assert.ok(value >= before && value <= after);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("deduplicates concurrent synchronization requests", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    await Promise.resolve();
    return {
      ok: true,
      json: async () => ({ serverTime: Date.now() }),
    };
  };

  try {
    const clock = createClockSync();
    const results = await Promise.all([
      clock.syncClock(),
      clock.syncClock(),
      clock.ensureFresh(),
    ]);
    assert.deepEqual(results, [true, true, true]);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ensureFresh reuses fresh sync and resyncs after max age", async () => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  let now = 10_000;
  let calls = 0;
  Date.now = () => now;
  globalThis.fetch = async () => {
    calls += 1;
    return {
      ok: true,
      json: async () => ({ serverTime: now + 250 }),
    };
  };

  try {
    const clock = createClockSync();
    assert.equal(await clock.ensureFresh(), true);
    assert.equal(calls, 1);

    now += 60_000;
    assert.equal(await clock.ensureFresh(), true);
    assert.equal(calls, 1);

    now += 5 * 60 * 1000;
    assert.equal(await clock.ensureFresh(), true);
    assert.equal(calls, 2);
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
  }
});

test("rejects implausible server clock offset beyond 12 hours", async () => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  Date.now = () => 1_700_000_000_000;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ serverTime: 1_700_000_000_000 + (13 * 60 * 60 * 1000) }),
  });

  try {
    const clock = createClockSync();
    assert.equal(await clock.syncClock(), false);
    assert.equal(clock.hasAuthoritativeTime(), false);
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
  }
});

test("falls back to HTTP Date header when static host returns HTML for /api/time", async () => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const pcNow = 1_796_839_000_000;
  const serverUtcSecMs = pcNow + 5000;
  Date.now = () => pcNow;
  globalThis.fetch = async () => new Response("<!doctype html><html></html>", {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      Date: new Date(serverUtcSecMs).toUTCString(),
    },
  });

  try {
    const clock = createClockSync();
    assert.equal(await clock.syncClock(), true);
    assert.equal(clock.hasAuthoritativeTime(), true);
    assert.equal(clock.getSyncedNow(), serverUtcSecMs + 500);
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
  }
});
