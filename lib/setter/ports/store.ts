import type { ConversationState, CrmEvent, LlmUsage, RunMode, TurnRecord } from "../core/types";

/** Lessons the reviewer taught the setter (SetterLesson). */
export interface LessonRow {
  id: string;
  kind: "RULE" | "EXAMPLE" | string;
  text: string;
  reply: string | null;
  /** "orchestrator" | "writer" | null (= both). */
  target: string | null;
  priority: number;
}

/** SetterAccountSettings row. */
export interface AccountSettingsRow {
  instagramAccountId: string;
  clientKey: string;
  engine: "LEGACY" | "SHADOW" | "V2";
  pinnedHarnessVersion: number | null;
  crmEnabled: boolean;
  canaryNewConversations: boolean;
  /** When the canary started; conversations created since then are "new". Null = only conversations without a row are new. */
  canarySince?: Date | null;
}

/** SetterHarnessVersion row; `content` is a HarnessLayer (unvalidated JSON). */
export interface HarnessVersionRow {
  clientKey: string;
  version: number;
  hash: string;
  content: unknown;
  active: boolean;
  createdAt: Date;
}

export type SetterStageName = "OPEN" | "LINK_SENT" | "SLOT_REQUESTED" | "CALL_BOOKED" | "HANDED_OFF" | "CLOSED";
export type SetterStatusName = "ACTIVE" | "HANDED_OFF" | "OWNER_TOOK_OVER" | "CLOSED";

/**
 * Columns of the legacy SetterConversation row that v2 keeps in sync so the
 * existing admin pages, funnel reports and the reviewer links keep working.
 * Only the fields present are written.
 */
export interface LegacyConversationPatch {
  stage?: SetterStageName;
  /** Also writes a SetterStageChange row when the stage changes. */
  stageReason?: string;
  status?: SetterStatusName;
  statusReason?: string | null;
  /** SetterConversation.phase (free text in legacy). */
  phase?: string | null;
  /** SetterConversation.program: the offer id, or "no_encaja". */
  program?: string | null;
  linkSent?: boolean;
  /** Increment turns by this (usually 1). */
  turnsIncrement?: number;
  lastIncomingAt?: Date | null;
  lastReplyAt?: Date | null;
  reminderSentAt?: Date | null;
  /** Appended to sentMessageIds / sentTexts (so the owner's own messages can be told apart). */
  appendSentMessageIds?: string[];
  appendSentTexts?: string[];
}

/** One row to enqueue in SetterCrmOutbox inside the turn transaction. */
export interface CrmOutboxItem {
  event: CrmEvent;
  /** Unique: the same event is never queued twice (e.g. `${conversationId}:${type}:${triggerMessageId}`). */
  dedupeKey: string;
}

export interface SaveTurnInput {
  turn: TurnRecord;
  usage: LlmUsage[];
  /**
   * New conversation state, or null to leave it untouched (SHADOW/DRY_RUN
   * turns normally do not advance live state: the caller decides).
   */
  state: ConversationState | null;
  /** Version the caller read; null = the state row must not exist yet. Ignored when state is null. */
  expectedStateVersion: number | null;
  /** null = do not touch the legacy row (shadow runs). */
  legacy: LegacyConversationPatch | null;
  crmEvents: CrmOutboxItem[];
}

export type SaveTurnResult =
  | {
      ok: true;
      turnId: string;
      /** The saved state with its new version (null when state was not written). */
      state: ConversationState | null;
      /** SetterCrmOutbox ids created (to enqueue setter-crm jobs after commit). */
      outboxIds: string[];
    }
  | { ok: false; reason: "duplicate_turn" | "state_conflict" };

export interface SaveStateResult {
  ok: boolean;
  /** The state as stored, with its new version, when ok. */
  state?: ConversationState;
}

export interface StorePort {
  /** null when the conversation has no v2 state yet. */
  loadState(conversationId: string): Promise<ConversationState | null>;
  /**
   * Optimistic write: succeeds only if the stored version equals
   * `expectedVersion` (null = must not exist). Stores version + 1.
   */
  saveState(state: ConversationState, expectedVersion: number | null): Promise<SaveStateResult>;
  /** Idempotency check: the turn already recorded for this trigger and mode, if any. */
  findTurn(conversationId: string, triggerMessageId: string, mode: RunMode): Promise<TurnRecord | null>;
  /**
   * One transaction: turn row (unique on conversationId+triggerMessageId+mode),
   * LLM usage rows (cost computed by the adapter), state (optimistic), legacy
   * columns, CRM outbox rows.
   */
  saveTurnTx(input: SaveTurnInput): Promise<SaveTurnResult>;
  /** Active lessons of the account for one agent (target null = both), by priority desc then oldest first. */
  loadLessons(accountId: string, target: "orchestrator" | "writer" | null): Promise<LessonRow[]>;
  loadAccountSettings(instagramAccountId: string): Promise<AccountSettingsRow | null>;
  /** The active published version of the client's harness, or null. */
  loadActiveHarnessVersion(clientKey: string): Promise<HarnessVersionRow | null>;
  /** A specific published version (for SetterAccountSettings.pinnedHarnessVersion). */
  loadHarnessVersion(clientKey: string, version: number): Promise<HarnessVersionRow | null>;
}
