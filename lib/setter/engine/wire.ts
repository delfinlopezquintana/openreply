/**
 * Setter v2 — composition root.
 *
 * The only place that knows every concrete implementation: it builds the real
 * `EngineDeps` (harness provider, core functions, agents, Anthropic, Prisma, Redis,
 * Zernio, Calendly, alerts, CRM) and registers the v2 runtime in the worker.
 * Everything else depends on interfaces (`engine/deps.ts`, `ports/*`).
 *
 * Nothing here runs on import. The worker calls `installSetterV2Runtime()` at start,
 * and it does nothing unless SETTER_V2_ENABLED=true.
 */
import type { Job } from "bullmq";
import type { EffectiveHarness } from "../harness/schema";
import type { LlmPort } from "../ports/llm";
import type { Specialist, SpecialistCtx, WriterInput } from "../agents/types";
import type { OrchestratorDecision, WriterOutput } from "../core/types";
import type { CrmTarget } from "../ports/crm";
import type { SetterCrmJob } from "@/lib/queue/client";
import type { EngineDeps, OrchestratorInputLike } from "./deps";
import type { ThreadMessage } from "../thread";

import { createHarnessProvider } from "../harness/store";
import { clientLayerFromEnv } from "../harness/env-fallback";
import { readV2Env } from "../harness/env";
import { applyPolicy } from "../core/policy";
import { reduceState } from "../core/state";
import { extractContact } from "../core/contact";
import { computeScore } from "../core/scoring";
import { validateBubbles, sanitizeBubbles } from "../core/validators";
import { detectSafety, safetyText } from "../core/safety";
import { stageMovesFor, toLegacyReply } from "../core/actions";
import { finalizeBubbles } from "../core/bubbles";
import { orchestratorSpecialist } from "../agents/orchestrator/run";
import { getSpecialist, DEFAULT_WRITER_ID, hasSpecialist } from "../agents/registry";
import { repairWriterOutput } from "../agents/writer/repair";
import { screenInterest } from "../agents/screener/run";
import { createAnthropicLlm } from "../adapters/anthropic-llm";
import { createOpenRouterLlm } from "../adapters/openrouter-llm";
import { createModelRouterLlm, NO_KEY_REASON, type FallbackInfo } from "../adapters/model-router";
import { estimateCostMicroUsd } from "./usage";
import { withRetry, isTransientError } from "./retry";
import { diffCrmEvents, projectEvent } from "../crm";
import { processCrmOutbox, type CrmOutboxStore, type CrmOutboxRow } from "../crm/processor";
import { createCrmPort } from "../adapters/crm";
import { createCalendlyCalendar } from "../adapters/calendly-calendar";
import { createRedisLock } from "../adapters/redis-lock";
import { createV2Runtime, registerV2Runtime } from "./shadow";
import { createBullFollowUpQueue } from "./followup";

type EnvLike = Record<string, string | undefined>;

// ─── Per-account Anthropic keys ──────────────────────────────────────────────

/**
 * One LlmPort per API key (cached). Legacy lets each client pay its own usage through
 * ANTHROPIC_API_KEY__<ACCOUNT>; v2 keeps that by swapping `ctx.llm` per account.
 */
export function createLlmByAccount(
  env: EnvLike,
  factory: (apiKey: string | undefined) => LlmPort = (apiKey) => createAnthropicLlm({ apiKey }),
  openRouterFactory: (apiKey: string) => LlmPort = (apiKey) =>
    // Health data: only providers with zero data retention that honour every parameter.
    createOpenRouterLlm({ apiKey, provider: { zdr: true } })
) {
  const v2env = readV2Env(env);
  const byKey = new Map<string, LlmPort>();
  const openRouterKey = env.OPENROUTER_API_KEY?.trim() || null;
  const other = openRouterKey ? openRouterFactory(openRouterKey) : null;
  const fallbackModel = env.SETTER_LLM_FALLBACK_MODEL?.trim() || undefined;
  let warnedNoKey = false;
  const onFallback = (f: FallbackInfo) => {
    if (f.reason === NO_KEY_REASON) {
      // Expected until the key is set: the harness already names DeepSeek, Claude answers. Say it once.
      if (warnedNoKey) return;
      warnedNoKey = true;
    }
    console.warn(`[setter-v2] ${f.agent}: ${f.model} falló, se usa ${f.fallbackModel} (${f.reason})`);
  };
  return (accountKey: string | null | undefined): LlmPort => {
    const key = v2env.anthropicKeyFor(accountKey) ?? undefined;
    const cacheKey = key ?? "__default__";
    let port = byKey.get(cacheKey);
    if (!port) {
      // claude-* models go to the account's Anthropic key; any other model id to OpenRouter.
      port = createModelRouterLlm({ claude: factory(key), other, fallbackModel, onFallback });
      byKey.set(cacheKey, port);
    }
    return port;
  };
}

