/**
 * Setter v2 — StorePort (and the conversation directory) over Prisma.
 *
 * `saveTurnTx` is ONE `prisma.$transaction`: the turn row (unique on conversationId +
 * triggerMessageId + mode), the LLM usage rows with their cost, the conversation state with an
 * optimistic version (`updateMany where version = expected`; 0 rows = conflict), the legacy
 * SetterConversation columns (stage changes go through `canMoveStage` and leave a
 * SetterStageChange row, as legacy `moveStage` does) and the CRM outbox rows (unique dedupeKey,
 * duplicates skipped). A duplicate turn or a version conflict aborts the transaction (a thrown
 * sentinel, so Postgres never commits a half-failed one) and comes back as `{ ok: false }`.
 *
 * The Prisma client is injected (structural slice `StorePrisma`), so tests use a mock;
 * `prismaStoreFromRuntime()` wires the real one with lazy imports.
 */

import type { PrismaClient, Prisma } from "@/app/generated/prisma/client";
import {
  ConversationStateSchema,
  ValidationResultSchema,
  WriterBriefSchema,
  type ConversationState,
  type RunMode,
  type TurnRecord,
} from "../core/types";
import type { ConversationDirectory, ConversationRecord, UsageWithCost } from "../engine/deps";
import type {
  AccountSettingsRow,
  HarnessVersionRow,
  LegacyConversationPatch,
  LessonRow,
  SaveStateResult,
  SaveTurnInput,
  SaveTurnResult,
  SetterStageName,
  StorePort,
} from "../ports/store";
import { canMoveStage } from "../stages";
import type { ThreadMessage } from "../thread";

type Delegates =
  | "setterConversationState"
  | "setterTurn"
  | "setterLlmUsage"
  | "setterCrmOutbox"
  | "setterLesson"
  | "setterAccountSettings"
  | "setterHarnessVersion"
  | "setterConversation"
  | "setterStageChange"
  | "setterEvent"
  | "instagramAccount";

/** The tables the store touches. */
export type StoreTx = Pick<PrismaClient, Delegates>;

/** The slice of PrismaClient the store needs (the real client fits). */
export interface StorePrisma extends StoreTx {
  $transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T>;
}

/** `Prisma.DbNull`, passed in so this module never imports the generated client at runtime. */
export type DbNull = typeof Prisma.DbNull;

class StoreAbort extends Error {
  constructor(readonly reason: "duplicate_turn" | "state_conflict") {
    super(reason);
  }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2002";
}

/** A value as Prisma JSON input (drops undefined and class instances). */
function json(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;
}

// ─── State mapping ───────────────────────────────────────────────────────────

type StateRow = Awaited<ReturnType<StoreTx["setterConversationState"]["findUnique"]>> & {};

/**
 * `contact` and `waitlist` have no columns of their own: they live in the `categories` JSON column, under
 * this reserved key, so no migration is needed. Category ids can never be this key (it is stripped on read
 * and a category value is always a string). Nothing else reads that column.
 */
export const EXTRAS_KEY = "__setter";

/** Splits the stored `categories` JSON into the plain categories and the packed contact / waitlist. */
export function unpackCategories(raw: unknown): { categories: Record<string, string>; contact?: unknown; waitlist?: unknown } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { categories: {} };
  const { [EXTRAS_KEY]: extras, ...rest } = raw as Record<string, unknown>;
  const categories = Object.fromEntries(Object.entries(rest).filter(([, v]) => typeof v === "string")) as Record<string, string>;
  const packed = extras && typeof extras === "object" && !Array.isArray(extras) ? (extras as { contact?: unknown; waitlist?: unknown }) : {};
  return { categories, contact: packed.contact, waitlist: packed.waitlist };
}

/** Inverse of `unpackCategories`: the value of the `categories` column. */
export function packCategories(state: ConversationState): Record<string, unknown> {
  const hasExtras = Boolean(state.contact?.email || state.contact?.phone || state.waitlist?.consentAt);
  if (!hasExtras) return { ...state.categories };
  return { ...state.categories, [EXTRAS_KEY]: { contact: state.contact, waitlist: state.waitlist } };
}

