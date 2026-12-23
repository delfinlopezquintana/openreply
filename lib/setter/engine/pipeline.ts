/**
 * Setter v2 engine — one turn, end to end.
 *
 *   lock -> harness + state + thread + lessons -> idempotency -> safety net
 *   -> orchestrator -> policy -> (calendar) -> writer -> validators (+ one repair)
 *   -> effects (send / draft / nothing) -> ONE transaction (turn, usage, state,
 *   legacy columns, CRM outbox) -> follow-up scheduling.
 *
 * Everything impure arrives through `EngineDeps` (see deps.ts). Errors: transient
 * ones are rethrown so BullMQ retries, except on the last attempt (`finalAttempt`),
 * where, like any non-transient failure, the turn ends in a hand-off to the owner.
 * The lock is always released and renewed while the turn runs.
 */

import { blockingViolations } from "../core/validators/salvage";
import { handoffBubbles } from "../handoff-silence";
import { randomUUID } from "node:crypto";
import {
  initialConversationState,
  type ConversationState,
  type LlmUsage,
  type OrchestratorDecision,
  type ValidationResult,
  type WriterBrief,
} from "../core/types";
import { decide, insideMessagingWindow, lastIncomingAt, withoutTrailingAutomated } from "../decide";
import type { EffectiveHarness } from "../harness/schema";
import type { CrmOutboxItem, SaveTurnInput, SaveTurnResult } from "../ports/store";
import type { ThreadMessage } from "../thread";
import {
  breakdownEntries,
  buildForcedDecision,
  confirmWaitlistContact,
  buildTurnRecord,
  engineKindFor,
  followUpJobId,
  formatLessons,
  keepLockAlive,
  lastIncomingMessage,
  leadAskedForCall,
  isTakeover,
  legacyPatchFor,
  needsWriting,
  fixedHandoffMessage,
  normalizeFollowUp,
  pendingInboundText,
  recordUsage,
  TurnFailure,
  turnLockKey,
  windowThread,
  WRITING_ACTIONS,
  writeStage,
} from "./context";
import {
  engineOptions,
  type ConversationRecord,
  type EngineDeps,
  type EngineOptions,
  type PolicyOverrideLike,
  type TurnJob,
  type TurnResult,
  type UsageWithCost,
} from "./deps";
import { deliverTurn } from "./effects";
import { cancelFollowUp, scheduleFollowUp } from "./followup";
import { humanizeDelayMs } from "./humanize";

const OK: ValidationResult = { ok: true, violations: [] };

// ─── Entry point ─────────────────────────────────────────────────────────────

export async function runTurn(job: TurnJob, deps: EngineDeps): Promise<TurnResult> {
  const opts = engineOptions(deps);
  const lock = await deps.ports.lock.acquire(turnLockKey(job.instagramAccountId, job.participantId), opts.lockTtlMs);
  if (!lock) return { outcome: "locked_retry" };
  const renewal = keepLockAlive(lock, opts);
  try {
    return await executeTurn(job, deps, opts, renewal.isLost);
  } finally {
    renewal.stop();
    await lock.release().catch((error: unknown) => {
      console.error("[setter-v2] could not release the lock:", error instanceof Error ? error.message : error);
    });
  }
}

// ─── The turn ────────────────────────────────────────────────────────────────

/** Everything a turn knows once it has been loaded. */
interface TurnEnv {
  job: TurnJob;
  deps: EngineDeps;
  opts: EngineOptions;
  harness: EffectiveHarness;
  conversation: ConversationRecord;
  /** The stored state, or null for a conversation without one. */
  stored: ConversationState | null;
  state: ConversationState;
  thread: ThreadMessage[];
  now: Date;
  startedAtMs: number;
  waitMs: number;
  lessons: { orchestrator: string | null; writer: string | null };
  usage: UsageWithCost[];
  isLockLost: () => boolean;
}

interface Produced {
  decision: OrchestratorDecision;
  score: number | null;
  overrides: PolicyOverrideLike[];
  bubbles: string[];
  validation: ValidationResult;
  repaired: boolean;
  brief: WriterBrief | null;
  /** Set when the safety net, not the orchestrator, decided. */
  safety: string | null;
}

