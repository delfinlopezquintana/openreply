import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/client", () => ({ prisma: {} }));

import { createPrismaConversationDirectory, createPrismaStore, rowToState, type DbNull, type StorePrisma } from "@/lib/setter/adapters/prisma-store";
import { initialConversationState, type ConversationState, type TurnRecord } from "@/lib/setter/core/types";
import type { SaveTurnInput } from "@/lib/setter/ports/store";

const DB_NULL = Symbol("DbNull") as unknown as DbNull;

function unique() {
  return Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
}

function makePrisma() {
  const m = {
    setterConversationState: { findUnique: vi.fn(), create: vi.fn().mockResolvedValue({}), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    setterTurn: { findUnique: vi.fn(), create: vi.fn().mockResolvedValue({ id: "t1" }) },
    setterLlmUsage: { createMany: vi.fn().mockResolvedValue({ count: 2 }) },
    setterCrmOutbox: { createMany: vi.fn().mockResolvedValue({ count: 1 }), findMany: vi.fn().mockResolvedValue([{ id: "o1" }]) },
    setterLesson: { findMany: vi.fn().mockResolvedValue([]) },
    setterAccountSettings: { findUnique: vi.fn() },
    setterHarnessVersion: { findFirst: vi.fn(), findUnique: vi.fn() },
    setterConversation: { findUnique: vi.fn().mockResolvedValue({ stage: "OPEN" }), update: vi.fn().mockResolvedValue({}), create: vi.fn() },
    setterStageChange: { create: vi.fn().mockResolvedValue({}) },
    setterEvent: { findMany: vi.fn().mockResolvedValue([]) },
    instagramAccount: { findUnique: vi.fn() },
    $transaction: vi.fn(),
  };
  m.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn(m));
  return { m, prisma: m as unknown as StorePrisma };
}

const turn: TurnRecord = {
  conversationId: "c1", instagramAccountId: "acc", triggerMessageId: "trig", jobId: "j", mode: "LIVE", engine: "V2",
  harnessHash: "h", harnessVersion: 3, phaseBefore: "CONEXION_INICIAL", phaseAfter: "DESCUBRIMIENTO", scoreBefore: null, scoreAfter: 4,
  decision: { a: 1 }, brief: null, bubbles: ["hola"], validation: { ok: true, violations: [] }, repaired: false, outcome: "SENT", error: null, latencyMs: 1200,
};
const state = (over: Partial<ConversationState> = {}): ConversationState => ({ ...initialConversationState("c1", "V2"), phase: "DESCUBRIMIENTO", turns: 1, ...over });
const usage = [
  { agent: "orchestrator", model: "m", inputTokens: 10, outputTokens: 5, cacheReadTokens: 1, cacheWriteTokens: 2, latencyMs: 100.4, costMicroUsd: 321.6 },
  { agent: "writer", model: "m", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, latencyMs: 50 },
];
const input = (over: Partial<SaveTurnInput> = {}): SaveTurnInput => ({ turn, usage, state: state(), expectedStateVersion: null, legacy: null, crmEvents: [], ...over });

