import { describe, expect, it, vi } from "vitest";
import { decide } from "@/lib/setter/decide";
import { REOPENED_ORIGIN, runReplyJob, type ReplyJobInput } from "@/lib/setter/engine/pipeline";
import { buildScreenerUserTurn, screenInterest } from "@/lib/setter/agents/screener/run";
import type { ThreadMessage } from "@/lib/setter/thread";
import type { LlmPort } from "@/lib/setter/ports/llm";
import { makeTestHarness } from "./fixtures/setter-v2-harness";
import { ACCOUNT_ID, NOW, makeKit, msg } from "./setter-v2-engine-kit";

const DAY = 24 * 60;
const now = NOW;

/** Eva talked to her by hand in August; today she asks about the programme. */
function oldOwnerThread(daysQuiet: number): ThreadMessage[] {
  return [
    msg("incoming", "qué bonito lo que compartes", (daysQuiet + 10) * DAY),
    msg("outgoing", "gracias guapa 💗", daysQuiet * DAY),
    msg("incoming", "Hola Eva, ¿cómo funciona tu programa? quiero bajar de peso", 5),
  ];
}

const gate = { templatePhrase: "", takeNewConversations: true, now, debounceMs: 60_000 };

describe("decide: threads the account typed in long ago", () => {
  it("stays off without reopenOwnerThreadsAfterDays", () => {
    expect(decide({ ...gate, state: null, thread: oldOwnerThread(100) })).toEqual({ action: "ignore", reason: "owner_typed_before" });
    expect(decide({ ...gate, reopenOwnerThreadsAfterDays: null, state: null, thread: oldOwnerThread(100) })).toEqual({ action: "ignore", reason: "owner_typed_before" });
  });

  it("flags the thread for the interest check once the account has been quiet long enough", () => {
    expect(decide({ ...gate, reopenOwnerThreadsAfterDays: 14, state: null, thread: oldOwnerThread(100) })).toStrictEqual({
      action: "reply",
      start: true,
      origin: "contact",
      screen: true,
    });
  });

  it("leaves a recent chat with the owner", () => {
    expect(decide({ ...gate, reopenOwnerThreadsAfterDays: 14, state: null, thread: oldOwnerThread(3) })).toEqual({ action: "ignore", reason: "owner_typed_before" });
  });

  it("counts the newest hand-typed message, not the first", () => {
    const thread = [...oldOwnerThread(100).slice(0, 2), msg("outgoing", "¿qué tal todo?", 2 * DAY), msg("incoming", "quiero info del programa", 5)];
    expect(decide({ ...gate, reopenOwnerThreadsAfterDays: 14, state: null, thread })).toEqual({ action: "ignore", reason: "owner_typed_before" });
  });

  it("keeps the other gates: debounce, emoji-only, already answered", () => {
    const fresh = [...oldOwnerThread(100).slice(0, 2), msg("incoming", "quiero info", 0.2)];
    expect(decide({ ...gate, reopenOwnerThreadsAfterDays: 14, state: null, thread: fresh })).toEqual({ action: "wait", reason: "debounce" });
    const emoji = [...oldOwnerThread(100).slice(0, 2), msg("incoming", "😍", 5)];
    expect(decide({ ...gate, reopenOwnerThreadsAfterDays: 14, state: null, thread: emoji })).toEqual({ action: "ignore", reason: "no_text" });
    const answered = [...oldOwnerThread(100), msg("outgoing", "¡Aquí tienes la guía!", 2, { sentVia: "api" })];
    expect(decide({ ...gate, reopenOwnerThreadsAfterDays: 14, state: null, thread: answered })).toEqual({ action: "ignore", reason: "already_answered" });
  });

  it("screens a story reply with words in a recent chat with the owner (bankis_m, «Guia» 13 days after Eva's reply)", () => {
    const thread = [...oldOwnerThread(13).slice(0, 2), msg("incoming", "Guia", 5, { storyReply: true })];
    expect(decide({ ...gate, reopenOwnerThreadsAfterDays: 14, state: null, thread })).toStrictEqual({ action: "reply", start: true, origin: "contact", screen: true });
    // Only with the setting on, and only her messages after the account's last one count.
    expect(decide({ ...gate, reopenOwnerThreadsAfterDays: null, state: null, thread })).toEqual({ action: "ignore", reason: "owner_typed_before" });
    const before = [msg("incoming", "Guia", 3 * DAY, { storyReply: true }), msg("outgoing", "gracias guapa", 2 * DAY), msg("incoming", "jaja sí", 5)];
    expect(decide({ ...gate, reopenOwnerThreadsAfterDays: 14, state: null, thread: before })).toEqual({ action: "ignore", reason: "owner_typed_before" });
    // An emoji reaction to a story is still nothing to answer.
    const emoji = [...oldOwnerThread(13).slice(0, 2), msg("incoming", "😍", 5, { storyReply: true })];
    expect(decide({ ...gate, reopenOwnerThreadsAfterDays: 14, state: null, thread: emoji })).toEqual({ action: "ignore", reason: "owner_typed_before" });
  });

  it("does not change a thread with no hand-typed messages", () => {
    const thread = [msg("incoming", "hola! quería información del programa", 5)];
    expect(decide({ ...gate, reopenOwnerThreadsAfterDays: 14, state: null, thread })).toStrictEqual({ action: "reply", start: true, origin: "contact" });
  });
});