async function loadLessonBlocks(env: Pick<TurnEnv, "deps" | "job" | "opts">): Promise<TurnEnv["lessons"]> {
  const load = (target: "orchestrator" | "writer") => env.deps.ports.store.loadLessons(env.job.instagramAccountId, target).catch(() => []);
  const [orchestrator, writer] = await Promise.all([load("orchestrator"), load("writer")]);
  return { orchestrator: formatLessons(orchestrator, "orchestrator", env.opts), writer: formatLessons(writer, "writer", env.opts) };
}

/** In dry runs nothing is sent, so the thread lacks the setter's earlier drafts: put them back. */
async function withEarlierDrafts(thread: ThreadMessage[], conversation: ConversationRecord, deps: EngineDeps): Promise<ThreadMessage[]> {
  if (!deps.conversations.earlierDrafts) return thread;
  try {
    const extra = await deps.conversations.earlierDrafts(conversation.conversationId, conversation.createdAt, lastIncomingAt(thread));
    return extra.length ? [...thread, ...extra].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()) : thread;
  } catch {
    return thread;
  }
}

async function executeTurn(job: TurnJob, deps: EngineDeps, opts: EngineOptions, isLockLost: () => boolean): Promise<TurnResult> {
  const { store, channel, clock } = deps.ports;
  const startedAtMs = clock.now().getTime();

  const harness = await deps.harnessProvider.get(job.clientKey, job.accountUsername);
  const conversation = await deps.conversations.ensure({
    instagramAccountId: job.instagramAccountId,
    participantId: job.participantId,
    participantUsername: job.participantUsername,
    zernioConversationId: job.zernioConversationId ?? null,
  });
  if (await store.findTurn(conversation.conversationId, job.triggerMessageId, job.mode)) return { outcome: "duplicate" };

  const stored = await store.loadState(conversation.conversationId);
  const state = stored ?? initialConversationState(conversation.conversationId, engineKindFor(job.mode));
  const fetched = job.threadSnapshot ?? (await channel.fetchThread(job.instagramAccountId, job.participantId));
  const thread = job.mode === "DRY_RUN" ? await withEarlierDrafts(fetched, conversation, deps) : fetched;
  const now = clock.now();
  const lastInboundAt = lastIncomingAt(fetched);

  if (job.mode !== "SHADOW" && !insideMessagingWindow(lastInboundAt, now, opts.windowMarginMs / 60_000)) {
    return { outcome: "skipped", reason: "outside_24h_window" };
  }
  const waitMs =
    job.mode === "LIVE"
      ? humanizeDelayMs({
          now,
          runtime: harness.runtime,
          lastInboundAt,
          isFirstReply: stored === null || stored.turns === 0,
          random: deps.random,
          windowMarginMs: opts.windowMarginMs,
        })
      : 0;
  if (waitMs > opts.maxInlineWaitMs) return { outcome: "deferred", delayMs: waitMs };
  // Per-account send budget (lib/setter/pacing.ts): full now → come back later, before paying for the LLM.
  if (job.mode === "LIVE" && deps.pacer) {
    const pacedMs = await deps.pacer.waitBeforeReply(job.instagramAccountId, job.accountUsername, 2);
    if (pacedMs > 0) return { outcome: "deferred", delayMs: pacedMs };
  }

  const env: TurnEnv = {
    job,
    deps,
    opts,
    harness,
    conversation,
    stored,
    state,
    thread,
    now,
    startedAtMs,
    waitMs,
    lessons: await loadLessonBlocks({ deps, job, opts }),
    usage: [],
    isLockLost,
  };
  recordUsage(env.usage, job.preUsage ?? [], deps, harness);

  let produced: Produced;
  try {
    produced = await produceTurn(env);
  } catch (error) {
    return failTurn(env, error);
  }
  return finishTurn(env, produced);
}

// ─── Deciding and writing ────────────────────────────────────────────────────

