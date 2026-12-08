import { describe, expect, it, vi } from "vitest";
import { initialConversationState } from "@/lib/setter/core/types";
import { cancelFollowUp, createBullFollowUpQueue, processFollowUp, scheduleFollowUp } from "@/lib/setter/engine/followup";
import { SETTER_FOLLOWUP_JOB_NAME } from "@/lib/queue/client";
import { ACCOUNT_ID, makeBrief, makeKit, msg, NOW, type Kit } from "./setter-v2-engine-kit";

async function followUpKit(over: { thread?: ReturnType<typeof msg>[]; engine?: "V2" | "LEGACY"; dryRun?: boolean } = {}): Promise<Kit> {
  const kit = makeKit({
    thread: over.thread ?? [msg("incoming", "hola", 300), msg("outgoing", "te cuento 🙌🏻", 299)],
  });
  const record = await kit.directory.ensure({ instagramAccountId: ACCOUNT_ID, participantId: "p1", participantUsername: "ana", zernioConversationId: "zc1" });
  kit.directory.records.get(record.conversationId)!.sentTexts = ["te cuento 🙌🏻"];
  kit.store.states.set(record.conversationId, {
    ...initialConversationState(record.conversationId, "V2"),
    phase: "DESCUBRIMIENTO",
    version: 3,
    turns: 2,
    followUp: { at: NOW.toISOString(), brief: makeBrief({ intent: "reply", goal: "retomar" }) },
  });
  if (over.engine) kit.store.settings.set(ACCOUNT_ID, { ...kit.store.settings.get(ACCOUNT_ID)!, engine: over.engine });
  if (over.dryRun) {
    const dry = makeKit({ harness: { ...kit.harness, runtime: { ...kit.harness.runtime, dryRun: true } } });
    kit.deps.harnessProvider = dry.deps.harnessProvider;
  }
  return kit;
}

const data = { accountConnectionId: ACCOUNT_ID, instagramAccountId: "ig1", conversationId: "conv-1", participantId: "p1" };
const ctx = { jobId: "fu-1" };

describe("scheduleFollowUp", () => {
  it("queues a delayed job with the replace-semantics id", async () => {
    const kit = makeKit();
    const at = await scheduleFollowUp({ conversationId: "conv-9", instagramAccountId: ACCOUNT_ID, instagramId: "ig1", participantId: "p1", afterHours: 20, now: NOW }, kit.deps);
    expect(at.getTime()).toBe(NOW.getTime() + 20 * 3_600_000);
    expect(kit.queue.jobs.get("setter_followup_conv-9")).toEqual({
      job: { accountConnectionId: ACCOUNT_ID, instagramAccountId: "ig1", conversationId: "conv-9", participantId: "p1" },
      delayMs: 20 * 3_600_000,
    });
    await cancelFollowUp("conv-9", kit.deps);
    expect(kit.queue.jobs.size).toBe(0);
  });

  it("the BullMQ queue removes a pending job before adding the new one", async () => {
    const remove = vi.fn();
    const add = vi.fn();
    const queue = createBullFollowUpQueue({ add, getJob: async () => ({ isDelayed: async () => true, remove }) });
    await queue.enqueue({ accountConnectionId: "a", instagramAccountId: "i", conversationId: "c", participantId: "p" }, 1000, "setter_followup_c");
    expect(remove).toHaveBeenCalledOnce();
    expect(add).toHaveBeenCalledWith(SETTER_FOLLOWUP_JOB_NAME, expect.objectContaining({ conversationId: "c" }), { jobId: "setter_followup_c", delay: 1000, attempts: 2 });
    expect(SETTER_FOLLOWUP_JOB_NAME).toBe("setter-followup");
  });
});

