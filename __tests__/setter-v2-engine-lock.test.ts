import { describe, expect, it } from "vitest";
import { createFakeLock } from "@/lib/setter/adapters/fake/lock";
import { createRedisLock, RELEASE_SCRIPT, RENEW_SCRIPT, type RedisLockClient } from "@/lib/setter/adapters/redis-lock";
import type { LockPort } from "@/lib/setter/ports/lock";

/** A Redis that understands exactly the commands the lock sends. */
function fakeRedis(now: () => number): RedisLockClient & { store: Map<string, { value: string; expiresAt: number }> } {
  const store = new Map<string, { value: string; expiresAt: number }>();
  const live = (key: string) => {
    const e = store.get(key);
    if (e && e.expiresAt <= now()) store.delete(key);
    return store.get(key);
  };
  return {
    store,
    async set(key, value, _px, ttl) {
      if (live(key)) return null;
      store.set(key, { value, expiresAt: now() + ttl });
      return "OK";
    },
    async eval(script, _numKeys, ...args) {
      const [key, token, ttl] = args as [string, string, number];
      const entry = live(key);
      if (!entry || entry.value !== token) return 0;
      if (script === RENEW_SCRIPT) {
        entry.expiresAt = now() + Number(ttl);
        return 1;
      }
      if (script === RELEASE_SCRIPT) {
        store.delete(key);
        return 1;
      }
      throw new Error("unexpected script");
    },
  };
}

function contract(name: string, make: (now: () => number) => LockPort) {
  describe(name, () => {
    it("refuses a second acquire until the first is released", async () => {
      const t = { now: 1_000 };
      const lock = make(() => t.now);
      const first = await lock.acquire("k", 1000);
      expect(first).not.toBeNull();
      expect(await lock.acquire("k", 1000)).toBeNull();
      await first!.release();
      expect(await lock.acquire("k", 1000)).not.toBeNull();
    });

    it("lets different keys be held at once", async () => {
      const lock = make(() => 0);
      expect(await lock.acquire("a", 1000)).not.toBeNull();
      expect(await lock.acquire("b", 1000)).not.toBeNull();
    });

    it("expires after the ttl, and the old holder can no longer renew or release the new one", async () => {
      const t = { now: 0 };
      const lock = make(() => t.now);
      const old = await lock.acquire("k", 1000);
      t.now = 2000;
      const fresh = await lock.acquire("k", 1000);
      expect(fresh).not.toBeNull();
      expect(await old!.renew(1000)).toBe(false);
      await old!.release();
      expect(await lock.acquire("k", 1000)).toBeNull();
      expect(await fresh!.renew(1000)).toBe(true);
    });

    it("renew extends the ttl", async () => {
      const t = { now: 0 };
      const lock = make(() => t.now);
      const handle = await lock.acquire("k", 1000);
      t.now = 900;
      expect(await handle!.renew(1000)).toBe(true);
      t.now = 1500;
      expect(await lock.acquire("k", 1000)).toBeNull();
      t.now = 2000;
      expect(await lock.acquire("k", 1000)).not.toBeNull();
    });
  });
}

contract("fake lock", (now) => createFakeLock(now));
contract("redis lock", (now) => createRedisLock(fakeRedis(now)));

describe("redis lock commands", () => {
  it("sets with NX and PX and compares the token in the scripts", async () => {
    const calls: unknown[][] = [];
    const redis: RedisLockClient = {
      set: async (...args) => {
        calls.push(["set", ...args]);
        return "OK";
      },
      eval: async (...args) => {
        calls.push(["eval", ...args]);
        return 1;
      },
    };
    const handle = await createRedisLock(redis, () => "tok")!.acquire("setter:lock:a:b", 120_000);
    await handle!.renew(120_000);
    await handle!.release();
    expect(calls[0]).toEqual(["set", "setter:lock:a:b", "tok", "PX", 120_000, "NX"]);
    expect(calls[1]).toEqual(["eval", RENEW_SCRIPT, 1, "setter:lock:a:b", "tok", 120_000]);
    expect(calls[2]).toEqual(["eval", RELEASE_SCRIPT, 1, "setter:lock:a:b", "tok"]);
    expect(RENEW_SCRIPT).toContain("pexpire");
    expect(RELEASE_SCRIPT).toContain("del");
  });
});