async function produceTurn(env: TurnEnv): Promise<Produced> {
  const { deps, harness, state, thread, job } = env;
  const inboundText = pendingInboundText(thread);
  const safety = inboundText ? deps.detectSafety(inboundText, harness) : null;
  if (safety) return safetyTurn(env, safety);

  const retry = { delaysMs: env.opts.retryDelaysMs, sleep: (ms: number) => deps.ports.clock.sleep(ms) };
  const orchestrated = await deps.withRetry(
    () =>
      deps.orchestrator.run(
        { state, thread: windowThread(thread, harness), origin: job.origin, now: env.now, participantUsername: job.participantUsername },
        { harness, llm: deps.ports.llm, lessons: env.lessons.orchestrator, accountKey: job.accountUsername }
      ),
    retry
  );
  recordUsage(env.usage, orchestrated.usage, deps, harness);

  const policy = deps.applyPolicy({
    decision: orchestrated.output,
    state,
    harness,
    leadAskedForCall: leadAskedForCall(inboundText),
    takeover: isTakeover(state, thread),
  });
  const confirmed = confirmWaitlistContact(policy.decision, state, inboundText, deps.extractContact);
  if (confirmed.changed) policy.overrides.push({ code: "contact_confirmed_reply", detail: "Acaba de dar sus datos para la lista de espera: se le contesta confirmándolo (REPLY)." });
  const decision = normalizeFollowUp({
    decision: confirmed.decision,
    harness,
    thread,
    now: env.now,
    lastInboundAt: lastIncomingAt(thread),
    windowMarginMs: env.opts.windowMarginMs,
  });
  const base = { score: policy.score, overrides: policy.overrides, safety: null };

  // Silent hand-offs: nothing is written; only a crisis rule's help lines may go out (handoff-silence.ts).
  if (decision.nextAction === "HANDOFF") {
    const fixedHandoff = fixedHandoffMessage(decision, harness);
    const bubbles = fixedHandoff && harness.runtime.crisisReply !== "silent" ? deps.finalizeBubbles(handoffBubbles([fixedHandoff]), harness) : [];
    return { ...base, decision: { ...decision, brief: null }, bubbles, validation: OK, repaired: false, brief: null };
  }

  if (!needsWriting(decision)) {
    if (WRITING_ACTIONS.has(decision.nextAction)) {
      throw new TurnFailure("brief_missing", `La acción ${decision.nextAction} necesita un brief y no lo trae.`);
    }
    return { ...base, decision, bubbles: [], validation: OK, repaired: false, brief: decision.brief };
  }

  const written = await writeStage(
    {
      harness,
      state,
      decision,
      thread,
      now: env.now,
      lessons: env.lessons.writer,
      accountKey: job.accountUsername,
      resourceUrl: env.conversation.resourceUrl,
      trackingId: env.conversation.conversationId,
      retryDelaysMs: env.opts.retryDelaysMs,
      usage: env.usage,
    },
    deps
  );
  const common = { ...base, validation: written.validation, repaired: written.repaired, brief: written.decision.brief };

  if (job.mode === "LIVE" && written.blocked) {
    const codes = blockingViolations(written.validation).map((v) => v.code).join(", ");
    return { ...common, decision: handedOff(written.decision, `validator: ${codes}`), bubbles: [] };
  }
  if (job.mode === "LIVE" && written.bubbles.length === 0) {
    return { ...common, decision: handedOff(written.decision, "el redactor no escribió ningún mensaje"), bubbles: [] };
  }
  return { ...common, decision: written.decision, bubbles: written.bubbles };
}

function handedOff(decision: OrchestratorDecision, reason: string): OrchestratorDecision {
  return { ...decision, nextAction: "HANDOFF", reason, followUp: null, booking: null };
}

/** Crisis or minor: no LLM call, a forced hand-off, and the harness's own text when it has one. */
function safetyTurn(env: TurnEnv, safety: { kind: "crisis" | "minor"; matched: string }): Produced {
  const { deps, harness, state } = env;
  const decision = buildForcedDecision({
    state,
    action: "HANDOFF",
    flag: safety.kind === "minor" ? "menor" : "crisis",
    reason: `seguridad: ${safety.kind}`,
    phaseReason: `Red de seguridad (${safety.kind}): «${safety.matched}»`,
  });
  // Minor: silent. Crisis: the help lines only, without promises (handoff-silence.ts).
  // A client may ask for silence (runtime.crisisReply "silent"): the owner is alerted and answers in person.
  const text = safety.kind === "crisis" && harness.runtime.crisisReply !== "silent" ? deps.safetyText(safety.kind, harness) : null;
  const bubbles = text ? deps.finalizeBubbles(handoffBubbles([text]), harness, { resourceUrl: null }) : [];
  const score = deps.computeScore(breakdownEntries(state), harness) ?? state.score;
  return { decision, score, overrides: [], bubbles, validation: OK, repaired: false, brief: null, safety: safety.kind };
}

