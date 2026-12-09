/**
 * Setter v2 engine — the bridge between the legacy worker/queue and the v2 engine.
 *
 * Everything here is behind `SETTER_V2_ENABLED === "true"`: with the flag off no code of this
 * file runs for a legacy account, so production behaves exactly as before.
 *
 *  - `shadowAfterLegacyReply`: called by the legacy worker once its `decide()` says "reply";
 *    for accounts the router puts in SHADOW it queues a `setter-shadow` job with the thread
 *    snapshot (the shadow sees what legacy saw). It never throws and never affects legacy.
 *  - `delegateReplyToV2`: called at the entry of `processSetterReply`; for conversations the
 *    router puts in V2 the v2 runtime answers and legacy returns.
 *  - `dispatchSetterV2Job`: the dm-worker processor of the `setter-shadow`, `setter-followup`
 *    and `setter-crm` jobs.
 *  - `registerV2Runtime`: the integrator's `engine/wire.ts` registers the runtime (built with
 *    `createV2Runtime` over real `EngineDeps`) once; while none is registered the flag changes nothing.
 *
 * Job names are literals (checked against queue/client.ts by a test) so this module can be
 * imported by dm-worker without touching the queue client at load time.
 */

import type { Job } from "bullmq";
import type { EngineKind } from "../core/types";
import { pinnedEngineFromState, engineFor, setterV2Enabled } from "./router";
import type { EngineDeps, TurnJob, TurnResult } from "./deps";
import { runReplyJob, runTurn } from "./pipeline";
import { processFollowUp } from "./followup";
import type { SetterCrmJob, SetterFollowupJob, SetterReplyJob, SetterShadowJob } from "@/lib/queue/client";
import type { ThreadMessage } from "../thread";

export const V2_SHADOW_JOB = "setter-shadow";
export const V2_FOLLOWUP_JOB = "setter-followup";
export const V2_CRM_JOB = "setter-crm";
const REPLY_JOB = "setter-reply";

/** Delay before a job that found the conversation locked (or must wait for opening hours) runs again. */
export const LOCKED_RETRY_DELAY_MS = 15_000;

export function isSetterV2JobName(name: string): boolean {
  return name === V2_SHADOW_JOB || name === V2_FOLLOWUP_JOB || name === V2_CRM_JOB;
}

// ─── Runtime registry ────────────────────────────────────────────────────────

export interface V2Runtime {
  /** Which engine answers this conversation (router + settings + pin). */
  engineFor(accountConnectionId: string, participantId: string): Promise<EngineKind>;
  processReply(job: Job<SetterReplyJob>): Promise<void>;
  processShadow(job: Job<SetterShadowJob>): Promise<void>;
  processFollowUp(job: Job<SetterFollowupJob>): Promise<void>;
  /** Delivers one CRM outbox row. The integrator wires it to WS5; absent = the job is a no-op. */
  processCrm?(job: Job<SetterCrmJob>): Promise<void>;
}

/**
 * The runtime lives on globalThis under a process-wide symbol, not in a module variable:
 * under tsx on Linux, `@/lib/setter/engine/shadow` and `./engine/shadow` can load two
 * separate copies of this module, and a module variable registered in one is null in the
 * other (that silently disabled the shadow hook in production on 08/12/2026).
 */
const RUNTIME_KEY = Symbol.for("openreply.setter-v2.runtime");
type RuntimeHolder = { [RUNTIME_KEY]?: V2Runtime | null };

export function registerV2Runtime(next: V2Runtime | null): void {
  (globalThis as RuntimeHolder)[RUNTIME_KEY] = next;
}

export function getV2Runtime(): V2Runtime | null {
  return (globalThis as RuntimeHolder)[RUNTIME_KEY] ?? null;
}

// ─── Legacy hooks ────────────────────────────────────────────────────────────

/** Thread messages as JSON (createdAt as ISO), the form they take in a queue job. */
export function serializeThread(thread: ThreadMessage[]): SetterShadowJob["threadSnapshot"] {
  return thread.map((m) => ({ ...m, createdAt: m.createdAt.toISOString() }));
}

export function deserializeThread(snapshot: SetterShadowJob["threadSnapshot"]): ThreadMessage[] {
  return snapshot.map((m) => ({ ...m, createdAt: new Date(m.createdAt) }));
}

export interface ShadowHookInput {
  /** InstagramAccount.id. */
  accountConnectionId: string;
  /** The Instagram-side account id. */
  instagramAccountId: string;
  participantId: string;
  thread: ThreadMessage[];
}

