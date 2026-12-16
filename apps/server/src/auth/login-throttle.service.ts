import { Injectable } from '@nestjs/common';

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;

/** Counts failed sign-ins in memory: 5 wrong passwords per 15 minutes per username and per IP. */
@Injectable()
export class LoginThrottleService {
  private readonly failures = new Map<string, number[]>();

  /** Seconds until another attempt is allowed, or 0 when not locked. */
  retryAfterSeconds(keys: readonly string[], now = Date.now()): number {
    let longestMs = 0;
    for (const key of keys) {
      const active = this.active(key, now);
      if (active.length < MAX_FAILURES) continue;
      const oldest = active[active.length - MAX_FAILURES];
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
  ): { allowed: true; attemptAt: number } | { allowed: false; retryAfterSeconds: number } {
    const retryAfterSeconds = this.retryAfterSeconds(keys, now);
    if (retryAfterSeconds > 0) return { allowed: false, retryAfterSeconds };
    for (const key of keys) {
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

  private active(key: string, now: number): number[] {
    const cutoff = now - WINDOW_MS;
    const list = (this.failures.get(key) ?? []).filter((at) => at > cutoff);
    if (list.length === 0) this.failures.delete(key);
    else this.failures.set(key, list);
    return list;
  }
}