describe("saveTurnTx", () => {
  it("writes turn, usage with cost, new state and legacy columns in ONE transaction", async () => {
    const { m, prisma } = makePrisma();
    const result = await createPrismaStore(prisma, DB_NULL).saveTurnTx(
      input({
        legacy: { phase: "DESCUBRIMIENTO", program: "integra", turnsIncrement: 1, stage: "LINK_SENT", stageReason: "envía el enlace", linkSent: true, appendSentTexts: ["hola"], appendSentMessageIds: ["x1"] },
      })
    );
    expect(m.$transaction).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ ok: true, turnId: "t1", state: { version: 1 }, outboxIds: [] });

    expect(m.setterTurn.create.mock.calls[0][0].data).toMatchObject({ conversationId: "c1", triggerMessageId: "trig", mode: "LIVE", engine: "V2", harnessVersion: 3, outcome: "SENT", bubbles: ["hola"] });
    expect(m.setterTurn.create.mock.calls[0][0].data).not.toHaveProperty("brief");
    const usageRows = m.setterLlmUsage.createMany.mock.calls[0][0].data;
    expect(usageRows).toHaveLength(2);
    expect(usageRows[0]).toMatchObject({ turnId: "t1", instagramAccountId: "acc", costMicroUsd: 322, latencyMs: 100 });
    expect(usageRows[1].costMicroUsd).toBe(0);
    expect(m.setterConversationState.create.mock.calls[0][0].data).toMatchObject({ conversationId: "c1", phase: "DESCUBRIMIENTO", version: 1 });
    expect(m.setterConversation.update.mock.calls[0][0]).toMatchObject({
      where: { id: "c1" },
      data: { phase: "DESCUBRIMIENTO", program: "integra", linkSent: true, turns: { increment: 1 }, sentTexts: { push: ["hola"] }, sentMessageIds: { push: ["x1"] }, stage: "LINK_SENT" },
    });
    expect(m.setterStageChange.create.mock.calls[0][0].data).toMatchObject({ conversationId: "c1", fromStage: "OPEN", toStage: "LINK_SENT", reason: "envía el enlace", dryRun: false });
  });

  it("does not move the stage when canMoveStage says no (OPEN -> CLOSED is fine, CALL_BOOKED -> CLOSED is not)", async () => {
    const { m, prisma } = makePrisma();
    m.setterConversation.findUnique.mockResolvedValue({ stage: "CALL_BOOKED" });
    await createPrismaStore(prisma, DB_NULL).saveTurnTx(input({ legacy: { stage: "CLOSED", phase: "CERRADO" } }));
    expect(m.setterConversation.update.mock.calls[0][0].data).not.toHaveProperty("stage");
    expect(m.setterStageChange.create).not.toHaveBeenCalled();
  });

  it("updates an existing state only if the version still matches, and bumps it", async () => {
    const { m, prisma } = makePrisma();
    const ok = await createPrismaStore(prisma, DB_NULL).saveTurnTx(input({ state: state({ version: 4 }), expectedStateVersion: 4 }));
    expect(m.setterConversationState.updateMany.mock.calls[0][0]).toMatchObject({ where: { conversationId: "c1", version: 4 }, data: { version: 5, followUp: DB_NULL } });
    expect(ok).toMatchObject({ ok: true, state: { version: 5 } });
  });

  it("a stale version aborts the whole transaction as state_conflict", async () => {
    const { m, prisma } = makePrisma();
    m.setterConversationState.updateMany.mockResolvedValue({ count: 0 });
    const result = await createPrismaStore(prisma, DB_NULL).saveTurnTx(input({ state: state({ version: 4 }), expectedStateVersion: 4 }));
    expect(result).toEqual({ ok: false, reason: "state_conflict" });
    expect(m.setterConversation.update).not.toHaveBeenCalled();
  });

  it("a state created by someone else meanwhile is a conflict too", async () => {
    const { m, prisma } = makePrisma();
    m.setterConversationState.create.mockRejectedValue(unique());
    expect(await createPrismaStore(prisma, DB_NULL).saveTurnTx(input())).toEqual({ ok: false, reason: "state_conflict" });
  });

  it("the unique (conversation, trigger, mode) turn comes back as duplicate_turn", async () => {
    const { m, prisma } = makePrisma();
    m.setterTurn.create.mockRejectedValue(unique());
    expect(await createPrismaStore(prisma, DB_NULL).saveTurnTx(input())).toEqual({ ok: false, reason: "duplicate_turn" });
    expect(m.setterLlmUsage.createMany).not.toHaveBeenCalled();
  });

  it("other database errors propagate (the queue retries)", async () => {
    const { m, prisma } = makePrisma();
    m.setterLlmUsage.createMany.mockRejectedValue(new Error("connection lost"));
    await expect(createPrismaStore(prisma, DB_NULL).saveTurnTx(input())).rejects.toThrow("connection lost");
  });

  it("leaves the state alone when it is null and does not touch legacy when the patch is null", async () => {
    const { m, prisma } = makePrisma();
    const result = await createPrismaStore(prisma, DB_NULL).saveTurnTx(input({ state: null }));
    expect(result).toMatchObject({ ok: true, state: null });
    expect(m.setterConversationState.create).not.toHaveBeenCalled();
    expect(m.setterConversationState.updateMany).not.toHaveBeenCalled();
    expect(m.setterConversation.update).not.toHaveBeenCalled();
  });

  it("queues the outbox rows with their dedupe keys, skipping duplicates, and returns the pending ids", async () => {
    const { m, prisma } = makePrisma();
    const event = { id: "6f0c5f4e-6bf1-4a8e-9a39-1b5d6a1f2c11", type: "lead.created" as const, occurredAt: "2026-12-09T10:00:00Z", client: "c", account: "a", lead: { participantId: "p", username: null, categories: {} }, previous: {} };
    const result = await createPrismaStore(prisma, DB_NULL).saveTurnTx(input({ crmEvents: [{ event, dedupeKey: "c1:lead.created:trig" }] }));
    expect(m.setterCrmOutbox.createMany.mock.calls[0][0]).toMatchObject({
      skipDuplicates: true,
      data: [{ instagramAccountId: "acc", conversationId: "c1", eventType: "lead.created", status: "PENDING", dedupeKey: "c1:lead.created:trig" }],
    });
    expect(result).toMatchObject({ ok: true, outboxIds: ["o1"] });
  });
});

