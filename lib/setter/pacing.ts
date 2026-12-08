/**
 * Send pacing per Instagram account (legacy and v2 setters alike).
 *
 * A sudden burst of DMs from an account that barely wrote before looks like a bot to Meta.
 * So every setter message goes through a per-account budget:
 * - sliding windows (1, 5 and 10 minutes by default) with a maximum each;
 * - a warm-up: the maximums start at a fraction (35 %) the first day the pacer sees the
 *   account and grow linearly to 100 % over N days (14), so volume never jumps;
 * - when a window is full the next message waits until a slot frees up (the next "batch").
 * Plus a random delay before each reply, so the setter does not always answer at once.
 *
 * Settings: env vars, general or per account with the usual `__<ACCOUNT>` suffix:
 *   SETTER_PACING_ENABLED (true) · SETTER_PACING_PER_MINUTE (4) · SETTER_PACING_PER_5_MIN (10)
 *   SETTER_PACING_PER_10_MIN (16) · SETTER_PACING_WARMUP_START (0.35) · SETTER_PACING_WARMUP_DAYS (14)
 *   SETTER_REPLY_JITTER_MIN_MS (0) · SETTER_REPLY_JITTER_MAX_MS (120000)
 *
 * State lives in Redis (a sorted set of send times per account and the warm-up start).
 * Fail-open: if Redis fails the message goes out and the error is logged.
 */
import { accountEnvSuffix } from "./config";

type Env = Record<string, string | undefined>;

export interface PacingWindow {
  ms: number;
  max: number;
}

export interface PacingConfig {
  enabled: boolean;
  windows: PacingWindow[];
  warmUp: { startFactor: number; days: number };
  replyJitter: { minMs: number; maxMs: number };
}

const DAY_MS = 86_400_000;

function read(env: Env, name: string, username: string | null | undefined): string | undefined {
  const own = username ? env[`${name}__${accountEnvSuffix(username)}`]?.trim() : undefined;
  return own || env[name]?.trim() || undefined;
}

