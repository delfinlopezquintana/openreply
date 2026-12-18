/**
 * Setter v2 engine — dependency contract (workstream 4).
 *
 * `runTurn` never imports the core (policy, state, validators), the agents, the
 * CRM or the harness loader directly: it receives all of them through
 * `EngineDeps`, whose function types mirror the binding API of the shared brief.
 * `engine/wire.ts` (written by the integrator) builds the real `EngineDeps`;
 * the tests pass small fakes. Only contract files (core/types, harness/schema,
 * ports/*, agents/types) and legacy pure modules are imported here.
 */

import type { SetterReply } from "../brain";
import type {
  ConversationState,
  CrmEvent,
  LlmUsage,
  NextAction,
  OrchestratorDecision,
  RunMode,
  ScoreEntry,
  ValidationResult,
  Violation,
  WriterBrief,
  WriterOutput,
} from "../core/types";
import type { Specialist, SpecialistCtx, WriterInput } from "../agents/types";
import type { EffectiveHarness } from "../harness/schema";
import type { CalendarPort, Ports, SetterStageName } from "../ports";
import type { ThreadMessage } from "../thread";

// ─── Types the pipeline needs from modules it must not import ────────────────

/** Same shape as `OrchestratorInput` in agents/orchestrator/prompt.ts (WS3). */
export interface OrchestratorInputLike {
  state: ConversationState;
  thread: ThreadMessage[];
  origin: string | null;
  now: Date;
  participantUsername: string | null;
}

/** Same shape as `ValidatorCtx` in core/validators (WS2). */
export interface ValidatorCtxLike {
  harness: EffectiveHarness;
  brief: WriterBrief;
  confirmedName: string | null;
  lastOutgoingAt: Date | null;
  now: Date;
  ownerName: string;
  /** Questions the account already asked in this conversation. */
  previousQuestions?: string[];
  /** The account's earlier messages and the person's pending text (echo checks). */
  previousOutgoing?: string[];
  lastInbound?: string;
}

export interface PolicyOverrideLike {
  code: string;
  detail: string;
}

/** Same shape as `CrmDiffContext` in crm/events.ts (WS5). */
export interface CrmDiffContextLike {
  stageBefore: string | null;
  stageAfter: string | null;
  client: string;
  account: string;
  participantId: string;
  username: string | null;
  now: Date;
  newId: () => string;
  threshold?: number;
  enabledEvents?: readonly string[];
}

export interface CrmProjectionPolicyLike {
  allow: string[];
  categories: Record<string, string[]>;
  deny: string[];
}

export interface RetryOptionsLike {
  delaysMs: number[];
  sleep: (ms: number) => Promise<void>;
}

/** Legacy reviewer shape (brain.ts SetterReply). */
export type LegacyReplyLike = SetterReply;

// ─── Engine-owned ports (things the base Ports do not cover) ─────────────────

/** The legacy SetterConversation row, as far as the engine needs it. */
export interface ConversationRecord {
  /** SetterConversation.id: the key of v2 state, turns and outbox rows. */
  conversationId: string;
  /** InstagramAccount.id. */
  instagramAccountId: string;
  participantId: string;
  participantUsername: string | null;
  /** True when this call created the row. */
  created: boolean;
  status: "ACTIVE" | "HANDED_OFF" | "OWNER_TOOK_OVER" | "CLOSED";
  stage: SetterStageName;
  createdAt: Date;
  zernioConversationId: string | null;
  sourceAutomationId: string | null;
  sentMessageIds: string[];
  sentTexts: string[];
  /** The link a campaign promised for this conversation, when the adapter can tell. */
  resourceUrl: string | null;
}

export interface EnsureConversationInput {
  instagramAccountId: string;
  participantId: string;
  participantUsername: string | null;
  zernioConversationId: string | null;
}

/** Access to the legacy SetterConversation row (one row per conversation, shared with the legacy engine). */
export interface ConversationDirectory {
  find(instagramAccountId: string, participantId: string): Promise<ConversationRecord | null>;
  /** Finds or creates the row. */
  ensure(input: EnsureConversationInput): Promise<ConversationRecord>;
  findById(conversationId: string): Promise<ConversationRecord | null>;
  /** Sets the row status (OWNER_TOOK_OVER when the owner typed by hand, HANDED_OFF, CLOSED). */
  markStatus(conversationId: string, status: ConversationRecord["status"], reason: string): Promise<void>;
  /** Instagram username and Instagram-side id of an InstagramAccount.id. */
  accountInfo(instagramAccountId: string): Promise<{ username: string; instagramId: string } | null>;
  /**
   * Dry run only: the drafts of earlier turns, as outgoing thread messages (marked sentVia "draft"),
   * so the setter carries on from them. Optional.
   */
  earlierDrafts?(conversationId: string, since: Date, beforeInboundAt: Date | null): Promise<ThreadMessage[]>;
}