describe("reads", () => {
  const stateRow = {
    conversationId: "c1", engine: "V2", phase: "DESCUBRIMIENTO", phaseHistory: [], score: 5.5, scoreBreakdown: {}, pains: [], desires: [], objections: [],
    offerFit: { offerId: null, status: "undecided", reason: "" }, commitment: "not_asked", nameValue: "Ana", nameStatus: "confirmed", nextAction: "REPLY",
    followUp: null, rollingSummary: "r", summaryThroughMessageId: null, sensitiveFlags: [], categories: {}, turns: 2, version: 7,
  };

  it("loadState maps the row to a validated ConversationState", async () => {
    const { m, prisma } = makePrisma();
    m.setterConversationState.findUnique.mockResolvedValue(stateRow);
    expect(await createPrismaStore(prisma, DB_NULL).loadState("c1")).toMatchObject({ phase: "DESCUBRIMIENTO", name: { value: "Ana", status: "confirmed" }, version: 7, score: 5.5 });
    m.setterConversationState.findUnique.mockResolvedValue(null);
    expect(await createPrismaStore(prisma, DB_NULL).loadState("c1")).toBeNull();
  });

  it("a corrupt state row fails loudly instead of being used", () => {
    expect(() => rowToState({ ...stateRow, phase: "NOPE" } as never)).toThrow();
  });

  it("findTurn uses the compound unique key", async () => {
    const { m, prisma } = makePrisma();
    m.setterTurn.findUnique.mockResolvedValue({ ...turn, brief: null, validation: { ok: true, violations: [] } });
    const found = await createPrismaStore(prisma, DB_NULL).findTurn("c1", "trig", "LIVE");
    expect(m.setterTurn.findUnique.mock.calls[0][0].where).toEqual({ conversationId_triggerMessageId_mode: { conversationId: "c1", triggerMessageId: "trig", mode: "LIVE" } });
    expect(found).toMatchObject({ outcome: "SENT", triggerMessageId: "trig" });
  });

  it("loadLessons: an agent gets its own lessons and the shared ones; null means only the shared ones", async () => {
    const { m, prisma } = makePrisma();
    const store = createPrismaStore(prisma, DB_NULL);
    await store.loadLessons("acc", "writer");
    expect(m.setterLesson.findMany.mock.calls[0][0].where).toEqual({ instagramAccountId: "acc", active: true, OR: [{ target: "writer" }, { target: null }] });
    expect(m.setterLesson.findMany.mock.calls[0][0].orderBy).toEqual([{ priority: "desc" }, { createdAt: "asc" }]);
    await store.loadLessons("acc", null);
    expect(m.setterLesson.findMany.mock.calls[1][0].where).toEqual({ instagramAccountId: "acc", active: true, target: null });
  });

  it("loads settings and harness versions", async () => {
    const { m, prisma } = makePrisma();
    const store = createPrismaStore(prisma, DB_NULL);
    m.setterAccountSettings.findUnique.mockResolvedValue({ id: "x", instagramAccountId: "acc", clientKey: "nahum", engine: "SHADOW", pinnedHarnessVersion: 2, crmEnabled: true, canaryNewConversations: false });
    expect(await store.loadAccountSettings("acc")).toEqual({ instagramAccountId: "acc", clientKey: "nahum", engine: "SHADOW", pinnedHarnessVersion: 2, crmEnabled: true, canaryNewConversations: false, canarySince: null });
    m.setterHarnessVersion.findFirst.mockResolvedValue({ id: "h", clientKey: "nahum", version: 3, hash: "x", content: {}, active: true, createdAt: new Date(0), sourcePath: null, notes: null });
    expect(await store.loadActiveHarnessVersion("nahum")).toMatchObject({ version: 3, active: true });
    m.setterHarnessVersion.findUnique.mockResolvedValue(null);
    expect(await store.loadHarnessVersion("nahum", 9)).toBeNull();
    expect(m.setterHarnessVersion.findUnique.mock.calls[0][0].where).toEqual({ clientKey_version: { clientKey: "nahum", version: 9 } });
  });

  it("saveState is the optimistic write on its own", async () => {
    const { m, prisma } = makePrisma();
    const store = createPrismaStore(prisma, DB_NULL);
    expect(await store.saveState(state({ version: 2 }), 2)).toMatchObject({ ok: true, state: { version: 3 } });
    m.setterConversationState.updateMany.mockResolvedValue({ count: 0 });
    expect(await store.saveState(state({ version: 2 }), 2)).toEqual({ ok: false });
  });
});

