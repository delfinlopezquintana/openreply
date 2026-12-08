/** Setter v2 — in-memory LockPort with the same semantics as the Redis one (token, TTL, compare-and-renew/release). */

import { randomUUID } from "node:crypto";
import type { LockHandle, LockPort } from "../../ports/lock";

interface Held {
  token: string;
  expiresAt: number;
}

export interface FakeLock extends LockPort {
  /** Keys currently held (not expired). */
  held(): string[];
}

export function createFakeLock(now: () => number = Date.now): FakeLock {
  const locks = new Map<string, Held>();
  const live = (key: string): Held | null => {
    const entry = locks.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      locks.delete(key);
      return null;
    }
    return entry;
  };
  return {
    held: () => [...locks.keys()].filter((key) => live(key) !== null),
    async acquire(key, ttlMs): Promise<LockHandle | null> {
      if (live(key)) return null;
      const token = randomUUID();
      locks.set(key, { token, expiresAt: now() + ttlMs });
      return {
        async renew(ttl) {
          const entry = live(key);
          if (!entry || entry.token !== token) return false;
          entry.expiresAt = now() + ttl;
          return true;
        },
        async release() {
          if (live(key)?.token === token) locks.delete(key);
        },
      };
    },
  };
}