export function rowToState(row: StateRow): ConversationState {
  const packed = unpackCategories(row.categories);
  return ConversationStateSchema.parse({
    conversationId: row.conversationId,
    engine: row.engine,
    phase: row.phase,
    phaseHistory: row.phaseHistory,
    score: row.score,
    scoreBreakdown: row.scoreBreakdown,
    pains: row.pains,
    desires: row.desires,
    objections: row.objections,
    offerFit: row.offerFit,
    commitment: row.commitment,
    name: { value: row.nameValue, status: row.nameStatus },
    nextAction: row.nextAction,
    followUp: row.followUp,
    rollingSummary: row.rollingSummary,
    summaryThroughMessageId: row.summaryThroughMessageId,
    sensitiveFlags: row.sensitiveFlags,
    categories: packed.categories,
    contact: packed.contact,
    waitlist: packed.waitlist,
    turns: row.turns,
    version: row.version,
  });
}

function stateColumns(state: ConversationState, dbNull: DbNull) {
  return {
    engine: state.engine,
    phase: state.phase,
    phaseHistory: json(state.phaseHistory),
    score: state.score,
    scoreBreakdown: json(state.scoreBreakdown),
    pains: json(state.pains),
    desires: json(state.desires),
    objections: json(state.objections),
    offerFit: json(state.offerFit),
    commitment: state.commitment,
    nameValue: state.name.value,
    nameStatus: state.name.status,
    nextAction: state.nextAction,
    followUp: state.followUp ? json(state.followUp) : dbNull,
    rollingSummary: state.rollingSummary,
    summaryThroughMessageId: state.summaryThroughMessageId,
    sensitiveFlags: state.sensitiveFlags,
    categories: json(packCategories(state)),
    turns: state.turns,
  };
}

/** Writes the state with the optimistic rule; returns the stored state, or null on conflict. */
async function writeState(tx: StoreTx, state: ConversationState, expected: number | null, dbNull: DbNull): Promise<ConversationState | null> {
  const columns = stateColumns(state, dbNull);
  if (expected === null) {
    try {
      await tx.setterConversationState.create({
        data: { conversationId: state.conversationId, ...columns, followUp: state.followUp ? json(state.followUp) : undefined, version: 1 },
      });
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw error;
    }
    return { ...state, version: 1 };
  }
  const updated = await tx.setterConversationState.updateMany({
    where: { conversationId: state.conversationId, version: expected },
    data: { ...columns, version: expected + 1 },
  });
  return updated.count === 0 ? null : { ...state, version: expected + 1 };
}

// ─── Turn mapping ────────────────────────────────────────────────────────────

type TurnRow = Awaited<ReturnType<StoreTx["setterTurn"]["findUnique"]>> & {};

function rowToTurn(row: TurnRow): TurnRecord {
  const brief = WriterBriefSchema.safeParse(row.brief);
  const validation = ValidationResultSchema.safeParse(row.validation);
  return {
    conversationId: row.conversationId,
    instagramAccountId: row.instagramAccountId,
    triggerMessageId: row.triggerMessageId,
    jobId: row.jobId,
    mode: row.mode,
    engine: row.engine,
    harnessHash: row.harnessHash,
    harnessVersion: row.harnessVersion,
    phaseBefore: row.phaseBefore,
    phaseAfter: row.phaseAfter,
    scoreBefore: row.scoreBefore,
    scoreAfter: row.scoreAfter,
    decision: row.decision,
    brief: brief.success ? brief.data : null,
    bubbles: row.bubbles,
    validation: validation.success ? validation.data : { ok: true, violations: [] },
    repaired: row.repaired,
    outcome: row.outcome,
    error: row.error,
    latencyMs: row.latencyMs,
  };
}

// ─── Legacy columns ──────────────────────────────────────────────────────────

