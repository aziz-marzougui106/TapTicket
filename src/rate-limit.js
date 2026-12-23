const WINDOW_MS = 60_000;

/** Fixed one-minute windows, in memory only: IP addresses are never written to disk. */
export class RateLimiter {
  #limit; #windowStart = 0; #counts = new Map();
  constructor(limit) { this.#limit = limit; }

  allow(key, now) {
    const start = now - (now % WINDOW_MS);
    if (start !== this.#windowStart) {
      this.#windowStart = start;
      this.#counts.clear();
    }
    const count = this.#counts.get(key) ?? 0;
    if (count >= this.#limit) return false;
    this.#counts.set(key, count + 1);
    return true;
  }

  secondsUntilReset(now) { return Math.ceil((WINDOW_MS - (now % WINDOW_MS)) / 1000); }
}