describe("processFollowUp", () => {
  it("runs only the writer with the stored brief (intent follow_up), validates and sends", async () => {
    const kit = await followUpKit();
    kit.writerAnswer.current = () => ["¿qué tal va todo? 🙌🏻"];
    const result = await processFollowUp(data, ctx, kit.deps);
    expect(result).toEqual({ outcome: "sent", bubbles: ["¿qué tal va todo? 🙌🏻"] });
    expect(kit.orchestratorCalls).toHaveLength(0);
    expect(kit.writerCalls).toBe(1);
    expect(kit.channel.sent[0].idempotencyKey).toBe("setterv2:fu-1:0");
    const turn = kit.store.turns[0];
    expect(turn.record).toMatchObject({ outcome: "SENT", triggerMessageId: expect.stringMatching(/^followup:/), brief: expect.objectContaining({ intent: "follow_up" }) });
    expect(turn.legacy?.reminderSentAt).toBeInstanceOf(Date);
    expect(kit.store.states.get("conv-1")?.followUp).toBeNull();
    expect(kit.store.states.get("conv-1")?.version).toBe(4);
  });

  it("is idempotent for the same last message", async () => {
    const kit = await followUpKit();
    kit.writerAnswer.current = () => ["¿todo bien?"];
    await processFollowUp(data, ctx, kit.deps);
    // The follow-up bubble is now the last message; make the previous one the last again to simulate a redelivery.
    kit.channel.thread.pop();
    kit.store.states.set("conv-1", { ...kit.store.states.get("conv-1")!, followUp: { at: NOW.toISOString(), brief: makeBrief() } });
    const again = await processFollowUp(data, { jobId: "fu-2" }, kit.deps);
    expect(again).toEqual({ outcome: "duplicate" });
    expect(kit.channel.sent).toHaveLength(1);
  });

  it.each([
    ["she wrote back", [msg("outgoing", "te cuento 🙌🏻", 299), msg("incoming", "vuelvo!", 10)], "last_message_not_ours"],
    ["the owner typed last", [msg("incoming", "hola", 300), msg("outgoing", "escribo yo a mano", 10)], "last_message_not_ours"],
    ["Meta's window is closed", [msg("incoming", "hola", 24 * 60 + 5), msg("outgoing", "te cuento 🙌🏻", 24 * 60)], "outside_24h_window"],
    ["the maximum was reached", [msg("incoming", "hola", 300), msg("outgoing", "te cuento 🙌🏻", 299), msg("outgoing", "te cuento 🙌🏻", 100)], "max_follow_ups_reached"],
  ])("does nothing when %s", async (_name, thread, reason) => {
    const kit = await followUpKit({ thread });
    expect(await processFollowUp(data, ctx, kit.deps)).toEqual({ outcome: "skipped", reason });
    expect(kit.channel.sent).toHaveLength(0);
    expect(kit.writerCalls).toBe(0);
  });

  it("does nothing for a conversation that is no longer active or not on V2", async () => {
    const closed = await followUpKit();
    closed.directory.records.get("conv-1")!.status = "OWNER_TOOK_OVER";
    expect(await processFollowUp(data, ctx, closed.deps)).toEqual({ outcome: "skipped", reason: "conversation_not_active" });

    const legacy = await followUpKit({ engine: "LEGACY" });
    expect(await processFollowUp(data, ctx, legacy.deps)).toEqual({ outcome: "skipped", reason: "engine_not_v2" });
  });

  it("does nothing without a planned follow-up", async () => {
    const kit = await followUpKit();
    kit.store.states.set("conv-1", { ...kit.store.states.get("conv-1")!, followUp: null });
    expect(await processFollowUp(data, ctx, kit.deps)).toEqual({ outcome: "skipped", reason: "no_follow_up_planned" });
  });

  it("a draft that breaks a hard rule after the repair is not sent and the follow-up is cleared", async () => {
    const kit = await followUpKit();
    kit.writerAnswer.current = () => ["PROHIBIDO"];
    kit.repairAnswer.current = ["PROHIBIDO"];
    expect(await processFollowUp(data, ctx, kit.deps)).toEqual({ outcome: "blocked" });
    expect(kit.channel.sent).toHaveLength(0);
    expect(kit.store.turns[0].record.outcome).toBe("BLOCKED");
    expect(kit.store.states.get("conv-1")?.followUp).toBeNull();
  });

  it("hands the conversation over when the owner types while it is being sent", async () => {
    const kit = await followUpKit();
    kit.channel.ownerWrote = true;
    expect(await processFollowUp(data, ctx, kit.deps)).toEqual({ outcome: "handed_over", reason: "owner_typed" });
    expect(kit.store.turns[0].legacy).toMatchObject({ status: "OWNER_TOOK_OVER" });
  });

  it("reports a busy conversation", async () => {
    const kit = await followUpKit();
    await kit.lock.acquire(`setter:lock:${ACCOUNT_ID}:p1`, 60_000);
    expect(await processFollowUp(data, ctx, kit.deps)).toEqual({ outcome: "locked_retry" });
  });
});
