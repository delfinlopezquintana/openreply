/**
 * Setter v2 — in-memory fakes for the store and the engine-owned ports around it
 * (conversation directory, follow-up queue, draft recorder, links). Same semantics as the
 * Prisma store: optimistic state version, unique turn per (conversation, trigger, mode),
 * outbox dedupe by key, one atomic save.
 */

import type { ConversationState, TurnRecord, RunMode } from "../../core/types";
import type { ConversationDirectory, ConversationRecord, DraftRecorder, FollowUpQueue, FollowUpQueueJob, SetterLinks } from "../../engine/deps";
import type {
  AccountSettingsRow,
  CrmOutboxItem,
  HarnessVersionRow,
  LegacyConversationPatch,
  LessonRow,
  SaveTurnInput,
  SaveTurnResult,
  StorePort,
} from "../../ports/store";
import type { ThreadMessage } from "../../thread";

export interface SavedTurn {
  id: string;
  record: TurnRecord;
  usage: SaveTurnInput["usage"];
  legacy: LegacyConversationPatch | null;
}

export interface FakeStore extends StorePort {
  states: Map<string, ConversationState>;
  turns: SavedTurn[];
  outbox: Array<CrmOutboxItem & { id: string }>;
  legacyPatches: Array<{ conversationId: string; patch: LegacyConversationPatch }>;
  lessons: LessonRow[];
  settings: Map<string, AccountSettingsRow>;
  /** Number of times saveTurnTx was called. */
  saveCalls: number;
  /** Make the next saveTurnTx report a state conflict. */
  conflictNext: number;
}

export function createFakeStore(): FakeStore {
  const turnKey = (c: string, t: string, m: RunMode) => `${c}|${t}|${m}`;
  let seq = 0;
  const store: FakeStore = {
    states: new Map(),
    turns: [],
    outbox: [],
    legacyPatches: [],
    lessons: [],
    settings: new Map(),
    saveCalls: 0,
    conflictNext: 0,
    async loadState(conversationId) {
      const s = store.states.get(conversationId);
      return s ? structuredClone(s) : null;
    },
    async saveState(state, expectedVersion) {
      const current = store.states.get(state.conversationId);
      if ((current?.version ?? null) !== expectedVersion) return { ok: false };
      const saved = { ...structuredClone(state), version: (expectedVersion ?? 0) + 1 };
      store.states.set(state.conversationId, saved);
      return { ok: true, state: structuredClone(saved) };
    },
    async findTurn(conversationId, triggerMessageId, mode) {
      return store.turns.find((t) => turnKey(t.record.conversationId, t.record.triggerMessageId, t.record.mode) === turnKey(conversationId, triggerMessageId, mode))?.record ?? null;
    },
    async saveTurnTx(input): Promise<SaveTurnResult> {
      store.saveCalls++;
      const { turn } = input;
      if (store.turns.some((t) => turnKey(t.record.conversationId, t.record.triggerMessageId, t.record.mode) === turnKey(turn.conversationId, turn.triggerMessageId, turn.mode))) {
        return { ok: false, reason: "duplicate_turn" };
      }
      if (store.conflictNext > 0) {
        store.conflictNext--;
        return { ok: false, reason: "state_conflict" };
      }
      let savedState: ConversationState | null = null;
      if (input.state) {
        const current = store.states.get(input.state.conversationId);
        if ((current?.version ?? null) !== input.expectedStateVersion) return { ok: false, reason: "state_conflict" };
        savedState = { ...structuredClone(input.state), version: (input.expectedStateVersion ?? 0) + 1 };
        store.states.set(savedState.conversationId, savedState);
      }
      const id = `turn-${++seq}`;
      store.turns.push({ id, record: structuredClone(turn), usage: structuredClone(input.usage), legacy: input.legacy });
      if (input.legacy) store.legacyPatches.push({ conversationId: turn.conversationId, patch: input.legacy });
      const outboxIds: string[] = [];
      for (const item of input.crmEvents) {
        if (store.outbox.some((o) => o.dedupeKey === item.dedupeKey)) continue;
        const outboxId = `outbox-${++seq}`;
        store.outbox.push({ ...item, id: outboxId });
        outboxIds.push(outboxId);
      }
      return { ok: true, turnId: id, state: savedState, outboxIds };
    },
    async loadLessons(_accountId, target) {
      return store.lessons.filter((l) => (target === null ? l.target === null : l.target === null || l.target === target));
    },
    async loadAccountSettings(accountId) {
      return store.settings.get(accountId) ?? null;
    },
    async loadActiveHarnessVersion(): Promise<HarnessVersionRow | null> {
      return null;
    },
    async loadHarnessVersion(): Promise<HarnessVersionRow | null> {
      return null;
    },
  };
  return store;
}