async function applyLegacyPatch(tx: StoreTx, turn: TurnRecord, patch: LegacyConversationPatch): Promise<void> {
  const row = await tx.setterConversation.findUnique({ where: { id: turn.conversationId }, select: { stage: true } });
  if (!row) return;
  const from = row.stage as SetterStageName;
  const moves = patch.stage !== undefined && canMoveStage(from, patch.stage);
  const now = new Date();
  await tx.setterConversation.update({
    where: { id: turn.conversationId },
    data: {
      ...(patch.phase !== undefined ? { phase: patch.phase } : {}),
      ...(patch.program !== undefined ? { program: patch.program } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.statusReason !== undefined ? { statusReason: patch.statusReason } : {}),
      ...(patch.linkSent !== undefined ? { linkSent: patch.linkSent } : {}),
      ...(patch.turnsIncrement ? { turns: { increment: patch.turnsIncrement } } : {}),
      ...(patch.lastIncomingAt !== undefined ? { lastIncomingAt: patch.lastIncomingAt } : {}),
      ...(patch.lastReplyAt !== undefined ? { lastReplyAt: patch.lastReplyAt } : {}),
      ...(patch.reminderSentAt !== undefined ? { reminderSentAt: patch.reminderSentAt } : {}),
      ...(patch.appendSentMessageIds?.length ? { sentMessageIds: { push: patch.appendSentMessageIds } } : {}),
      ...(patch.appendSentTexts?.length ? { sentTexts: { push: patch.appendSentTexts } } : {}),
      ...(moves ? { stage: patch.stage, stageChangedAt: now } : {}),
    },
  });
  if (moves && patch.stage !== undefined) {
    await tx.setterStageChange.create({
      data: {
        conversationId: turn.conversationId,
        instagramAccountId: turn.instagramAccountId,
        fromStage: from,
        toStage: patch.stage,
        reason: patch.stageReason ? patch.stageReason.slice(0, 300) : null,
        dryRun: false,
        createdAt: now,
      },
    });
  }
}

// ─── The store ───────────────────────────────────────────────────────────────