/** Queue minimal slice (`getDMQueue()` fits). */
export interface ShadowQueue {
  add(name: string, data: SetterShadowJob, opts: { jobId: string; attempts: number }): Promise<unknown>;
}

/**
 * Legacy hook: after legacy decided to reply, queue a shadow run when the router says SHADOW.
 * Never throws. The job id includes the trigger message, so a retried legacy job queues it once.
 */
export async function shadowAfterLegacyReply(
  input: ShadowHookInput,
  env: Record<string, string | undefined> = process.env,
  queue?: ShadowQueue
): Promise<boolean> {
  try {
    if (!setterV2Enabled(env)) return false;
    const runtime = getV2Runtime();
    if (!runtime) {
      console.warn("[setter-v2] shadow hook: no runtime registered");
      return false;
    }
    const trigger = [...input.thread].reverse().find((m) => m.direction === "incoming");
    if (!trigger) {
      console.log("[setter-v2] shadow hook: no incoming message in the thread");
      return false;
    }
    const engine = await runtime.engineFor(input.accountConnectionId, input.participantId);
    if (engine !== "SHADOW") {
      console.log(`[setter-v2] shadow hook: ${input.accountConnectionId} is ${engine}, nothing to shadow`);
      return false;
    }
    const target = queue ?? (await import("@/lib/queue/client")).getDMQueue();
    await target.add(
      V2_SHADOW_JOB,
      {
        accountConnectionId: input.accountConnectionId,
        instagramAccountId: input.instagramAccountId,
        participantId: input.participantId,
        triggerMessageId: trigger.id,
        threadSnapshot: serializeThread(input.thread),
      },
      { jobId: `setter_shadow_${input.accountConnectionId}_${input.participantId}_${trigger.id}`, attempts: 2 }
    );
    console.log(`[setter-v2] shadow queued for ${input.accountConnectionId}/${input.participantId.slice(-4)}`);
    return true;
  } catch (error) {
    console.error("[setter-v2] could not queue the shadow run:", error instanceof Error ? error.message : error);
    return false;
  }
}

/** Legacy hook at the entry of processSetterReply: true when the v2 runtime answered the conversation. */
export async function delegateReplyToV2(job: Job<SetterReplyJob>, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  const runtime = getV2Runtime();
  if (!setterV2Enabled(env) || !runtime) return false;
  let engine: EngineKind;
  try {
    engine = await runtime.engineFor(job.data.accountConnectionId, job.data.participantId);
  } catch (error) {
    // A router problem leaves the conversation with legacy.
    console.error("[setter-v2] router failed, staying on legacy:", error instanceof Error ? error.message : error);
    return false;
  }
  if (engine !== "V2") return false;
  await runtime.processReply(job);
  return true;
}

/** dm-worker processor for the setter-shadow / setter-followup / setter-crm jobs. A no-op while the flag is off or nothing is wired. */
export async function dispatchSetterV2Job(job: Job, env: Record<string, string | undefined> = process.env): Promise<void> {
  if (!setterV2Enabled(env)) return;
  const runtime = getV2Runtime();
  if (!runtime) {
    console.warn(`[setter-v2] job ${job.name} ignored: no v2 runtime registered`);
    return;
  }
  if (job.name === V2_SHADOW_JOB) return runtime.processShadow(job as Job<SetterShadowJob>);
  if (job.name === V2_FOLLOWUP_JOB) return runtime.processFollowUp(job as Job<SetterFollowupJob>);
  // TODO(integrator): wire `processCrm` to the WS5 CRM processor (lib/setter/crm/processor.ts).
  if (job.name === V2_CRM_JOB && runtime.processCrm) return runtime.processCrm(job as Job<SetterCrmJob>);
}

// ─── Runtime over EngineDeps ─────────────────────────────────────────────────

/** New for the canary: no row yet, or a row created since the canary started (campaigns create it before the reply). */
export function isNewForCanary(record: { createdAt: Date } | null, settings: { canarySince?: Date | null }): boolean {
  if (!record) return true;
  return settings.canarySince != null && record.createdAt.getTime() >= new Date(settings.canarySince).getTime();
}

export function isFinalAttempt(job: Pick<Job, "attemptsMade" | "opts">): boolean {
  return job.attemptsMade + 1 >= (job.opts?.attempts ?? 1);
}

/** Queue slice the runtime re-queues jobs through (`getDMQueue()` fits). */
export interface RuntimeQueue {
  add(name: string, data: object, opts: { delay?: number; attempts?: number; jobId?: string }): Promise<unknown>;
}