// ─── Failure ─────────────────────────────────────────────────────────────────

/** Transient errors go back to the queue; anything else (or the last attempt) ends in a hand-off. */
/**
 * Last "the setter could not answer" alert per account (ms), so an outage sends one alert
 * an hour, not one per message. Kept per alerts port: one in production, a new one per test.
 */
const lastFailureAlertAt = new WeakMap<object, Map<string, number>>();
const FAILURE_ALERT_EVERY_MS = 60 * 60 * 1000;

/**
 * The turn could not be produced (the model failed even after the retries, or its
 * decision made no sense). Since 16/12/2026 (decision of Delfín, no Claude fallback)
 * the conversation is NOT handed to the owner: it stays ACTIVE, so the setter
 * answers again with the person's next message, and the reviewer (Delfín) gets
 * one alert an hour per account to fix the cause (key, credit, provider).
 */
async function failTurn(env: TurnEnv, error: unknown): Promise<TurnResult> {
  const { deps, job, harness, state } = env;
  const transient = deps.isTransientError(error);
  if (transient && !job.finalAttempt) throw error;

  const message = error instanceof Error ? error.message : String(error);
  const reason = error instanceof TurnFailure ? "no he sabido qué contestar" : "error técnico";
  const decision = buildForcedDecision({ state, action: "NO_REPLY", flag: "", reason, phaseReason: reason });
  const turn = buildTurnRecord({
    job,
    conversationId: env.conversation.conversationId,
    harness,
    stateBefore: state,
    stateAfter: null,
    decision,
    brief: null,
    bubbles: [],
    validation: OK,
    repaired: false,
    outcome: "ERROR",
    error: message.slice(0, 500),
    latencyMs: deps.ports.clock.now().getTime() - env.startedAtMs,
  });
  // legacy: null = the SetterConversation row is not touched: it stays ACTIVE.
  const saved = await deps.ports.store.saveTurnTx({ turn, usage: env.usage, state: null, expectedStateVersion: null, legacy: null, crmEvents: [] });
  if (!saved.ok) return { outcome: "duplicate" };
  console.error(`[setter-v2] ${job.accountUsername ?? job.instagramAccountId}: no se ha podido contestar (${reason}): ${message.slice(0, 300)}`);
  if (job.mode !== "SHADOW") await alertFailure(env, reason, message);
  return { outcome: "completed", turnOutcome: "ERROR", turnId: saved.turnId, action: "NO_REPLY", bubbles: [], outboxIds: [], followUpAt: null };
}

async function alertFailure(env: TurnEnv, reason: string, message: string): Promise<void> {
  const { deps, job } = env;
  const nowMs = deps.ports.clock.now().getTime();
  let sent = lastFailureAlertAt.get(deps.ports.alerts);
  if (!sent) lastFailureAlertAt.set(deps.ports.alerts, (sent = new Map()));
  const last = sent.get(job.instagramAccountId);
  if (last !== undefined && nowMs - last < FAILURE_ALERT_EVERY_MS) return;
  sent.set(job.instagramAccountId, nowMs);
  const account = job.accountUsername ?? "la cuenta";
  try {
    await deps.ports.alerts.notifyReviewer(job.instagramAccountId, {
      subject: `Setter de ${account}: no ha podido contestar`,
      text:
        `El setter de ${account} no ha podido contestar un mensaje (${reason}). ` +
        `La conversación sigue activa: el setter la retoma con el siguiente mensaje de esa persona. ` +
        `Si el fallo es del modelo (clave, saldo o proveedor de OpenRouter), arréglalo cuanto antes. ` +
        `No se repite este aviso para esta cuenta durante una hora.`,
      details: [`Error: ${message.slice(0, 300)}`],
      links: [{ label: "Abrir el chat", url: deps.links.dm(env.conversation.participantUsername) }],
      urgent: true,
    });
  } catch (e) {
    console.error("[setter-v2] no se pudo enviar el aviso de fallo:", e instanceof Error ? e.message : e);
  }
}

