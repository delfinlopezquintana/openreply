import type { Job } from "bullmq";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SETTER_CRM_JOB_NAME,
  SETTER_FOLLOWUP_JOB_NAME,
  SETTER_SHADOW_JOB_NAME,
  type SetterFollowupJob,
  type SetterReplyJob,
  type SetterShadowJob,
} from "@/lib/queue/client";
import {
  createV2Runtime,
  delegateReplyToV2,
  deserializeThread,
  dispatchSetterV2Job,
  getV2Runtime,
  isFinalAttempt,
  isSetterV2JobName,
  LOCKED_RETRY_DELAY_MS,
  registerV2Runtime,
  serializeThread,
  shadowAfterLegacyReply,
  V2_CRM_JOB,
  V2_FOLLOWUP_JOB,
  V2_SHADOW_JOB,
  type V2Runtime,
} from "@/lib/setter/engine/shadow";
import { makeTestHarness } from "./fixtures/setter-v2-harness";
import { ACCOUNT_ID, makeKit, msg, NOW } from "./setter-v2-engine-kit";

const ON = { SETTER_V2_ENABLED: "true" };
const asJob = <T>(name: string, data: T, extra: Partial<Job> = {}) => ({ name, data, id: "job-9", attemptsMade: 0, opts: { attempts: 2 }, ...extra }) as unknown as Job<T>;

afterEach(() => registerV2Runtime(null));

function fakeRuntime(engine: "LEGACY" | "SHADOW" | "V2"): V2Runtime & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    engineFor: vi.fn().mockResolvedValue(engine),
    processReply: vi.fn(async () => void calls.push("reply")),
    processShadow: vi.fn(async () => void calls.push("shadow")),
    processFollowUp: vi.fn(async () => void calls.push("followup")),
    processCrm: vi.fn(async () => void calls.push("crm")),
  };
}

describe("job names", () => {
  it("match the queue client's constants", () => {
    expect(V2_SHADOW_JOB).toBe(SETTER_SHADOW_JOB_NAME);
    expect(V2_FOLLOWUP_JOB).toBe(SETTER_FOLLOWUP_JOB_NAME);
    expect(V2_CRM_JOB).toBe(SETTER_CRM_JOB_NAME);
    expect(isSetterV2JobName("setter-reply")).toBe(false);
    expect(isSetterV2JobName("setter-crm")).toBe(true);
  });
});

describe("shadowAfterLegacyReply", () => {
  const thread = [msg("outgoing", "hola", 60), msg("incoming", "piloto automático", 2)];
  const input = { accountConnectionId: ACCOUNT_ID, instagramAccountId: "ig1", participantId: "p1", thread };

  it("queues a shadow job with the thread snapshot for SHADOW accounts", async () => {
    registerV2Runtime(fakeRuntime("SHADOW"));
    const add = vi.fn();
    expect(await shadowAfterLegacyReply(input, ON, { add })).toBe(true);
    const [name, data, opts] = add.mock.calls[0] as [string, SetterShadowJob, { jobId: string; attempts: number }];
    expect(name).toBe("setter-shadow");
    expect(data).toMatchObject({ accountConnectionId: ACCOUNT_ID, instagramAccountId: "ig1", participantId: "p1", triggerMessageId: thread[1].id });
    expect(data.threadSnapshot[1].createdAt).toBe(thread[1].createdAt.toISOString());
    expect(opts.jobId).toBe(`setter_shadow_${ACCOUNT_ID}_p1_${thread[1].id}`);
    expect(deserializeThread(data.threadSnapshot)).toEqual(thread);
    expect(serializeThread(thread)).toEqual(data.threadSnapshot);
  });

  it.each([["LEGACY"], ["V2"]] as const)("does nothing for %s accounts", async (engine) => {
    registerV2Runtime(fakeRuntime(engine));
    const add = vi.fn();
    expect(await shadowAfterLegacyReply(input, ON, { add })).toBe(false);
    expect(add).not.toHaveBeenCalled();
  });

  it("does nothing with the flag off or without a runtime, and never throws", async () => {
    const add = vi.fn();
    registerV2Runtime(fakeRuntime("SHADOW"));
    expect(await shadowAfterLegacyReply(input, {}, { add })).toBe(false);
    registerV2Runtime(null);
    expect(await shadowAfterLegacyReply(input, ON, { add })).toBe(false);
    registerV2Runtime(fakeRuntime("SHADOW"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await shadowAfterLegacyReply(input, ON, { add: async () => Promise.reject(new Error("redis down")) })).toBe(false);
    spy.mockRestore();
    expect(add).not.toHaveBeenCalled();
  });
});

describe("delegateReplyToV2", () => {
  const job = asJob<SetterReplyJob>("setter-reply", { accountConnectionId: ACCOUNT_ID, instagramAccountId: "ig1", participantId: "p1", zernioConversationId: "z" });

  it("hands V2 conversations to the runtime", async () => {
    const runtime = fakeRuntime("V2");
    registerV2Runtime(runtime);
    expect(await delegateReplyToV2(job, ON)).toBe(true);
    expect(runtime.calls).toEqual(["reply"]);
  });

  it("leaves everything else to legacy: other engines, flag off, no runtime, router errors", async () => {
    registerV2Runtime(fakeRuntime("SHADOW"));
    expect(await delegateReplyToV2(job, ON)).toBe(false);
    registerV2Runtime(fakeRuntime("V2"));
    expect(await delegateReplyToV2(job, {})).toBe(false);
    registerV2Runtime(null);
    expect(await delegateReplyToV2(job, ON)).toBe(false);
    const broken = fakeRuntime("V2");
    broken.engineFor = vi.fn().mockRejectedValue(new Error("db"));
    registerV2Runtime(broken);
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await delegateReplyToV2(job, ON)).toBe(false);
    spy.mockRestore();
  });
});

