/**
 * Setter v2 — LockPort over Redis (ioredis).
 *
 * acquire: `SET key token NX PX ttl`. renew and release are Lua scripts that compare the
 * stored token first, so a lock that expired and was taken by someone else is never
 * extended or deleted by its previous owner.
 */

import { randomUUID } from "node:crypto";
import type { LockHandle, LockPort } from "../ports/lock";

/** The slice of ioredis the lock needs (`getRedisConnection()` fits). */
export interface RedisLockClient {
  set(key: string, value: string, px: "PX", ttlMs: number, nx: "NX"): Promise<"OK" | null>;
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

export const RENEW_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;
export const RELEASE_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

export function createRedisLock(redis: RedisLockClient, newToken: () => string = randomUUID): LockPort {
  return {
    async acquire(key, ttlMs): Promise<LockHandle | null> {
      const token = newToken();
      const ok = await redis.set(key, token, "PX", ttlMs, "NX");
      if (ok !== "OK") return null;
      return {
        async renew(ttl) {
          return Number(await redis.eval(RENEW_SCRIPT, 1, key, token, ttl)) === 1;
        },
        async release() {
          await redis.eval(RELEASE_SCRIPT, 1, key, token);
        },
      };
    },
  };
}