export function createPrismaStore(prisma: StorePrisma, dbNull: DbNull): StorePort {
  async function saveTurn(tx: StoreTx, input: SaveTurnInput): Promise<Extract<SaveTurnResult, { ok: true }>> {
    const { turn } = input;
    let turnId: string;
    try {
      const created = await tx.setterTurn.create({
        data: {
          conversationId: turn.conversationId,
          instagramAccountId: turn.instagramAccountId,
          triggerMessageId: turn.triggerMessageId,
          jobId: turn.jobId,
          mode: turn.mode,
          engine: turn.engine,
          harnessHash: turn.harnessHash,
          harnessVersion: turn.harnessVersion,
          phaseBefore: turn.phaseBefore,
          phaseAfter: turn.phaseAfter,
          scoreBefore: turn.scoreBefore,
          scoreAfter: turn.scoreAfter,
          decision: json(turn.decision ?? {}),
          ...(turn.brief ? { brief: json(turn.brief) } : {}),
          bubbles: turn.bubbles,
          validation: json(turn.validation),
          repaired: turn.repaired,
          outcome: turn.outcome,
          error: turn.error,
          latencyMs: turn.latencyMs,
        },
        select: { id: true },
      });
      turnId = created.id;
    } catch (error) {
      if (isUniqueViolation(error)) throw new StoreAbort("duplicate_turn");
      throw error;
    }

    if (input.usage.length) {
      await tx.setterLlmUsage.createMany({
        data: input.usage.map((u: UsageWithCost) => ({
          turnId,
          instagramAccountId: turn.instagramAccountId,
          agent: u.agent,
          model: u.model,
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
          cacheReadTokens: u.cacheReadTokens,
          cacheWriteTokens: u.cacheWriteTokens,
          costMicroUsd: Math.max(0, Math.round(u.costMicroUsd ?? 0)),
          latencyMs: Math.round(u.latencyMs),
          stopReason: u.stopReason ?? null,
        })),
      });
    }

    let savedState: ConversationState | null = null;
    if (input.state) {
      savedState = await writeState(tx, input.state, input.expectedStateVersion, dbNull);
      if (!savedState) throw new StoreAbort("state_conflict");
    }

    if (input.legacy) await applyLegacyPatch(tx, turn, input.legacy);

    let outboxIds: string[] = [];
    if (input.crmEvents.length) {
      await tx.setterCrmOutbox.createMany({
        data: input.crmEvents.map((item) => ({
          instagramAccountId: turn.instagramAccountId,
          conversationId: turn.conversationId,
          eventType: item.event.type,
          payload: json(item.event),
          status: "PENDING",
          dedupeKey: item.dedupeKey,
        })),
        skipDuplicates: true,
      });
      const rows = await tx.setterCrmOutbox.findMany({
        where: { dedupeKey: { in: input.crmEvents.map((i) => i.dedupeKey) }, status: "PENDING" },
        select: { id: true },
      });
      outboxIds = rows.map((r) => r.id);
    }
    return { ok: true, turnId, state: savedState, outboxIds };
  }

  return {
    async loadState(conversationId) {
      const row = await prisma.setterConversationState.findUnique({ where: { conversationId } });
      return row ? rowToState(row) : null;
    },

    async saveState(state, expectedVersion): Promise<SaveStateResult> {
      const saved = await writeState(prisma, state, expectedVersion, dbNull);
      return saved ? { ok: true, state: saved } : { ok: false };
    },

    async findTurn(conversationId, triggerMessageId, mode: RunMode) {
      const row = await prisma.setterTurn.findUnique({
        where: { conversationId_triggerMessageId_mode: { conversationId, triggerMessageId, mode } },
      });
      return row ? rowToTurn(row) : null;
    },

    async saveTurnTx(input): Promise<SaveTurnResult> {
      try {
        return await prisma.$transaction((tx) => saveTurn(tx, input));
      } catch (error) {
        if (error instanceof StoreAbort) return { ok: false, reason: error.reason };
        throw error;
      }
    },

    async loadLessons(accountId, target): Promise<LessonRow[]> {
      const rows = await prisma.setterLesson.findMany({
        where: {
          instagramAccountId: accountId,
          active: true,
          ...(target ? { OR: [{ target }, { target: null }] } : { target: null }),
        },
        orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
        select: { id: true, kind: true, text: true, reply: true, target: true, priority: true },
      });
      return rows;
    },

    async loadAccountSettings(instagramAccountId): Promise<AccountSettingsRow | null> {
      const row = await prisma.setterAccountSettings.findUnique({ where: { instagramAccountId } });
      return row
        ? {
            instagramAccountId: row.instagramAccountId,
            clientKey: row.clientKey,
            engine: row.engine,
            pinnedHarnessVersion: row.pinnedHarnessVersion,
            crmEnabled: row.crmEnabled,
            canaryNewConversations: row.canaryNewConversations,
            canarySince: row.canarySince ?? null,
          }
        : null;
    },

    async loadActiveHarnessVersion(clientKey): Promise<HarnessVersionRow | null> {
      const row = await prisma.setterHarnessVersion.findFirst({ where: { clientKey, active: true }, orderBy: { version: "desc" } });
      return row ? harnessRow(row) : null;
    },

    async loadHarnessVersion(clientKey, version): Promise<HarnessVersionRow | null> {
      const row = await prisma.setterHarnessVersion.findUnique({ where: { clientKey_version: { clientKey, version } } });
      return row ? harnessRow(row) : null;
    },
  };
}

function harnessRow(row: { clientKey: string; version: number; hash: string; content: unknown; active: boolean; createdAt: Date }): HarnessVersionRow {
  return { clientKey: row.clientKey, version: row.version, hash: row.hash, content: row.content, active: row.active, createdAt: row.createdAt };
}

// ─── Conversation directory (legacy SetterConversation row) ──────────────────

type ConversationRow = Awaited<ReturnType<StoreTx["setterConversation"]["findUnique"]>> & {};

function toRecord(row: ConversationRow, created: boolean): ConversationRecord {
  return {
    conversationId: row.id,
    instagramAccountId: row.instagramAccountId,
    participantId: row.participantId,
    participantUsername: row.participantUsername,
    created,
    status: row.status,
    stage: row.stage,
    createdAt: row.createdAt,
    zernioConversationId: row.zernioConversationId,
    sourceAutomationId: row.sourceAutomationId,
    sentMessageIds: row.sentMessageIds,
    sentTexts: row.sentTexts,
    // The link a campaign promised is a legacy env setting (SETTER_RESOURCES); v2 keeps it in the harness.
    resourceUrl: null,
  };
}

