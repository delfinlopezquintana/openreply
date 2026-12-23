/**
 * Setter v2 engine — the scheduled follow-up.
 *
 * `scheduleFollowUp` queues a delayed `setter-followup` job (id `setter_followup_<conversationId>`,
 * replace semantics: a newer one removes the pending one). `processFollowUp` runs when it fires:
 * it checks that the conversation is still the setter's (our message is the last one, the person
 * has not written, Meta's 24 h window is open, the follow-up maximum is not reached), then runs
 * ONLY the writer with the brief stored in the conversation state (intent "follow_up"), through the
 * same validators, and sends it. No orchestrator call: the plan was made when it was scheduled.
 */

import { SETTER_FOLLOWUP_JOB_NAME } from "@/lib/queue/client";
import type { OrchestratorDecision } from "../core/types";
import { insideMessagingWindow, isSetterMessage, lastIncomingAt } from "../decide";
import {
  buildForcedDecision,
  buildTurnRecord,
  countFollowUpsSent,
  followUpJobId,
  formatLessons,
  keepLockAlive,
  lastIncomingMessage,
  legacyPatchFor,
  turnLockKey,
  writeStage,
} from "./context";
import { engineOptions, type EngineDeps, type FollowUpQueue, type FollowUpQueueJob, type UsageWithCost } from "./deps";
import { deliverTurn } from "./effects";

const HOUR_MS = 3_600_000;

// ─── Scheduling ──────────────────────────────────────────────────────────────

export interface ScheduleFollowUpArgs {
  conversationId: string;
  /** InstagramAccount.id. */
  instagramAccountId: string;
  /** The Instagram-side account id. */
  instagramId: string;
  participantId: string;
  afterHours: number;
  now: Date;
}

/** Queues the follow-up `afterHours` from now (replacing a pending one). Returns when it will fire. */
export async function scheduleFollowUp(args: ScheduleFollowUpArgs, deps: Pick<EngineDeps, "followUpQueue">): Promise<Date> {
  const delayMs = Math.max(0, Math.round(args.afterHours * HOUR_MS));
  await deps.followUpQueue.enqueue(
    {
      accountConnectionId: args.instagramAccountId,
      instagramAccountId: args.instagramId,
      conversationId: args.conversationId,
      participantId: args.participantId,
    },
    delayMs,
    followUpJobId(args.conversationId)
  );
  return new Date(args.now.getTime() + delayMs);
}

export async function cancelFollowUp(conversationId: string, deps: Pick<EngineDeps, "followUpQueue">): Promise<void> {
  await deps.followUpQueue.cancel(followUpJobId(conversationId));
}

/** The slice of a BullMQ Queue the follow-up needs (the real `getDMQueue()` fits). */
export interface FollowUpBullQueue {
  add(name: string, data: FollowUpQueueJob, opts: { jobId: string; delay: number; attempts: number }): Promise<unknown>;
  getJob(id: string): Promise<{ isDelayed(): Promise<boolean>; remove(): Promise<unknown> } | null | undefined>;
}

/** BullMQ implementation of FollowUpQueue. Adding with an existing job id is a no-op in BullMQ, so a pending job is removed first. */
export function createBullFollowUpQueue(queue: FollowUpBullQueue): FollowUpQueue {
  const cancel = async (jobId: string): Promise<void> => {
    const job = await queue.getJob(jobId);
    if (job && (await job.isDelayed())) await job.remove();
  };
  return {
    cancel,
    async enqueue(job, delayMs, jobId) {
      await cancel(jobId);
      await queue.add(SETTER_FOLLOWUP_JOB_NAME, job, { jobId, delay: delayMs, attempts: 2 });
    },
  };
}

// ─── Processing ──────────────────────────────────────────────────────────────

export interface FollowUpContext {
  jobId: string;
}

export type FollowUpResult =
  | { outcome: "locked_retry" }
  | { outcome: "duplicate" }
  | { outcome: "skipped"; reason: string }
  | { outcome: "blocked" }
  | { outcome: "sent"; bubbles: string[] }
  /** The owner wrote while it was being sent, or Instagram refused: the conversation is theirs now. */
  | { outcome: "handed_over"; reason: string };

const skipped = (reason: string): FollowUpResult => ({ outcome: "skipped", reason });

export async function processFollowUp(data: FollowUpQueueJob, ctx: FollowUpContext, deps: EngineDeps): Promise<FollowUpResult> {
  const opts = engineOptions(deps);
  const lock = await deps.ports.lock.acquire(turnLockKey(data.accountConnectionId, data.participantId), opts.lockTtlMs);
  if (!lock) return { outcome: "locked_retry" };
  const renewal = keepLockAlive(lock, opts);
  try {
    return await runFollowUp(data, ctx, deps, renewal.isLost);
  } finally {
    renewal.stop();
    await lock.release().catch(() => undefined);
  }
}