export interface V2RuntimeOptions {
  getDeps: () => Promise<EngineDeps>;
  /** Defaults to the DM queue (lazy import). */
  queue?: () => Promise<RuntimeQueue>;
  processCrm?: V2Runtime["processCrm"];
  env?: Record<string, string | undefined>;
}

/** Builds the runtime over real `EngineDeps`: routing, the three processors, re-queueing and CRM job creation. */
export function createV2Runtime(options: V2RuntimeOptions): V2Runtime {
  const queue = options.queue ?? (async () => (await import("@/lib/queue/client")).getDMQueue() as RuntimeQueue);

  async function afterTurn(result: TurnResult | { outcome: string }, requeue: { name: string; data: object }): Promise<void> {
    const q = await queue();
    if (result.outcome === "locked_retry") {
      await q.add(requeue.name, requeue.data, { delay: LOCKED_RETRY_DELAY_MS, attempts: 2 });
    } else if (result.outcome === "deferred" && "delayMs" in result) {
      await q.add(requeue.name, requeue.data, { delay: result.delayMs, attempts: 2 });
    } else if (result.outcome === "completed" && "outboxIds" in result) {
      for (const outboxId of result.outboxIds) await q.add(V2_CRM_JOB, { outboxId }, { attempts: 5, jobId: `setter_crm_${outboxId}` });
    }
  }

  return {
    async engineFor(accountConnectionId, participantId) {
      const deps = await options.getDeps();
      const { store } = deps.ports;
      const settings = await store.loadAccountSettings(accountConnectionId);
      if (!settings) return "LEGACY";
      const record = await deps.conversations.find(accountConnectionId, participantId);
      const state = record ? await store.loadState(record.conversationId) : null;
      return engineFor({
        settings,
        conversationPinned: pinnedEngineFromState(state),
        isNewConversation: isNewForCanary(record, settings),
        globalV2Enabled: setterV2Enabled(options.env ?? process.env),
      });
    },

    async processReply(job) {
      const deps = await options.getDeps();
      const data = job.data;
      const [account, settings] = await Promise.all([
        deps.conversations.accountInfo(data.accountConnectionId),
        deps.ports.store.loadAccountSettings(data.accountConnectionId),
      ]);
      if (!account || !settings) return;
      const result = await runReplyJob(
        {
          accountConnectionId: data.accountConnectionId,
          instagramId: data.instagramAccountId,
          participantId: data.participantId,
          participantUsername: data.participantUsername,
          zernioConversationId: data.zernioConversationId,
          jobId: String(job.id ?? `reply-${Date.now()}`),
          finalAttempt: isFinalAttempt(job),
          account: { username: account.username, clientKey: settings.clientKey },
        },
        deps
      );
      await afterTurn(result, { name: REPLY_JOB, data });
    },

    async processShadow(job) {
      const deps = await options.getDeps();
      const data = job.data;
      const accountId = data.accountConnectionId;
      if (!accountId) return;
      const [account, settings] = await Promise.all([deps.conversations.accountInfo(accountId), deps.ports.store.loadAccountSettings(accountId)]);
      if (!account || !settings || settings.engine === "LEGACY") return;
      const thread = deserializeThread(data.threadSnapshot);
      const turn: TurnJob = {
        instagramAccountId: accountId,
        instagramId: data.instagramAccountId,
        accountUsername: account.username,
        clientKey: settings.clientKey,
        participantId: data.participantId,
        participantUsername: null,
        triggerMessageId: data.triggerMessageId,
        jobId: String(job.id ?? `shadow-${data.triggerMessageId}`),
        mode: "SHADOW",
        origin: null,
        finalAttempt: isFinalAttempt(job),
        threadSnapshot: thread,
      };
      const result = await runTurn(turn, deps);
      console.log(`[setter-v2] shadow turn ${accountId}/${data.participantId.slice(-4)}: ${result.outcome}${"turnOutcome" in result ? ` ${result.turnOutcome}` : ""}${"reason" in result ? ` ${result.reason}` : ""}`);
      // A shadow run never matters enough to wait for a lock: the next legacy turn queues another.
      if (result.outcome === "locked_retry") return;
    },

    async processFollowUp(job) {
      const deps = await options.getDeps();
      const { accountConnectionId } = job.data;
      if (!accountConnectionId) return;
      const result = await processFollowUp({ ...job.data, accountConnectionId }, { jobId: String(job.id ?? `followup-${job.data.conversationId}`) }, deps);
      if (result.outcome === "locked_retry") await afterTurn(result, { name: V2_FOLLOWUP_JOB, data: job.data });
    },

    processCrm: options.processCrm,
  };
}