describe("conversation directory", () => {
  const row = {
    id: "c1", instagramAccountId: "acc", participantId: "p1", participantUsername: "ana", zernioConversationId: "z1", sourceAutomationId: null, status: "ACTIVE",
    stage: "OPEN", createdAt: new Date(0), sentMessageIds: ["a"], sentTexts: ["b"],
  };

  it("ensure returns an existing row without creating one", async () => {
    const { m, prisma } = makePrisma();
    m.setterConversation.findUnique.mockResolvedValue(row);
    const rec = await createPrismaConversationDirectory(prisma).ensure({ instagramAccountId: "acc", participantId: "p1", participantUsername: "ana", zernioConversationId: "z1" });
    expect(rec).toMatchObject({ conversationId: "c1", created: false, sentTexts: ["b"] });
    expect(m.setterConversation.create).not.toHaveBeenCalled();
  });

  it("ensure creates the row and its OPEN stage record when new", async () => {
    const { m, prisma } = makePrisma();
    m.setterConversation.findUnique.mockResolvedValue(null);
    m.setterConversation.create.mockResolvedValue(row);
    const rec = await createPrismaConversationDirectory(prisma).ensure({ instagramAccountId: "acc", participantId: "p1", participantUsername: "ana", zernioConversationId: "z1" });
    expect(rec.created).toBe(true);
    expect(m.setterStageChange.create.mock.calls[0][0].data).toMatchObject({ conversationId: "c1", fromStage: null, toStage: "OPEN" });
  });

  it("ensure survives a race on the unique key", async () => {
    const { m, prisma } = makePrisma();
    m.setterConversation.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(row);
    m.setterConversation.create.mockRejectedValue(unique());
    const rec = await createPrismaConversationDirectory(prisma).ensure({ instagramAccountId: "acc", participantId: "p1", participantUsername: null, zernioConversationId: null });
    expect(rec).toMatchObject({ conversationId: "c1", created: false });
  });

  it("earlierDrafts uses the corrected version and skips drafts made after her newest message", async () => {
    const { m, prisma } = makePrisma();
    m.setterEvent.findMany.mockResolvedValue([
      { id: "e1", createdAt: new Date("2026-12-09T09:00:00Z"), detail: { mensajes: ["a", "b"] } },
      { id: "e2", createdAt: new Date("2026-12-09T09:30:00Z"), detail: { mensajes: ["x"], review: { status: "corrected", mensajes: ["corregido"] } } },
      { id: "e3", createdAt: new Date("2026-12-09T11:00:00Z"), detail: { mensajes: ["tarde"] } },
    ]);
    const drafts = await createPrismaConversationDirectory(prisma).earlierDrafts!("c1", new Date(0), new Date("2026-12-09T10:00:00Z"));
    expect(drafts.map((d) => d.text)).toEqual(["a", "b", "corregido"]);
    expect(drafts.every((d) => d.sentVia === "draft" && d.direction === "outgoing")).toBe(true);
  });

  it("markStatus and accountInfo", async () => {
    const { m, prisma } = makePrisma();
    const dir = createPrismaConversationDirectory(prisma);
    await dir.markStatus("c1", "OWNER_TOOK_OVER", "owner_typed");
    expect(m.setterConversation.update.mock.calls[0][0]).toEqual({ where: { id: "c1" }, data: { status: "OWNER_TOOK_OVER", statusReason: "owner_typed" } });
    m.instagramAccount.findUnique.mockResolvedValue({ username: "u", instagramId: "ig" });
    expect(await dir.accountInfo("acc")).toEqual({ username: "u", instagramId: "ig" });
  });
});