describe("screener prompt", () => {
  it("separates the old conversation from her new messages and labels automated sends", () => {
    const harness = makeTestHarness();
    const thread = [...oldOwnerThread(100).slice(0, 2), msg("outgoing", "Aquí tienes la guía", 30, { sentVia: "api" }), msg("incoming", "¿y cuánto cuesta?", 5)];
    const text = buildScreenerUserTurn(thread, harness);
    const [before, after] = text.split("Mensajes nuevos de la persona:");
    expect(before).toContain("gracias guapa");
    expect(before).toContain("(automático)");
    expect(after).toContain("¿y cuánto cuesta?");
    expect(after).not.toContain("gracias guapa");
  });

  it("tells the screener which messages answer a story", () => {
    const harness = makeTestHarness();
    const thread = [...oldOwnerThread(13).slice(0, 2), msg("incoming", "Guia", 5, { storyReply: true })];
    expect(buildScreenerUserTurn(thread, harness)).toContain("Persona, respondiendo a una historia");
  });

  it("asks the writer's model and returns the verdict with its usage", async () => {
    const harness = makeTestHarness();
    const parse = vi.fn().mockResolvedValue({
      parsed: { interested: true, reason: "pregunta por el programa" },
      usage: { agent: "screener", model: harness.models.writer.model, inputTokens: 400, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, latencyMs: 300 },
      stopReason: "end_turn",
    });
    const verdict = await screenInterest({ harness, thread: oldOwnerThread(100), llm: { parse } as LlmPort });
    expect(verdict.interested).toBe(true);
    expect(verdict.usage).toHaveLength(1);
    expect(parse).toHaveBeenCalledWith(expect.objectContaining({ agent: "screener", model: harness.models.writer.model, effort: "low" }));
  });
});

describe("runReplyJob: reopening an old thread", () => {
  function setup(opts: { days?: number | null; thread?: ThreadMessage[]; screen?: () => Promise<{ interested: boolean; reason: string }> } = {}) {
    const base = makeTestHarness();
    const harness = makeTestHarness({
      runtime: { ...base.runtime, dryRun: false, takeNewConversations: true, templatePhrase: null, reopenOwnerThreadsAfterDays: opts.days === undefined ? 14 : opts.days },
    });
    const kit = makeKit({ harness, thread: opts.thread ?? oldOwnerThread(100) });
    const usage = { agent: "screener", model: "m", inputTokens: 400, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, latencyMs: 300 };
    const screenInterest = vi.fn(async () => ({ ...(await (opts.screen ?? (async () => ({ interested: true, reason: "interés" })))()), usage: [usage] }));
    kit.deps.screenInterest = screenInterest;
    const input: ReplyJobInput = {
      accountConnectionId: ACCOUNT_ID,
      instagramId: "ig1",
      participantId: kit.job.participantId,
      participantUsername: "ana",
      zernioConversationId: "zc1",
      jobId: "job-1",
      finalAttempt: false,
      account: { username: "test.client", clientKey: "testclient" },
    };
    return { kit, input, screenInterest };
  }

  it("answers when she comes back interested, and saves the check's cost with the turn", async () => {
    const { kit, input, screenInterest } = setup();
    const result = await runReplyJob(input, kit.deps);
    expect(result.outcome).toBe("completed");
    expect(screenInterest).toHaveBeenCalledOnce();
    expect(kit.orchestratorCalls[0].origin).toBe(REOPENED_ORIGIN);
    expect(kit.channel.sent.length).toBeGreaterThan(0);
    const saved = kit.store.turns[0];
    expect(saved.usage.map((u) => u.agent)).toEqual(["screener", "orchestrator", "writer"]);
  });

  it("leaves it for the account when the check says no", async () => {
    const { kit, input } = setup({ screen: async () => ({ interested: false, reason: "personal" }) });
    expect(await runReplyJob(input, kit.deps)).toEqual({ outcome: "ignored", reason: "owner_thread_no_interest" });
    expect(kit.orchestratorCalls).toHaveLength(0);
    expect(kit.channel.sent).toHaveLength(0);
    expect(kit.store.turns).toHaveLength(0);
  });

  it("leaves it for the account when the check fails", async () => {
    const { kit, input } = setup({ screen: async () => Promise.reject(new Error("boom")) });
    expect(await runReplyJob(input, kit.deps)).toEqual({ outcome: "ignored", reason: "owner_thread_screen_failed" });
    expect(kit.channel.sent).toHaveLength(0);
  });

  it("does not ask when the option is off or the chat is recent", async () => {
    for (const opts of [{ days: null }, { thread: oldOwnerThread(3) }]) {
      const { kit, input, screenInterest } = setup(opts);
      expect(await runReplyJob(input, kit.deps)).toEqual({ outcome: "ignored", reason: "owner_typed_before" });
      expect(screenInterest).not.toHaveBeenCalled();
    }
  });
});
