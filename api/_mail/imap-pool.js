import { connectImap } from "./imap-client.js";

function credsKey(creds) {
  return `${creds.host}\0${creds.port}\0${creds.user}\0${creds.password}`;
}

export class ImapPool {
  constructor({ capacity = 2, idleSeconds = 300, connectFn = connectImap } = {}) {
    this.capacity = capacity;
    this.idleMs = idleSeconds * 1000;
    this.connectFn = connectFn;
    this._inUse = 0;
    this._waiters = [];
    this._idle = [];
    this._generation = 0;
    this._sweepTimer = null;
  }

  _clearSweepTimer() {
    if (this._sweepTimer) {
      clearTimeout(this._sweepTimer);
      this._sweepTimer = null;
    }
  }

  _scheduleSweep() {
    if (this._sweepTimer || !this._idle.length) {
      return;
    }
    let earliest = Infinity;
    for (const entry of this._idle) {
      if (entry.expires < earliest) {
        earliest = entry.expires;
      }
    }
    const delayMs = Math.max(50, Math.ceil(earliest - performance.now()));
    this._sweepTimer = setTimeout(() => {
      this._sweepTimer = null;
      this._evictExpired();
    }, delayMs);
    this._sweepTimer.unref?.();
  }

  _evictExpired() {
    if (!this._idle.length) {
      return;
    }
    const now = performance.now();
    const retained = [];
    for (const entry of this._idle) {
      if (entry.expires <= now + 200 || entry.client.closed || entry.client.error) {
        void entry.client.logout();
      } else {
        retained.push(entry);
      }
    }
    this._idle = retained;
    this._scheduleSweep();
  }

  async _acquireSlot(deadlineMs) {
    if (this._inUse < this.capacity) {
      this._inUse += 1;
      return;
    }
    const remaining = deadlineMs - performance.now();
    if (remaining <= 0) {
      const err = new Error("Hộp thư đang bận. Vui lòng thử lại.");
      err.code = "IMAP_TIMEOUT";
      throw err;
    }
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this._waiters.indexOf(grant);
        if (idx !== -1) this._waiters.splice(idx, 1);
        const err = new Error("Hộp thư đang bận. Vui lòng thử lại.");
        err.code = "IMAP_TIMEOUT";
        reject(err);
      }, remaining);

      const grant = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._inUse += 1;
        resolve();
      };
      this._waiters.push(grant);
    });
  }

  _releaseSlot() {
    this._inUse = Math.max(0, this._inUse - 1);
    if (this._waiters.length && this._inUse < this.capacity) {
      const next = this._waiters.shift();
      next();
    }
  }

  async withSession(creds, deadlineMs, task, tlsOptions = {}) {
    await this._acquireSlot(deadlineMs);
    const generation = this._generation;
    const key = credsKey(creds);
    let entry = null;
    let healthy = false;

    try {
      const now = performance.now();
      const retained = [];
      const stale = [];
      for (const candidate of this._idle) {
        if (
          candidate.key !== key
          || candidate.expires <= now + 200
          || candidate.client.closed
          || candidate.client.error
        ) {
          stale.push(candidate);
        } else if (entry === null) {
          entry = candidate;
        } else {
          retained.push(candidate);
        }
      }
      this._idle = retained;
      if (!this._idle.length) {
        this._clearSweepTimer();
      }
      for (const candidate of stale) {
        void candidate.client.logout();
      }

      if (entry === null) {
        const client = await this.connectFn(creds, deadlineMs, tlsOptions);
        entry = { key, client, expires: deadlineMs };
      } else {
        entry.client.socket?.ref?.();
      }

      const result = await task(entry.client);
      healthy = !entry.client.closed && !entry.client.error;
      return result;
    } finally {
      try {
        if (entry !== null) {
          if (healthy && generation === this._generation) {
            while (this._idle.length >= this.capacity) {
              const evicted = this._idle.shift();
              void evicted.client.logout();
            }
            entry.expires = performance.now() + this.idleMs;
            entry.client.socket?.unref?.();
            this._idle.push(entry);
            this._scheduleSweep();
          } else {
            void entry.client.logout();
          }
        }
      } finally {
        this._releaseSlot();
      }
    }
  }

  close() {
    this._generation += 1;
    this._clearSweepTimer();
    const idle = this._idle;
    this._idle = [];
    for (const entry of idle) {
      void entry.client.logout();
    }
  }
}

export const readerPool = new ImapPool();