describe("dispatchSetterV2Job", () => {
  it("routes by job name when the flag is on", async () => {
    const runtime = fakeRuntime("V2");
    registerV2Runtime(runtime);
    await dispatchSetterV2Job(asJob("setter-shadow", {}), ON);
    await dispatchSetterV2Job(asJob("setter-followup", {}), ON);
    await dispatchSetterV2Job(asJob("setter-crm", {}), ON);
    expect(runtime.calls).toEqual(["shadow", "followup", "crm"]);
  });

  it("is a no-op with the flag off, without a runtime, or for crm without a processor", async () => {
    const runtime = fakeRuntime("V2");
    registerV2Runtime(runtime);
    await dispatchSetterV2Job(asJob("setter-shadow", {}), {});
    expect(runtime.calls).toEqual([]);
    registerV2Runtime({ ...runtime, processCrm: undefined });
    await dispatchSetterV2Job(asJob("setter-crm", {}), ON);
    registerV2Runtime(null);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await dispatchSetterV2Job(asJob("setter-shadow", {}), ON);
    warn.mockRestore();
    expect(getV2Runtime()).toBeNull();
  });

  it("knows the final attempt", () => {
    expect(isFinalAttempt({ attemptsMade: 0, opts: { attempts: 2 } } as Job)).toBe(false);
    expect(isFinalAttempt({ attemptsMade: 1, opts: { attempts: 2 } } as Job)).toBe(true);
    expect(isFinalAttempt({ attemptsMade: 0, opts: {} } as Job)).toBe(true);
  });
});