/** Payload of the setter-followup queue job (same as SetterFollowupJob in queue/client.ts). */
export interface FollowUpQueueJob {
  /** InstagramAccount.id. */
  accountConnectionId: string;
  /** The Instagram-side account id (what the queue jobs call instagramAccountId). */
  instagramAccountId: string;
  conversationId: string;
  participantId: string;
}

/** Delayed jobs for the scheduled follow-up (BullMQ in production). */
export interface FollowUpQueue {
  /** Replaces any pending job with the same id. */
  enqueue(job: FollowUpQueueJob, delayMs: number, jobId: string): Promise<void>;
  /** Removes the pending job, if any. */
  cancel(jobId: string): Promise<void>;
}

/** Records a dry-run draft where the reviewer's page reads it (legacy SetterEvent DRAFT). Returns the event id. */
export interface DraftRecorder {
  record(input: {
    conversationId: string;
    instagramAccountId: string;
    participantId: string;
    reply: LegacyReplyLike;
    /** The newest messages of the person, for the reviewer's page. */
    context: string[];
  }): Promise<string | null>;
}

/** Links for owner/reviewer notifications (signed in production). Null when no public address is configured. */
export interface SetterLinks {
  dm(username: string | null): string;
  call(conversationId: string): string | null;
  review(eventId: string): string | null;
  lessons(instagramAccountId: string): string | null;
}

// ─── Options ─────────────────────────────────────────────────────────────────

export interface EngineOptions {
  lockTtlMs: number;
  renewEveryMs: number;
  /** Retries of an LLM call on transient errors (waits in ms). */
  retryDelaysMs: number[];
  /**
   * A reply that would have to wait longer than this (business hours) is not
   * slept inside the job: the turn comes back as "deferred" and the caller re-queues it.
   */
  maxInlineWaitMs: number;
  maxLessonRules: number;
  maxLessonExamples: number;
  /** Margin before Meta's 24 h window closes. */
  windowMarginMs: number;
}

export const DEFAULT_ENGINE_OPTIONS: EngineOptions = {
  lockTtlMs: 120_000,
  renewEveryMs: 30_000,
  retryDelaysMs: [1_000, 4_000],
  maxInlineWaitMs: 120_000,
  maxLessonRules: 40,
  maxLessonExamples: 10,
  windowMarginMs: 30 * 60_000,
};

// ─── EngineDeps ──────────────────────────────────────────────────────────────

export interface EngineDeps {
  ports: Ports;
  conversations: ConversationDirectory;
  followUpQueue: FollowUpQueue;
  drafts: DraftRecorder;
  links: SetterLinks;
  /**
   * Calendar bound to a harness (its links). The CalendarPort itself knows no harness, so the
   * wiring builds one per client; without it `ports.calendar` is used.
   */
  calendarFor?: (harness: EffectiveHarness) => CalendarPort;
  options?: Partial<EngineOptions>;
  /** Random source (0..1) for jitter; defaults to Math.random. */
  random?: () => number;
  /** RFC-4122 UUID generator for CRM events; defaults to crypto.randomUUID. */
  newId?: () => string;
  /** Per-account send budget (lib/setter/pacing.ts). Optional: without it nothing is paced here. */
  pacer?: { waitBeforeReply(accountKey: string, username: string | null, expectedMessages: number): Promise<number> };

  // WS1 — harness
  harnessProvider: { get(clientKey: string, username?: string): Promise<EffectiveHarness> };

  // WS2 — core
  applyPolicy(input: {
    decision: OrchestratorDecision;
    state: ConversationState;
    harness: EffectiveHarness;
    leadAskedForCall: boolean;
    takeover?: boolean;
  }): { decision: OrchestratorDecision; score: number | null; overrides: PolicyOverrideLike[] };
  reduceState(
    prev: ConversationState,
    decision: OrchestratorDecision,
    score: number | null,
    now: Date,
    extras?: { contact?: { email?: string; phone?: string }; allowedCategories?: Record<string, string[]> }
  ): ConversationState;
  /** E-mail / phone the lead wrote (core/contact.ts). Absent = nothing is extracted. */
  extractContact?(text: string): { email?: string; phone?: string };
  computeScore(breakdown: ScoreEntry[], harness: EffectiveHarness): number | null;
  validateBubbles(bubbles: string[], ctx: ValidatorCtxLike): ValidationResult;
  sanitizeBubbles(bubbles: string[], ctx: ValidatorCtxLike): string[];
  detectSafety(text: string, harness: EffectiveHarness): { kind: "crisis" | "minor"; matched: string } | null;
  safetyText(kind: "crisis" | "minor", harness: EffectiveHarness): string | null;
  stageMovesFor(decision: OrchestratorDecision): SetterStageName[];
  toLegacyReply(decision: OrchestratorDecision, bubbles: string[]): LegacyReplyLike;
  finalizeBubbles(bubbles: string[], harness: EffectiveHarness, opts?: { resourceUrl?: string | null; trackingId?: string | null }): string[];

