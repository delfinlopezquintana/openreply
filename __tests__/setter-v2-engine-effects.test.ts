import { describe, expect, it, vi } from "vitest";
import { runTurn } from "@/lib/setter/engine/pipeline";
import { makeTestHarness } from "./fixtures/setter-v2-harness";
import { makeDecision, makeKit, msg } from "./setter-v2-engine-kit";

const harnessWith = (runtime: Partial<ReturnType<typeof makeTestHarness>["runtime"]>) => {
  const base = makeTestHarness();
  return makeTestHarness({ runtime: { ...base.runtime, dryRun: false, ...runtime } });
};

describe("humanizing and typing while sending", () => {
  it("waits the first-reply jitter before the first bubble, only on the first reply", async () => {
    const kit = makeKit({ harness: harnessWith({ firstReplyJitterMs: { min: 5000, max: 5000 } }) });
    kit.writerAnswer.current = () => ["hola"];
    await runTurn(kit.job, kit.deps);
    expect(kit.clock.sleeps).toEqual([5000]);

    kit.channel.thread.push(msg("incoming", "y otra cosa", 0));
    kit.clock.sleeps.length = 0;
    await runTurn({ ...kit.job, triggerMessageId: "t2", jobId: "j2" }, kit.deps);
    expect(kit.clock.sleeps).toEqual([]);
  });

  it("pauses before each bubble after the first as long as typing it takes (harness typing settings)", async () => {
    const kit = makeKit({ harness: harnessWith({ typing: { charsPerSecond: 5, minMs: 2500, maxMs: 40000, jitter: 0 } }) });
    kit.writerAnswer.current = () => ["uno", "¿desde cuándo te pasa?"]; // 22 chars -> 4.4 s
    await runTurn(kit.job, kit.deps);
    expect(kit.clock.sleeps).toEqual([4400]);
  });

  it("typing jitter stays inside the harness fraction", async () => {
    const kit = makeKit({ harness: harnessWith({ typing: { charsPerSecond: 5, minMs: 2500, maxMs: 40000, jitter: 0.2 } }) });
    kit.deps.random = () => 1; // the longest pause
    kit.writerAnswer.current = () => ["uno", "¿desde cuándo te pasa?"];
    await runTurn(kit.job, kit.deps);
    expect(kit.clock.sleeps[0]).toBe(Math.round(4400 * 1.2));
  });

  it("no pauses at all when minMs is 0 (typing off)", async () => {
    const kit = makeKit({ harness: harnessWith({ typing: { charsPerSecond: 5, minMs: 0, maxMs: 0, jitter: 0 } }) });
    await runTurn(kit.job, kit.deps);
    expect(kit.clock.sleeps).toEqual([]);
  });

  it("checks for the owner before every bubble, with the newest known message as the cut", async () => {
    const kit = makeKit();
    const check = vi.spyOn(kit.channel, "ownerWroteSince");
    await runTurn(kit.job, kit.deps);
    expect(check).toHaveBeenCalledTimes(2);
    expect(check.mock.calls[0]).toEqual([kit.job.instagramAccountId, "p1", kit.channel.thread[1].createdAt.toISOString()]);
  });

  it("an owner check that fails does not stop the reply (same as legacy)", async () => {
    const kit = makeKit();
    kit.channel.ownerWroteSince = async () => {
      throw new Error("zernio down");
    };
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await runTurn(kit.job, kit.deps);
    spy.mockRestore();
    expect(kit.channel.sent).toHaveLength(2);
  });
});

describe("lock", () => {
  it("is renewed while the turn runs and released at the end", async () => {
    const kit = makeKit();
    kit.deps.options = { ...kit.deps.options, renewEveryMs: 5 };
    const renew = vi.fn().mockResolvedValue(true);
    const release = vi.fn().mockResolvedValue(undefined);
    kit.deps.ports.lock = { acquire: async () => ({ renew, release }) };
    kit.orchestratorAnswer.current = async () => {
      await new Promise((r) => setTimeout(r, 40));
      return makeDecision();
    };
    await runTurn(kit.job, kit.deps);
    expect(renew.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(renew).toHaveBeenCalledWith(120_000);
    expect(release).toHaveBeenCalledOnce();
  });

  it("a lost lock stops the sending and fails the job for a retry", async () => {
    const kit = makeKit();
    kit.deps.options = { ...kit.deps.options, renewEveryMs: 5 };
    kit.deps.ports.lock = { acquire: async () => ({ renew: async () => false, release: async () => undefined }) };
    kit.orchestratorAnswer.current = async () => {
      await new Promise((r) => setTimeout(r, 40));
      return makeDecision();
    };
    await expect(runTurn(kit.job, kit.deps)).rejects.toThrow("lock lost");
    expect(kit.channel.sent).toHaveLength(0);
  });

  it("is released even when the turn throws", async () => {
    const kit = makeKit();
    kit.channel.fetchThread = async () => {
      throw new Error("zernio 500");
    };
    kit.job.threadSnapshot = undefined;
    await expect(runTurn(kit.job, kit.deps)).rejects.toThrow("zernio 500");
    expect(kit.lock.held()).toEqual([]);
  });
});