// ─── Effects and persistence ─────────────────────────────────────────────────

function crmItems(env: TurnEnv, next: ConversationState | null, stageAfter: string, crmAllowed: boolean): CrmOutboxItem[] {
  const { deps, harness, job, conversation } = env;
  if (!next || !crmAllowed || job.mode !== "LIVE" || !harness.crm.enabled) return [];
  const events = deps.diffCrmEvents(env.stored, next, {
    stageBefore: conversation.stage,
    stageAfter,
    client: harness.client.key,
    account: job.accountUsername,
    participantId: job.participantId,
    username: job.participantUsername,
    now: env.now,
    newId: deps.newId ?? randomUUID,
    threshold: harness.scoring.bookingThreshold,
    enabledEvents: harness.crm.events,
  });
  const policy = { allow: harness.crm.fieldPolicy.allow, categories: harness.crm.fieldPolicy.categories, deny: harness.crm.fieldPolicy.deny };
  return events
    .filter((e) => harness.crm.events.includes(e.type))
    .map((e) => deps.projectEvent(e, policy))
    .map((event) => ({ event, dedupeKey: `${conversation.conversationId}:${event.type}:${job.triggerMessageId}` }));
}

/** What the reducer needs besides the decision: the contact the lead wrote this turn and the CRM category whitelist. */
function reduceExtras(env: TurnEnv, produced: Produced) {
  const { deps, harness, thread } = env;
  const flags = produced.decision.sensitiveFlags;
  // A minor or a crisis never leaves a contact behind, whatever she wrote.
  const skipContact = produced.safety !== null || flags.includes("menor") || flags.includes("crisis");
  const contact = !skipContact && deps.extractContact ? deps.extractContact(pendingInboundText(thread)) : undefined;
  return { ...(contact ? { contact } : {}), allowedCategories: harness.crm.fieldPolicy.categories };
}

async function finishTurn(env: TurnEnv, produced: Produced): Promise<TurnResult> {
  const { deps, job, harness, conversation } = env;
  const { store, clock } = deps.ports;
  const { decision } = produced;

  const elapsed = clock.now().getTime() - env.startedAtMs;
  const effects = await deliverTurn(
    {
      mode: job.mode,
      job,
      harness,
      decision,
      bubbles: produced.bubbles,
      thread: env.thread,
      conversation,
      now: env.now,
      waitMs: Math.max(0, env.waitMs - elapsed),
      isLockLost: env.isLockLost,
    },
    deps
  );

  const finishedAt = clock.now();
  const sentBubbles = job.mode === "LIVE" ? effects.sent.map((s) => s.text) : produced.bubbles;
  const advance = !(effects.ownerTookOver && effects.sent.length === 0);
  const legacy = legacyPatchFor({
    mode: job.mode,
    decision,
    outcome: effects.outcome,
    sent: effects.sent,
    handoffReason: effects.handoffReason,
    harness,
    lastInbound: lastIncomingMessage(env.thread),
    now: finishedAt,
    stageMoves: deps.stageMovesFor(decision),
  });
  const turn = buildTurnRecord({
    job,
    conversationId: conversation.conversationId,
    harness,
    stateBefore: env.state,
    stateAfter: null,
    decision: { ...decision, policyOverrides: produced.overrides, ...(produced.safety ? { safetyNet: produced.safety } : {}) },
    brief: produced.brief,
    bubbles: sentBubbles,
    validation: produced.validation,
    repaired: produced.repaired,
    outcome: effects.outcome,
    error: null,
    latencyMs: finishedAt.getTime() - env.startedAtMs,
  });

  const settings = job.mode === "LIVE" ? await store.loadAccountSettings(job.instagramAccountId).catch(() => null) : null;
  const crmAllowed = settings?.crmEnabled === true;
  const build = (next: ConversationState | null, expected: number | null): SaveTurnInput => ({
    turn: { ...turn, phaseAfter: (next ?? env.state).phase, scoreAfter: (next ?? env.state).score },
    usage: env.usage,
    state: next,
    expectedStateVersion: expected,
    legacy,
    crmEvents: crmItems(env, next, legacy?.stage ?? conversation.stage, crmAllowed),
  });

  const extras = reduceExtras(env, produced);
  const next = advance ? deps.reduceState(env.state, decision, produced.score, finishedAt, extras) : null;
  let saved: SaveTurnResult = await store.saveTurnTx(build(next, env.stored ? env.stored.version : null));
  if (!saved.ok && saved.reason === "state_conflict" && advance) {
    // Someone else wrote the state while this turn ran (the lock covers turns, not admin edits): rebase once.
    const fresh = await store.loadState(conversation.conversationId);
    const rebased = deps.reduceState(fresh ?? env.state, decision, produced.score, finishedAt, extras);
    saved = await store.saveTurnTx(build(rebased, fresh ? fresh.version : null));
  }
  if (!saved.ok) {
    if (saved.reason === "duplicate_turn") return { outcome: "duplicate" };
    throw new Error("setter v2: the conversation state changed while the turn ran");
  }

  const followUpAt = job.mode === "LIVE" ? await syncFollowUp(env, decision, effects.outcome, finishedAt) : null;
  return {
    outcome: "completed",
    turnOutcome: effects.outcome,
    turnId: saved.turnId,
    action: decision.nextAction,
    bubbles: sentBubbles,
    outboxIds: saved.outboxIds,
    followUpAt,
  };
}