// ─── Conversation directory ──────────────────────────────────────────────────

export interface FakeDirectory extends ConversationDirectory {
  records: Map<string, ConversationRecord>;
  statusChanges: Array<{ conversationId: string; status: ConversationRecord["status"]; reason: string }>;
  drafts: ThreadMessage[];
  accounts: Map<string, { username: string; instagramId: string }>;
}

export function createFakeDirectory(now: () => Date = () => new Date()): FakeDirectory {
  const records = new Map<string, ConversationRecord>();
  const dir: FakeDirectory = {
    records,
    statusChanges: [],
    drafts: [],
    accounts: new Map(),
    async find(instagramAccountId, participantId) {
      return [...records.values()].find((r) => r.instagramAccountId === instagramAccountId && r.participantId === participantId) ?? null;
    },
    async ensure(input) {
      const existing = await dir.find(input.instagramAccountId, input.participantId);
      if (existing) return { ...existing, created: false };
      const record: ConversationRecord = {
        conversationId: `conv-${records.size + 1}`,
        instagramAccountId: input.instagramAccountId,
        participantId: input.participantId,
        participantUsername: input.participantUsername,
        created: true,
        status: "ACTIVE",
        stage: "OPEN",
        createdAt: now(),
        zernioConversationId: input.zernioConversationId,
        sourceAutomationId: null,
        sentMessageIds: [],
        sentTexts: [],
        resourceUrl: null,
      };
      records.set(record.conversationId, record);
      return { ...record };
    },
    async findById(conversationId) {
      const r = records.get(conversationId);
      return r ? { ...r } : null;
    },
    async markStatus(conversationId, status, reason) {
      dir.statusChanges.push({ conversationId, status, reason });
      const r = records.get(conversationId);
      if (r) r.status = status;
    },
    async accountInfo(id) {
      return dir.accounts.get(id) ?? null;
    },
    async earlierDrafts() {
      return dir.drafts;
    },
  };
  return dir;
}

// ─── Queue, drafts, links ────────────────────────────────────────────────────

export interface FakeFollowUpQueue extends FollowUpQueue {
  jobs: Map<string, { job: FollowUpQueueJob; delayMs: number }>;
  cancelled: string[];
}

export function createFakeFollowUpQueue(): FakeFollowUpQueue {
  const jobs: FakeFollowUpQueue["jobs"] = new Map();
  const cancelled: string[] = [];
  return {
    jobs,
    cancelled,
    async enqueue(job, delayMs, jobId) {
      jobs.set(jobId, { job, delayMs });
    },
    async cancel(jobId) {
      cancelled.push(jobId);
      jobs.delete(jobId);
    },
  };
}

export interface FakeDrafts extends DraftRecorder {
  recorded: Array<Parameters<DraftRecorder["record"]>[0]>;
}

export function createFakeDrafts(): FakeDrafts {
  const recorded: FakeDrafts["recorded"] = [];
  return {
    recorded,
    async record(input) {
      recorded.push(input);
      return `draft-${recorded.length}`;
    },
  };
}

export const fakeLinks: SetterLinks = {
  dm: (username) => (username ? `https://ig.me/m/${username}` : "https://www.instagram.com/direct/inbox/"),
  call: (conversationId) => `https://app.test/setter/call-${conversationId}`,
  review: (eventId) => `https://app.test/setter/review-${eventId}`,
  lessons: (accountId) => `https://app.test/setter/lessons-${accountId}`,
};