/** Same specialist, but its LLM calls go through the account's own key. */
export function withAccountLlm<I, O>(specialist: Specialist<I, O>, llmFor: (accountKey: string) => LlmPort): Specialist<I, O> {
  return {
    ...specialist,
    run: (input: I, ctx: SpecialistCtx) => specialist.run(input, { ...ctx, llm: llmFor(ctx.accountKey) }),
  };
}

/** The pure/agent half of EngineDeps (no IO): shared by production and simulation. */
export function coreDeps(llmFor: (accountKey: string) => LlmPort) {
  const orchestrator = withAccountLlm<OrchestratorInputLike, OrchestratorDecision>(
    orchestratorSpecialist as unknown as Specialist<OrchestratorInputLike, OrchestratorDecision>,
    llmFor
  );
  const getWriter = (id: string | null): Specialist<WriterInput, WriterOutput> => {
    const chosen = id && hasSpecialist(id) ? id : DEFAULT_WRITER_ID;
    return withAccountLlm(getSpecialist<WriterInput, WriterOutput>(chosen), llmFor);
  };
  return {
    applyPolicy,
    reduceState,
    extractContact,
    computeScore,
    validateBubbles,
    sanitizeBubbles,
    detectSafety,
    safetyText,
    stageMovesFor,
    toLegacyReply,
    finalizeBubbles,
    orchestrator,
    getWriter,
    screenInterest: (input: { harness: EffectiveHarness; thread: ThreadMessage[]; accountKey: string }) =>
      screenInterest({ harness: input.harness, thread: input.thread, llm: llmFor(input.accountKey) }),
    repairWriterOutput: (input: WriterInput, previous: WriterOutput, violations: Parameters<typeof repairWriterOutput>[2], ctx: SpecialistCtx) =>
      repairWriterOutput(input, previous, violations, { ...ctx, llm: llmFor(ctx.accountKey) }),
    estimateCostMicroUsd,
    withRetry,
    isTransientError,
    diffCrmEvents,
    projectEvent,
  } satisfies Partial<EngineDeps>;
}

// ─── Production EngineDeps ───────────────────────────────────────────────────

/** Calendly calendar bound to one client's links (token from that account's legacy config). */
function calendarForHarness(harness: EffectiveHarness, tokenFor: (username: string) => string | undefined) {
  const username = harness.client.accounts[0] ?? harness.client.key;
  return createCalendlyCalendar({ token: tokenFor(username), links: harness.links });
}