const NO_FOLLOW_UP_OUTCOMES: ReadonlySet<string> = new Set(["HANDOFF", "CLOSED", "OWNER_TOOK_OVER", "BLOCKED", "ERROR"]);

/** Schedules the follow-up the decision asked for, or cancels the pending one (the person wrote again). */
async function syncFollowUp(env: TurnEnv, decision: OrchestratorDecision, outcome: string, now: Date): Promise<Date | null> {
  const { deps, job, conversation } = env;
  const target = { conversationId: conversation.conversationId, instagramAccountId: job.instagramAccountId, instagramId: job.instagramId, participantId: job.participantId };
  try {
    if (decision.followUp && !NO_FOLLOW_UP_OUTCOMES.has(outcome)) {
      return await scheduleFollowUp({ ...target, afterHours: decision.followUp.afterHours, now }, deps);
    }
    await cancelFollowUp(conversation.conversationId, deps);
  } catch (error) {
    // The turn is saved and sent: a queue hiccup must not fail it.
    console.error("[setter-v2] follow-up scheduling failed:", error instanceof Error ? error.message : error);
  }
  return null;
}

// ─── Reply job (the legacy gate, for conversations on V2) ────────────────────

export interface ReplyJobInput {
  /** InstagramAccount.id. */
  accountConnectionId: string;
  /** The Instagram-side account id. */
  instagramId: string;
  participantId: string;
  participantUsername?: string;
  zernioConversationId: string;
  jobId: string;
  finalAttempt: boolean;
  account: { username: string; clientKey: string };
}

export type ReplyJobResult =
  | TurnResult
  | { outcome: "ignored"; reason: string }
  | { outcome: "takeover" }
  | { outcome: "handoff"; reason: string };

/**
 * What the legacy worker does before it answers (decide(): template, debounce, owner
 * take-over, attachments only), then one v2 turn. Used by the integrator's `processReply`
 * for conversations the router sends to V2.
 */
/** Origin the orchestrator reads for a thread taken back after the interest check. */
export const REOPENED_ORIGIN = "contact (vuelve a escribir tras mucho tiempo; la cuenta habló con ella a mano antes)";

