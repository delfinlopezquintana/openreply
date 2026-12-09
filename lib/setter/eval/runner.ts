/**
 * Setter v2 eval — scenario runner.
 *
 * Plays a scripted conversation against an injected engine (`RunTurnFn`): it
 * keeps an in-memory thread, appends each lead message, calls the engine with a
 * snapshot, appends the bot's bubbles as outgoing messages, and moves on to the
 * next lead message. The conversation stops when the engine hands off, closes,
 * stays silent or fails; lead messages left over are reported, not sent.
 *
 * Pure orchestration: no engine, DB or LLM import. The integrator supplies
 * `runTurn` (lib/setter/engine/wire.ts) and, optionally, a judge.
 */

import type { ConversationState, PhaseId } from "../core/types";
import type { ThreadMessage } from "../thread";
import { runAssertions, summarizeAssertions, type AssertionContext } from "./assertions";
import type { JudgeFn } from "./judge";
import type { Scenario } from "./scenario";
import {
  TERMINAL_ACTIONS,
  type EvalRunMode,
  type EvalUsage,
  type RunTurnFn,
  type ScenarioResult,
  type TranscriptMessage,
  type TurnEval,
} from "./types";

export interface RunnerDeps {
  runTurn: RunTurnFn;
  judge?: JudgeFn;
  /** The moment "now" of the simulation. Default: the real clock. */
  now?: () => Date;
  /** Default "SHADOW" (the engine must not send or notify anything). */
  mode?: EvalRunMode;
  /** Harness-derived thresholds for the assertions (bookingThreshold, inboundBookingRequest…). */
  assertionContext?: Partial<AssertionContext>;
  /** Cost of a usage record when the engine did not fill `costMicroUsd`. */
  costOf?: (usage: EvalUsage) => number;
}

const MIN = 60_000;