describe("createV2Runtime over fake deps", () => {
  const TEMPLATE = "qué te trajo por aquí";
  function runtimeKit(over: { mode?: "LIVE" | "DRY_RUN"; engine?: "LEGACY" | "SHADOW" | "V2"; canary?: boolean } = {}) {
    const base = makeTestHarness();
    const harness = makeTestHarness({ runtime: { ...base.runtime, dryRun: over.mode === "DRY_RUN", templatePhrase: TEMPLATE, debounceMs: 1000 } });
    const kit = makeKit({ harness });
    kit.store.settings.set(ACCOUNT_ID, { ...kit.store.settings.get(ACCOUNT_ID)!, engine: over.engine ?? "V2", canaryNewConversations: over.canary ?? false });
    const queued: Array<{ name: string; data: unknown; opts: { delay?: number; attempts?: number; jobId?: string } }> = [];
    const runtime = createV2Runtime({ getDeps: async () => kit.deps, queue: async () => ({ add: async (name, data, opts) => void queued.push({ name, data, opts }) }), env: ON });
    return { kit, runtime, queued };
  }
  const replyData: SetterReplyJob = { accountConnectionId: ACCOUNT_ID, instagramAccountId: "ig1", participantId: "p1", participantUsername: "ana", zernioConversationId: "zc1" };

  it("engineFor follows the router: settings, canary and the pin of a V2 state", async () => {
    const { kit, runtime } = runtimeKit({ canary: true });
    expect(await runtime.engineFor(ACCOUNT_ID, "p1")).toBe("V2"); // new conversation
    const record = await kit.directory.ensure({ instagramAccountId: ACCOUNT_ID, participantId: "p1", participantUsername: null, zernioConversationId: null });
    expect(await runtime.engineFor(ACCOUNT_ID, "p1")).toBe("LEGACY"); // existing, canary
    kit.store.states.set(record.conversationId, { ...(await kit.store.loadState(record.conversationId) ?? (await import("@/lib/setter/core/types")).initialConversationState(record.conversationId, "V2")) });
    expect(await runtime.engineFor(ACCOUNT_ID, "p1")).toBe("V2"); // pinned
    kit.store.settings.delete(ACCOUNT_ID);
    expect(await runtime.engineFor(ACCOUNT_ID, "p1")).toBe("LEGACY");
  });

  it("processReply: the legacy gate (template) then a LIVE turn that sends", async () => {
    const { kit, runtime } = runtimeKit();
    await runtime.processReply(asJob("setter-reply", replyData));
    expect(kit.channel.sent.map((s) => s.text)).toEqual(["te entiendo 🙌🏻", "¿desde cuándo te pasa?"]);
    expect(kit.store.turns[0].record).toMatchObject({ mode: "LIVE", outcome: "SENT", jobId: "job-9" });
    expect(kit.orchestratorCalls[0].origin).toBe("template");
  });

  it("processReply: honours the legacy gate (no template: ignored), the debounce and an owner take-over", async () => {
    const noTemplate = runtimeKit();
    noTemplate.kit.channel.thread.splice(0, 1, msg("outgoing", "hola, gracias!", 120));
    await noTemplate.runtime.processReply(asJob("setter-reply", replyData));
    expect(noTemplate.kit.orchestratorCalls).toHaveLength(0);

    const takeover = runtimeKit();
    const record = await takeover.kit.directory.ensure({ instagramAccountId: ACCOUNT_ID, participantId: "p1", participantUsername: "ana", zernioConversationId: "zc1" });
    takeover.kit.directory.records.get(record.conversationId)!.createdAt = new Date(NOW.getTime() - 100 * 60_000);
    takeover.kit.channel.thread.splice(1, 0, msg("outgoing", "escribo yo", 30));
    takeover.kit.channel.thread.push(msg("incoming", "vale", 1));
    await takeover.runtime.processReply(asJob("setter-reply", replyData));
    expect(takeover.kit.directory.statusChanges).toEqual([{ conversationId: record.conversationId, status: "OWNER_TOOK_OVER", reason: "owner_typed" }]);
    expect(takeover.kit.channel.sent).toHaveLength(0);
  });

  it("processReply: a dry-run account drafts instead of sending", async () => {
    const { kit, runtime } = runtimeKit({ mode: "DRY_RUN" });
    await runtime.processReply(asJob("setter-reply", replyData));
    expect(kit.channel.sent).toHaveLength(0);
    expect(kit.store.turns[0].record.mode).toBe("DRY_RUN");
    expect(kit.alerts.reviewer).toHaveLength(1);
  });

  it("processReply: a busy conversation is re-queued with a delay", async () => {
    const { kit, runtime, queued } = runtimeKit();
    await kit.lock.acquire(`setter:lock:${ACCOUNT_ID}:p1`, 60_000);
    await runtime.processReply(asJob("setter-reply", replyData));
    expect(queued).toEqual([{ name: "setter-reply", data: replyData, opts: { delay: LOCKED_RETRY_DELAY_MS, attempts: 2 } }]);
  });

  it("processReply: queues a CRM job per outbox row after a turn", async () => {
    const base = makeTestHarness();
    const harness = makeTestHarness({ runtime: { ...base.runtime, dryRun: false, templatePhrase: TEMPLATE, debounceMs: 1000 }, crm: { ...base.crm, enabled: true } });
    const { kit, runtime, queued } = runtimeKit();
    kit.deps.harnessProvider = { get: async () => harness };
    kit.store.settings.set(ACCOUNT_ID, { ...kit.store.settings.get(ACCOUNT_ID)!, crmEnabled: true });
    await runtime.processReply(asJob("setter-reply", replyData));
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ name: "setter-crm", data: { outboxId: expect.stringMatching(/^outbox-/) } });
  });

  it("processShadow runs a SHADOW turn on the snapshot and sends nothing", async () => {
    const { kit, runtime } = runtimeKit({ engine: "SHADOW" });
    const thread = [msg("outgoing", "hola", 60), msg("incoming", "snapshot message", 1)];
    const data: SetterShadowJob = { accountConnectionId: ACCOUNT_ID, instagramAccountId: "ig1", participantId: "p1", triggerMessageId: thread[1].id, threadSnapshot: serializeThread(thread) };
    await runtime.processShadow(asJob("setter-shadow", data));
    expect(kit.channel.sent).toHaveLength(0);
    expect(kit.channel.fetchCount).toBe(0);
    expect(kit.store.turns[0].record).toMatchObject({ mode: "SHADOW", outcome: "SHADOWED", triggerMessageId: thread[1].id });
    expect(kit.orchestratorCalls[0].thread.at(-1)?.text).toBe("snapshot message");
  });

  it("processShadow ignores accounts that went back to LEGACY", async () => {
    const { kit, runtime } = runtimeKit({ engine: "LEGACY" });
    const thread = [msg("incoming", "x", 1)];
    await runtime.processShadow(asJob("setter-shadow", { accountConnectionId: ACCOUNT_ID, instagramAccountId: "ig1", participantId: "p1", triggerMessageId: thread[0].id, threadSnapshot: serializeThread(thread) } as SetterShadowJob));
    expect(kit.store.turns).toHaveLength(0);
  });

  it("processFollowUp runs the follow-up processor", async () => {
    const { kit, runtime } = runtimeKit();
    const data: SetterFollowupJob = { accountConnectionId: ACCOUNT_ID, instagramAccountId: "ig1", conversationId: "conv-1", participantId: "p1" };
    await runtime.processFollowUp(asJob("setter-followup", data));
    // No conversation row yet: the processor skips quietly.
    expect(kit.store.turns).toHaveLength(0);
  });
});

