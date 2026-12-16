import { Injectable } from '@nestjs/common';

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;
export const MAX_THROTTLE_KEYS = 4096;

/**
 * Atomic sliding-window rate limiter in memory (default: 5 failed sign-ins per 15 minutes per
 * username and per IP), bounded to MAX_THROTTLE_KEYS entries so random keys cannot grow unbounded.
 */
@Injectable()
export class LoginThrottleService {
  private readonly failures = new Map<string, number[]>();

  get trackedKeyCount(): number {
    return this.failures.size;
  }

  /** Seconds until another attempt is allowed, or 0 when not locked. */
  retryAfterSeconds(keys: readonly string[], now = Date.now(), limit = MAX_FAILURES): number {
    let longestMs = 0;
    for (const key of keys) {
      const active = this.active(key, now);
      if (active.length < limit) continue;
      const oldest = active[active.length - limit];
      if (oldest === undefined) continue;
      const remaining = oldest + WINDOW_MS - now;
      if (remaining > longestMs) longestMs = remaining;
    }
    return Math.max(0, Math.ceil(longestMs / 1000));
  }

  /** Checks the limit and, when allowed, records an attempt in the same synchronous call. */
  acquireAttempt(
    keys: readonly string[],
    now = Date.now(),
    limit = MAX_FAILURES,
  ): { allowed: true; attemptAt: number } | { allowed: false; retryAfterSeconds: number } {
    const retryAfterSeconds = this.retryAfterSeconds(keys, now, limit);
    if (retryAfterSeconds > 0) return { allowed: false, retryAfterSeconds };
    for (const key of keys) {
      if (!this.failures.has(key) && this.failures.size >= MAX_THROTTLE_KEYS) {
        this.pruneExpired(now);
        while (this.failures.size >= MAX_THROTTLE_KEYS) {
          const oldestKey = this.failures.keys().next().value;
          if (oldestKey === undefined) break;
          this.failures.delete(oldestKey);
        }
      }
      const active = this.active(key, now);
      active.push(now);
      this.failures.set(key, active);
    }
    return { allowed: true, attemptAt: now };
  }

  /** Removes a previously recorded attempt, for attempts that did not fail a password check. */
  releaseAttempt(keys: readonly string[], attemptAt: number): void {
    for (const key of keys) {
      const active = this.active(key, attemptAt);
      const index = active.indexOf(attemptAt);
      if (index < 0) continue;
      active.splice(index, 1);
      if (active.length === 0) this.failures.delete(key);
      else this.failures.set(key, active);
    }
  }

  pruneExpired(now = Date.now()): void {
    const cutoff = now - WINDOW_MS;
    for (const [key, list] of this.failures.entries()) {
      const filtered = list.filter((at) => at > cutoff);
      if (filtered.length === 0) this.failures.delete(key);
      else if (filtered.length !== list.length) this.failures.set(key, filtered);
    }
  }

  private active(key: string, now: number): number[] {
    const cutoff = now - WINDOW_MS;
    const list = (this.failures.get(key) ?? []).filter((at) => at > cutoff);
    if (list.length === 0) this.failures.delete(key);
    else this.failures.set(key, list);
    return list;
  }
}