interface DraftDetail {
  mensajes?: string[];
  review?: { status?: string; mensajes?: string[] };
}

const DRAFTS_TAKEN = 30;

export function createPrismaConversationDirectory(prisma: StoreTx): ConversationDirectory {
  const byParticipant = (instagramAccountId: string, participantId: string) => ({
    instagramAccountId_participantId: { instagramAccountId, participantId },
  });

  const directory: ConversationDirectory = {
    async find(instagramAccountId, participantId) {
      const row = await prisma.setterConversation.findUnique({ where: byParticipant(instagramAccountId, participantId) });
      return row ? toRecord(row, false) : null;
    },

    async ensure(input) {
      const existing = await prisma.setterConversation.findUnique({ where: byParticipant(input.instagramAccountId, input.participantId) });
      if (existing) {
        const newId = input.zernioConversationId && existing.zernioConversationId !== input.zernioConversationId;
        const row = newId
          ? await prisma.setterConversation.update({ where: { id: existing.id }, data: { zernioConversationId: input.zernioConversationId } })
          : existing;
        return toRecord(row, false);
      }
      try {
        const row = await prisma.setterConversation.create({
          data: {
            instagramAccountId: input.instagramAccountId,
            participantId: input.participantId,
            participantUsername: input.participantUsername,
            zernioConversationId: input.zernioConversationId,
          },
        });
        await prisma.setterStageChange.create({
          data: { conversationId: row.id, instagramAccountId: row.instagramAccountId, fromStage: null, toStage: "OPEN", reason: "setter v2" },
        });
        return toRecord(row, true);
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        const row = await prisma.setterConversation.findUnique({ where: byParticipant(input.instagramAccountId, input.participantId) });
        if (!row) throw error;
        return toRecord(row, false);
      }
    },

    async findById(conversationId) {
      const row = await prisma.setterConversation.findUnique({ where: { id: conversationId } });
      return row ? toRecord(row, false) : null;
    },

    async markStatus(conversationId, status, reason) {
      await prisma.setterConversation.update({ where: { id: conversationId }, data: { status, statusReason: reason } });
    },

    async accountInfo(instagramAccountId) {
      const row = await prisma.instagramAccount.findUnique({ where: { id: instagramAccountId }, select: { username: true, instagramId: true } });
      return row ? { username: row.username, instagramId: row.instagramId } : null;
    },

    /** Same idea as legacy `withEarlierDrafts`: the reviewer's corrected version when there is one. */
    async earlierDrafts(conversationId, since, beforeInboundAt): Promise<ThreadMessage[]> {
      const drafts = await prisma.setterEvent.findMany({
        where: { conversationId, kind: "DRAFT", createdAt: { gte: since } },
        orderBy: { createdAt: "asc" },
        select: { id: true, createdAt: true, detail: true },
        take: DRAFTS_TAKEN,
      });
      const limit = beforeInboundAt?.getTime() ?? Infinity;
      return drafts.flatMap((draft) => {
        const detail = (draft.detail ?? {}) as DraftDetail;
        const bubbles = detail.review?.status === "corrected" && detail.review.mensajes?.length ? detail.review.mensajes : (detail.mensajes ?? []);
        // A draft made after her newest message would answer it twice.
        if (draft.createdAt.getTime() >= limit) return [];
        return bubbles.map((text, i) => ({
          id: `draft:${draft.id}:${i}`,
          direction: "outgoing" as const,
          text,
          createdAt: new Date(draft.createdAt.getTime() + i),
          sentVia: "draft",
          hasAttachments: false,
        }));
      });
    },
  };
  return directory;
}

/** Store and directory over the real Prisma client. Lazy imports keep the generated client out of unit tests. */
export async function prismaStoreFromRuntime(): Promise<{ store: StorePort; conversations: ConversationDirectory }> {
  const [{ prisma }, { Prisma }] = await Promise.all([import("@/lib/db/client"), import("@/app/generated/prisma/client")]);
  const client: StorePrisma = prisma;
  return { store: createPrismaStore(client, Prisma.DbNull), conversations: createPrismaConversationDirectory(client) };
}