export async function runReplyJob(input: ReplyJobInput, deps: EngineDeps): Promise<ReplyJobResult> {
  const { channel, clock } = deps.ports;
  const harness = await deps.harnessProvider.get(input.account.clientKey, input.account.username);
  const record = await deps.conversations.find(input.accountConnectionId, input.participantId);
  const fetched = await channel.fetchThread(input.accountConnectionId, input.participantId);
  const dryRun = harness.runtime.dryRun;
  // In dry run a campaign's fixed follow-up still goes out; draft as if it had not.
  const thread = dryRun && record?.sourceAutomationId ? withoutTrailingAutomated(fetched) : fetched;
  const verdict = decide({
    state: record,
    thread,
    templatePhrase: harness.runtime.templatePhrase ?? "",
    templateIncludesAutomated: harness.runtime.templateIncludesAutomated ?? false,
    takeNewConversations: harness.runtime.takeNewConversations,
    reopenOwnerThreadsAfterDays: harness.runtime.reopenOwnerThreadsAfterDays ?? null,
    now: clock.now(),
    debounceMs: harness.runtime.debounceMs,
  });

  if (verdict.action === "ignore" || verdict.action === "wait") return { outcome: "ignored", reason: verdict.reason };
  if (verdict.action === "takeover") {
    if (!record) return { outcome: "ignored", reason: "takeover_without_conversation" };
    await deps.conversations.markStatus(record.conversationId, "OWNER_TOOK_OVER", verdict.reason);
    await deps.followUpQueue.cancel(followUpJobId(record.conversationId));
    return { outcome: "takeover" };
  }
  const last = lastIncomingMessage(thread);
  if (!last) return { outcome: "ignored", reason: "no_incoming_message" };
  const username = input.participantUsername ?? record?.participantUsername ?? null;

  if (verdict.action === "handoff") {
    const conversation = await deps.conversations.ensure({
      instagramAccountId: input.accountConnectionId,
      participantId: input.participantId,
      participantUsername: username,
      zernioConversationId: input.zernioConversationId,
    });
    if (!dryRun) await deps.conversations.markStatus(conversation.conversationId, "HANDED_OFF", verdict.reason);
    const who = username ? `@${username}` : "alguien";
    const notify = dryRun ? deps.ports.alerts.notifyReviewer : deps.ports.alerts.notifyOwner;
    await notify(input.accountConnectionId, {
      subject: `${dryRun ? "[PRUEBA] " : ""}Setter: ${who} necesita atención`,
      text: `${dryRun ? "[PRUEBA] " : ""}Setter: ${who} necesita que le atiendas tú. Motivo: ${verdict.reason === "audio" ? "te ha mandado un audio y no lo puedo escuchar" : "ha mandado un audio o una foto"}.`,
      links: [{ label: "Abrir el DM", url: deps.links.dm(username) }],
    });
    return { outcome: "handoff", reason: verdict.reason };
  }

  let preUsage: LlmUsage[] | undefined;
  if (verdict.action === "reply" && verdict.screen) {
    // The account talked to her by hand long ago: take it only if she comes back interested.
    const who = username ? `@${username}` : "alguien";
    if (!deps.screenInterest) return { outcome: "ignored", reason: "owner_typed_before" };
    let screened: Awaited<ReturnType<NonNullable<EngineDeps["screenInterest"]>>>;
    try {
      screened = await deps.screenInterest({ harness, thread, accountKey: input.account.username });
    } catch (error) {
      console.warn(`[setter-v2] ${who}: no se pudo comprobar el interés, se queda para la cuenta (${error instanceof Error ? error.message : error})`);
      return { outcome: "ignored", reason: "owner_thread_screen_failed" };
    }
    const cost = screened.usage.reduce((sum, u) => sum + deps.estimateCostMicroUsd(u, harness), 0);
    console.log(`[setter-v2] ${who}: conversación antigua de la cuenta, ${screened.interested ? "con interés: la coge el setter" : "sin interés: se queda para la cuenta"} (${(cost / 1e6).toFixed(5)} $)`);
    if (!screened.interested) return { outcome: "ignored", reason: "owner_thread_no_interest" };
    preUsage = screened.usage;
  }

  const origin = verdict.origin === "contact" ? (preUsage ? REOPENED_ORIGIN : "contact") : record?.sourceAutomationId ? "campaign" : "template";
  return runTurn(
    {
      instagramAccountId: input.accountConnectionId,
      instagramId: input.instagramId,
      accountUsername: input.account.username,
      clientKey: input.account.clientKey,
      participantId: input.participantId,
      participantUsername: username,
      zernioConversationId: input.zernioConversationId,
      triggerMessageId: last.id,
      jobId: input.jobId,
      mode: dryRun ? "DRY_RUN" : "LIVE",
      origin,
      finalAttempt: input.finalAttempt,
      threadSnapshot: thread,
      preUsage,
    },
    deps
  );
}