  // WS3 — agents and LLM helpers
  orchestrator: Specialist<OrchestratorInputLike, OrchestratorDecision>;
  /** The writer registered under `id` (the default writer when null or unknown). */
  getWriter(id: string | null): Specialist<WriterInput, WriterOutput>;
  /**
   * Interest check for a thread the account typed in long ago (decide() flags it `screen`).
   * Absent: such threads stay with the owner (owner_typed_before).
   */
  screenInterest?(input: { harness: EffectiveHarness; thread: ThreadMessage[]; accountKey: string }): Promise<{ interested: boolean; reason: string; usage: LlmUsage[] }>;
  repairWriterOutput(
    input: WriterInput,
    previous: WriterOutput,
    violations: Violation[],
    ctx: SpecialistCtx
  ): Promise<{ output: WriterOutput; usage: LlmUsage[] }>;
  estimateCostMicroUsd(usage: LlmUsage, harness: EffectiveHarness): number;
  withRetry<T>(fn: () => Promise<T>, opts: RetryOptionsLike): Promise<T>;
  isTransientError(error: unknown): boolean;

  // WS5 — CRM
  diffCrmEvents(prev: ConversationState | null, next: ConversationState, ctx: CrmDiffContextLike): CrmEvent[];
  projectEvent(event: CrmEvent, policy: CrmProjectionPolicyLike): CrmEvent;
}

export function engineOptions(deps: Pick<EngineDeps, "options">): EngineOptions {
  return { ...DEFAULT_ENGINE_OPTIONS, ...(deps.options ?? {}) };
}

// ─── Turn job and result ─────────────────────────────────────────────────────

export interface TurnJob {
  /** InstagramAccount.id. */
  instagramAccountId: string;
  /** The Instagram-side account id (for queue jobs). */
  instagramId: string;
  /** Instagram username (logs, harness lookup, CRM `account`). */
  accountUsername: string;
  clientKey: string;
  participantId: string;
  participantUsername: string | null;
  zernioConversationId?: string | null;
  /** Message id of the incoming message that triggers the turn (idempotency key with mode). */
  triggerMessageId: string;
  /** Queue job id: part of the send idempotency key. */
  jobId: string;
  mode: RunMode;
  /** How the conversation reached the setter ("contact", "template", campaign keywords…), for the orchestrator. */
  origin: string | null;
  /** True on the last BullMQ attempt: a transient error then ends in a hand-off instead of a retry. */
  finalAttempt?: boolean;
  /** Thread the turn runs on; without it the channel is asked. */
  threadSnapshot?: ThreadMessage[];
  /** LLM calls made before the turn for it (the interest check): saved with the turn. */
  preUsage?: LlmUsage[];
}

export type TurnOutcomeName =
  | "SENT"
  | "DRAFTED"
  | "HANDOFF"
  | "NO_REPLY"
  | "CLOSED"
  | "BOOKING_REQUESTED"
  | "FOLLOWUP_SCHEDULED"
  | "SHADOWED"
  | "OWNER_TOOK_OVER"
  | "BLOCKED"
  | "ERROR";

export type TurnResult =
  /** Someone else is working on this conversation: re-queue the job with a delay. */
  | { outcome: "locked_retry" }
  /** The turn was already processed (same trigger and mode). */
  | { outcome: "duplicate" }
  /** The reply must wait (business hours): re-queue the job after `delayMs`. */
  | { outcome: "deferred"; delayMs: number }
  /** Nothing to do (e.g. outside Meta's 24 h window). */
  | { outcome: "skipped"; reason: string }
  | {
      outcome: "completed";
      turnOutcome: TurnOutcomeName;
      turnId: string | null;
      action: NextAction | null;
      bubbles: string[];
      /** SetterCrmOutbox ids created: enqueue a setter-crm job for each. */
      outboxIds: string[];
      followUpAt: Date | null;
    };

/** Usage row with its cost already computed (the store reads `costMicroUsd` when present). */
export type UsageWithCost = LlmUsage & { costMicroUsd?: number };