export async function buildEngineDeps(env: EnvLike = process.env): Promise<EngineDeps> {
  const [{ prismaStoreFromRuntime }, { zernioChannelFromRuntime }, { alertsFromRuntime }, { getRedisConnection, getDMQueue }, { getSetterConfig }] =
    await Promise.all([
      import("../adapters/prisma-store"),
      import("../adapters/zernio-channel"),
      import("../adapters/alerts"),
      import("@/lib/queue/client"),
      import("../config"),
    ]);
  const [{ store, conversations }, channel, notifiers] = await Promise.all([prismaStoreFromRuntime(), zernioChannelFromRuntime(), alertsFromRuntime()]);
  const llmFor = createLlmByAccount(env);
  const tokenFor = (username: string) => getSetterConfig(username).calendlyToken;

  const harnessProvider = createHarnessProvider({ store, envFallback: (username) => clientLayerFromEnv(username, env) });

  return {
    ports: {
      llm: llmFor(null),
      channel,
      calendar: { freeSlots: async () => [] },
      alerts: notifiers.alerts,
      crm: createCrmPort(),
      store,
      lock: createRedisLock(getRedisConnection()),
      clock: { now: () => new Date(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
    },
    conversations,
    followUpQueue: createBullFollowUpQueue(getDMQueue()),
    drafts: notifiers.drafts,
    links: notifiers.links,
    calendarFor: (harness) => calendarForHarness(harness, tokenFor),
    pacer: await (await import("../pacing")).getSendPacer(env),
    harnessProvider: { get: (clientKey, username) => harnessProvider.get(clientKey, username) },
    ...coreDeps((accountKey) => llmFor(accountKey)),
  };
}

// ─── CRM job processor (WS5) over Prisma ─────────────────────────────────────

interface OutboxPrisma {
  setterCrmOutbox: {
    findUnique(args: { where: { id: string } }): Promise<{ id: string; instagramAccountId: string; payload: unknown; status: string; attempts: number } | null>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<unknown>;
  };
}

export function createPrismaOutboxStore(prisma: OutboxPrisma): CrmOutboxStore {
  return {
    async load(id) {
      const row = await prisma.setterCrmOutbox.findUnique({ where: { id } });
      if (!row) return null;
      return { id: row.id, instagramAccountId: row.instagramAccountId, event: row.payload, status: row.status as CrmOutboxRow["status"], attempts: row.attempts };
    },
    markSent: async (id, at, attempts) => void (await prisma.setterCrmOutbox.update({ where: { id }, data: { status: "SENT", sentAt: at, attempts, lastError: null } })),
    markRetry: async (id, attempts, error) => void (await prisma.setterCrmOutbox.update({ where: { id }, data: { status: "PENDING", attempts, lastError: error } })),
    markFailed: async (id, attempts, error) => void (await prisma.setterCrmOutbox.update({ where: { id }, data: { status: "FAILED", attempts, lastError: error } })),
    markDisabled: async (id, reason) => void (await prisma.setterCrmOutbox.update({ where: { id }, data: { status: "DISABLED", lastError: reason } })),
  };
}

/**
 * The CRM target of an account: its harness says where; the secret comes from the env var it names
 * (the HMAC secret for a webhook, the token for Airtable).
 */
export async function resolveCrmTarget(instagramAccountId: string, deps: Pick<EngineDeps, "ports" | "conversations" | "harnessProvider">, env: EnvLike): Promise<CrmTarget | null> {
  const [settings, account] = await Promise.all([deps.ports.store.loadAccountSettings(instagramAccountId), deps.conversations.accountInfo(instagramAccountId)]);
  if (!settings?.crmEnabled || !account) return null;
  const harness = await deps.harnessProvider.get(settings.clientKey, account.username);
  const { enabled, provider, url, secretEnv, airtable } = harness.crm;
  const secret = secretEnv ? env[secretEnv]?.trim() : undefined;
  if (!enabled || !secret) return null;
  if (provider === "airtable") return airtable ? { kind: "airtable", token: secret, config: airtable } : null;
  return url ? { kind: "webhook", url, secret } : null;
}

// ─── Runtime installation ────────────────────────────────────────────────────

/**
 * Registers the v2 runtime in this process (call once from the worker entry point).
 * Returns false, and does nothing, while SETTER_V2_ENABLED is not "true".
 */
export function installSetterV2Runtime(env: EnvLike = process.env): boolean {
  if (env.SETTER_V2_ENABLED !== "true") return false;
  readV2Env(env); // fail loudly at start on a malformed v2 env
  let depsPromise: Promise<EngineDeps> | null = null;
  const getDeps = () => (depsPromise ??= buildEngineDeps(env));
  registerV2Runtime(
    createV2Runtime({
      getDeps,
      env,
      async processCrm(job: Job<SetterCrmJob>) {
        const deps = await getDeps();
        const { prisma } = await import("@/lib/db/client");
        await processCrmOutbox(
          { outboxId: job.data.outboxId },
          {
            outbox: createPrismaOutboxStore(prisma as unknown as OutboxPrisma),
            crm: deps.ports.crm,
            resolveTarget: (accountId) => resolveCrmTarget(accountId, deps, env),
            now: () => new Date(),
          }
        );
      },
    })
  );
  console.log("[setter-v2] runtime registered");
  return true;
}

// ─── Simulation (eval runner) ────────────────────────────────────────────────

/** Real pipeline + real models over in-memory ports, for `scripts/setter-simulate.ts --engine v2`. */
export async function createSimulationRunTurn(harnessDir: string) {
  const { createSimulationRunTurn: create } = await import("./simulation");
  return create(harnessDir);
}