function usageCost(usage: readonly EvalUsage[], costOf?: (u: EvalUsage) => number): number {
  let total = 0;
  for (const u of usage) total += u.costMicroUsd ?? costOf?.(u) ?? 0;
  return total;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface ThreadBuild {
  thread: ThreadMessage[];
  transcript: TranscriptMessage[];
  nextId: () => string;
  /** Advances the simulated clock by `minutes` and returns the new time. */
  at: (minutes: number) => Date;
}

/** The thread before the first lead message: the prior exchange and the opening DM. */
function buildInitialThread(scenario: Scenario, base: Date): ThreadBuild {
  const start = base.getTime() - (scenario.turns.length * 4 + 5) * MIN;
  let clock = start;
  let seq = 0;
  const nextId = () => `sim${seq++}`;
  const at = (minutes: number) => new Date((clock += minutes * MIN));

  const thread: ThreadMessage[] = [];
  const transcript: TranscriptMessage[] = [];

  const prior = (scenario.antes ?? [])
    .map((m, i) => ({ m, i, time: start - (m.minutesAgo ?? 10 * 24 * 60) * MIN }))
    .sort((a, b) => a.time - b.time || a.i - b.i);
  for (const { m, time } of prior) {
    thread.push({
      id: nextId(),
      direction: m.from === "owner" ? "outgoing" : "incoming",
      text: m.text,
      createdAt: new Date(time),
      sentVia: m.from === "owner" && m.via && m.via !== "manual" ? m.via : null,
      hasAttachments: false,
    });
    transcript.push({ from: m.from === "owner" ? "owner" : "lead", text: m.text, turn: null, prior: true });
  }

  if (scenario.opening) {
    const text = scenario.opening.replace(/\{username\}/g, scenario.participantUsername);
    thread.push({ id: nextId(), direction: "outgoing", text, createdAt: at(0), sentVia: "campaign", hasAttachments: false });
    transcript.push({ from: "owner", text, turn: null, prior: true });
  }
  return { thread, transcript, nextId, at };
}

/** Runs one scenario end to end and checks it. Never throws: engine failures end up in `error`. */
export async function runScenario(scenario: Scenario, deps: RunnerDeps): Promise<ScenarioResult> {
  const now = deps.now ?? (() => new Date());
  const mode = deps.mode ?? "SHADOW";
  const { thread, transcript, nextId, at } = buildInitialThread(scenario, now());

  const turns: TurnEval[] = [];
  let previousState: ConversationState | null = null;
  let previousPhase: PhaseId = "CONEXION_INICIAL";
  let stoppedEarly: ScenarioResult["stoppedEarly"] = null;
  let fatal: string | null = null;

  for (let i = 0; i < scenario.turns.length; i += 1) {
    const index = i + 1;
    const leadMessage = scenario.turns[i];
    const triggerMessageId = nextId();
    thread.push({ id: triggerMessageId, direction: "incoming", text: leadMessage, createdAt: at(2), sentVia: null, hasAttachments: false });
    transcript.push({ from: "lead", text: leadMessage, turn: index, prior: false });

    const startedAt = Date.now();
    let turn: TurnEval;
    try {
      const out = await deps.runTurn({
        conversationId: scenario.id,
        threadSnapshot: thread.map((m) => ({ ...m })),
        triggerMessageId,
        mode,
        now: at(1),
        origin: scenario.origin,
        participantUsername: scenario.participantUsername,
        previousState,
      });
      turn = {
        index,
        leadMessage,
        decision: out.decision,
        action: out.decision?.nextAction ?? null,
        overrides: out.overrides,
        bubbles: out.bubbles,
        validation: out.validation,
        phase: out.phase,
        score: out.score,
        usage: out.usage,
        costMicroUsd: usageCost(out.usage, deps.costOf),
        latencyMs: Date.now() - startedAt,
        error: out.error ?? null,
        ...(out.crm ? { crm: out.crm } : {}),
      };
      previousState = out.stateAfter ?? previousState;
    } catch (e) {
      fatal = errorMessage(e);
      turn = {
        index,
        leadMessage,
        decision: null,
        action: null,
        overrides: [],
        bubbles: [],
        validation: { ok: true, violations: [] },
        phase: previousPhase,
        score: turns[turns.length - 1]?.score ?? null,
        usage: [],
        costMicroUsd: 0,
        latencyMs: Date.now() - startedAt,
        error: fatal,
      };
    }
    turns.push(turn);
    previousPhase = turn.phase;

    if (turn.error) {
      stoppedEarly = { afterTurn: index, reason: `error: ${turn.error}`, unusedLeadMessages: scenario.turns.length - index };
      break;
    }
    for (const bubble of turn.bubbles) {
      thread.push({ id: nextId(), direction: "outgoing", text: bubble, createdAt: at(0.3), sentVia: "setter", hasAttachments: false });
      transcript.push({ from: "bot", text: bubble, turn: index, prior: false });
    }
    if (turn.action && TERMINAL_ACTIONS.includes(turn.action) && index < scenario.turns.length) {
      stoppedEarly = { afterTurn: index, reason: turn.action, unusedLeadMessages: scenario.turns.length - index };
      break;
    }
  }

  let judge: ScenarioResult["judge"] = null;
  let judgeError: string | null = null;
  if (deps.judge && turns.some((t) => !t.error)) {
    try {
      judge = await deps.judge({ scenario, transcript, turns });
    } catch (e) {
      judgeError = errorMessage(e);
    }
  }

  const assertions = runAssertions(scenario, { turns, judge: judge?.scores ?? null }, deps.assertionContext);
  const engineCost = turns.reduce((sum, t) => sum + t.costMicroUsd, 0);
  const judgeCost = judge ? usageCost(judge.usage, deps.costOf) : 0;
  return {
    scenario,
    turns,
    transcript,
    stoppedEarly,
    assertions,
    judge,
    judgeError,
    totalCostMicroUsd: engineCost + judgeCost,
    passed: summarizeAssertions(assertions).ok && fatal === null,
    error: fatal,
  };
}

/** Runs the scenarios one after another (the engine may keep per-conversation state). */
export async function runScenarios(
  scenarios: readonly Scenario[],
  deps: RunnerDeps,
  onResult?: (result: ScenarioResult, index: number) => void
): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  for (const [i, scenario] of scenarios.entries()) {
    const result = await runScenario(scenario, deps);
    results.push(result);
    onResult?.(result, i);
  }
  return results;
}