function num(value: string | undefined, fallback: number, min = 0): number {
  const n = value === undefined ? NaN : Number(value);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

export function pacingConfig(username: string | null | undefined, env: Env = process.env): PacingConfig {
  const enabledRaw = read(env, "SETTER_PACING_ENABLED", username)?.toLowerCase();
  // Off by default under the test runner, so unit tests of other modules never touch Redis.
  const enabled = enabledRaw ? !["0", "false", "no", "off"].includes(enabledRaw) : !env.VITEST;
  const minJitter = num(read(env, "SETTER_REPLY_JITTER_MIN_MS", username), 0);
  return {
    enabled,
    windows: [
      { ms: 60_000, max: num(read(env, "SETTER_PACING_PER_MINUTE", username), 4, 1) },
      { ms: 5 * 60_000, max: num(read(env, "SETTER_PACING_PER_5_MIN", username), 10, 1) },
      { ms: 10 * 60_000, max: num(read(env, "SETTER_PACING_PER_10_MIN", username), 16, 1) },
    ],
    warmUp: {
      startFactor: Math.min(1, num(read(env, "SETTER_PACING_WARMUP_START", username), 0.35, 0.05)),
      days: num(read(env, "SETTER_PACING_WARMUP_DAYS", username), 14),
    },
    replyJitter: { minMs: minJitter, maxMs: Math.max(minJitter, num(read(env, "SETTER_REPLY_JITTER_MAX_MS", username), 120_000)) },
  };
}

/** Window maximums for today: start × factor, growing linearly to the full value over `days`. At least 1. */
export function effectiveLimits(cfg: PacingConfig, startedAtMs: number | null, nowMs: number): PacingWindow[] {
  const days = startedAtMs === null ? 0 : Math.max(0, (nowMs - startedAtMs) / DAY_MS);
  const progress = cfg.warmUp.days <= 0 ? 1 : Math.min(1, days / cfg.warmUp.days);
  const factor = cfg.warmUp.startFactor + (1 - cfg.warmUp.startFactor) * progress;
  return cfg.windows.map((w) => ({ ms: w.ms, max: Math.max(1, Math.floor(w.max * factor)) }));
}

/**
 * How long to wait before `n` more messages fit in every window (0 = now).
 * `sendTimes` are the account's earlier send times (ms). If n is larger than a window's
 * maximum, it is checked as that maximum: the batch goes out a message at a time.
 */
export function waitMsForSlots(sendTimes: number[], limits: PacingWindow[], n: number, nowMs: number): number {
  let wait = 0;
  for (const w of limits) {
    const need = Math.min(n, w.max);
    const inWindow = sendTimes.filter((t) => t > nowMs - w.ms && t <= nowMs).sort((a, b) => a - b);
    const excess = inWindow.length + need - w.max;
    if (excess <= 0) continue;
    const freesAt = inWindow[excess - 1] + w.ms;
    wait = Math.max(wait, freesAt - nowMs + 1);
  }
  return wait;
}

/** Random delay before a reply, between the configured min and max (uniform). */
export function replyJitterMs(cfg: PacingConfig, random: () => number = Math.random): number {
  if (!cfg.enabled) return 0;
  const { minMs, maxMs } = cfg.replyJitter;
  return Math.round(minMs + (maxMs - minMs) * random());
}

// ─── Redis-backed pacer ──────────────────────────────────────────────────────

export interface PacingRedis {
  set(key: string, value: string, ...args: Array<string | number>): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
  zadd(key: string, score: number, member: string): Promise<unknown>;
  zrangebyscore(key: string, min: number | string, max: number | string): Promise<string[]>;
  zremrangebyscore(key: string, min: number | string, max: number | string): Promise<unknown>;
  pexpire(key: string, ms: number): Promise<unknown>;
}

export interface SendPacer {
  /** Before writing a reply: ms to wait until `expectedMessages` fit (0 = go now). */
  waitBeforeReply(accountKey: string, username: string | null, expectedMessages: number): Promise<number>;
  /** Right before sending one message: waits (inline) until it fits, then records it. */
  acquire(accountKey: string, username: string | null): Promise<void>;
}

export interface PacerDeps {
  redis: PacingRedis;
  env?: Env;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Longest a single message waits inline before it goes anyway (logged). Default 10 min. */
  maxInlineWaitMs?: number;
}

const sendsKey = (account: string) => `setter:pacing:sends:${account}`;
const startKey = (account: string) => `setter:pacing:start:${account}`;
const lockKey = (account: string) => `setter:pacing:lock:${account}`;

export function createSendPacer(deps: PacerDeps): SendPacer {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxInline = deps.maxInlineWaitMs ?? 10 * 60_000;

  async function startedAt(account: string, nowMs: number): Promise<number> {
    await deps.redis.set(startKey(account), String(nowMs), "NX");
    const raw = await deps.redis.get(startKey(account));
    const n = Number(raw);
    return Number.isFinite(n) ? n : nowMs;
  }

  async function state(account: string, username: string | null) {
    const cfg = pacingConfig(username, env);
    const nowMs = now();
    const longest = Math.max(...cfg.windows.map((w) => w.ms));
    await deps.redis.zremrangebyscore(sendsKey(account), "-inf", nowMs - longest);
    const times = (await deps.redis.zrangebyscore(sendsKey(account), nowMs - longest, "+inf")).map((m) => Number(m.split(":")[0]));
    const limits = effectiveLimits(cfg, await startedAt(account, nowMs), nowMs);
    return { cfg, nowMs, longest, times, limits };
  }

  return {
    async waitBeforeReply(account, username, expected) {
      try {
        if (!pacingConfig(username, env).enabled) return 0;
        const s = await state(account, username);
        return waitMsForSlots(s.times, s.limits, Math.max(1, expected), s.nowMs);
      } catch (error) {
        console.error("[setter-pacing] check failed, not waiting:", error instanceof Error ? error.message : error);
        return 0;
      }
    },

    async acquire(account, username) {
      const started = now();
      try {
        if (!pacingConfig(username, env).enabled) return;
        for (;;) {
          // Serialise check-and-record per account (two jobs of one account at once).
          const locked = await deps.redis.set(lockKey(account), "1", "PX", 5_000, "NX");
          if (!locked) {
            await sleep(250);
            continue;
          }
          let wait = 0;
          try {
            const s = await state(account, username);
            wait = waitMsForSlots(s.times, s.limits, 1, s.nowMs);
            if (wait === 0 || now() - started + wait > maxInline) {
              if (wait > 0) console.warn(`[setter-pacing] ${account}: waited ${Math.round((now() - started) / 1000)} s, sending anyway`);
              await deps.redis.zadd(sendsKey(account), s.nowMs, `${s.nowMs}:${Math.random().toString(36).slice(2, 10)}`);
              await deps.redis.pexpire(sendsKey(account), s.longest + 60_000);
              return;
            }
          } finally {
            await deps.redis.del(lockKey(account));
          }
          await sleep(Math.min(wait, 60_000));
        }
      } catch (error) {
        console.error("[setter-pacing] acquire failed, sending anyway:", error instanceof Error ? error.message : error);
      }
    },
  };
}

let shared: SendPacer | null = null;

/** Does nothing: pacing switched off for the whole process. */
export const NOOP_PACER: SendPacer = { waitBeforeReply: async () => 0, acquire: async () => undefined };

/** The process-wide pacer over the queue's Redis connection (lazy). A no-op when pacing is off globally. */
export async function getSendPacer(env: Env = process.env): Promise<SendPacer> {
  if (!pacingConfig(null, env).enabled) return NOOP_PACER;
  if (shared) return shared;
  const { getRedisConnection } = await import("@/lib/queue/client");
  shared = createSendPacer({ redis: getRedisConnection() as unknown as PacingRedis });
  return shared;
}