async function runFollowUp(data: FollowUpQueueJob, ctx: FollowUpContext, deps: EngineDeps, isLockLost: () => boolean): Promise<FollowUpResult> {
  const opts = engineOptions(deps);
  const { store, channel, clock } = deps.ports;
  const accountId = data.accountConnectionId;

  const settings = await store.loadAccountSettings(accountId);
  if (!settings || settings.engine !== "V2") return skipped("engine_not_v2");
  const conversation = await deps.conversations.findById(data.conversationId);
  if (!conversation || conversation.status !== "ACTIVE") return skipped("conversation_not_active");
  const account = await deps.conversations.accountInfo(accountId);
  if (!account) return skipped("account_not_found");
  const harness = await deps.harnessProvider.get(settings.clientKey, account.username);
  if (harness.runtime.dryRun) return skipped("dry_run");

  const state = await store.loadState(conversation.conversationId);
  if (!state?.followUp) return skipped("no_follow_up_planned");
  const startedAtMs = clock.now().getTime();
  const thread = await channel.fetchThread(accountId, conversation.participantId);
  const last = thread.at(-1);
  // The person wrote back, or the owner typed something: no follow-up.
  if (!last || last.direction !== "outgoing" || !isSetterMessage(last, conversation)) return skipped("last_message_not_ours");
  const now = clock.now();
  if (!insideMessagingWindow(lastIncomingAt(thread), now, opts.windowMarginMs / 60_000)) return skipped("outside_24h_window");
  if (countFollowUpsSent(thread) >= harness.runtime.followUps.max) return skipped("max_follow_ups_reached");

  const triggerMessageId = `followup:${last.id}`;
  if (await store.findTurn(conversation.conversationId, triggerMessageId, "LIVE")) return { outcome: "duplicate" };

  const brief = { ...state.followUp.brief, intent: "follow_up" as const };
  const decision: OrchestratorDecision = buildForcedDecision({
    state,
    action: "REPLY",
    flag: "",
    reason: "seguimiento programado",
    phaseReason: "seguimiento programado",
    brief,
  });
  const usage: UsageWithCost[] = [];
  const lessons = formatLessons(await store.loadLessons(accountId, "writer").catch(() => []), "writer", opts);
  const written = await writeStage(
    {
      harness,
      state,
      decision,
      thread,
      now,
      lessons,
      accountKey: account.username,
      resourceUrl: conversation.resourceUrl,
      trackingId: conversation.conversationId,
      retryDelaysMs: opts.retryDelaysMs,
      usage,
    },
    deps
  );

  const job = { instagramAccountId: accountId, triggerMessageId, jobId: ctx.jobId, mode: "LIVE" as const };
  const clearedState = { ...state, followUp: null };
  // A reminder nobody asked for is stricter than a reply: any hard violation keeps it from going out.
  const blocked = written.blocked || !written.validation.ok || written.bubbles.length === 0;
  const effects = blocked
    ? null
    : await deliverTurn(
        {
          mode: "LIVE",
          job: {
            ...job,
            instagramId: account.instagramId,
            accountUsername: account.username,
            clientKey: settings.clientKey,
            participantId: conversation.participantId,
            participantUsername: conversation.participantUsername,
            origin: null,
          },
          harness,
          decision: written.decision,
          bubbles: written.bubbles,
          thread,
          conversation,
          now,
          waitMs: 0,
          isLockLost,
        },
        deps
      );

  const finishedAt = clock.now();
  const outcome = effects ? effects.outcome : "BLOCKED";
  const patch = effects
    ? legacyPatchFor({
        mode: "LIVE",
        decision: written.decision,
        outcome,
        sent: effects.sent,
        handoffReason: effects.handoffReason,
        harness,
        lastInbound: lastIncomingMessage(thread),
        now: finishedAt,
        stageMoves: [],
      })
    : null;
  const nextState = effects && effects.sent.length ? { ...deps.reduceState(state, written.decision, state.score, finishedAt), followUp: null } : clearedState;
  const saved = await store.saveTurnTx({
    turn: buildTurnRecord({
      job,
      conversationId: conversation.conversationId,
      harness,
      stateBefore: state,
      stateAfter: nextState,
      decision: written.decision,
      brief: written.decision.brief,
      bubbles: effects ? effects.sent.map((s) => s.text) : written.bubbles,
      validation: written.validation,
      repaired: written.repaired,
      outcome,
      error: null,
      latencyMs: finishedAt.getTime() - startedAtMs,
    }),
    usage,
    state: nextState,
    expectedStateVersion: state.version,
    legacy: patch && effects?.sent.length ? { ...patch, reminderSentAt: finishedAt } : patch,
    crmEvents: [],
  });
  if (!saved.ok) {
    if (saved.reason === "duplicate_turn") return { outcome: "duplicate" };
    throw new Error("setter v2: the conversation state changed while the follow-up ran");
  }
  if (!effects) return { outcome: "blocked" };
  if (effects.ownerTookOver) return { outcome: "handed_over", reason: "owner_typed" };
  if (effects.handoffReason) return { outcome: "handed_over", reason: effects.handoffReason };
  return { outcome: "sent", bubbles: effects.sent.map((s) => s.text) };
}
