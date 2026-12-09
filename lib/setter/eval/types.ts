/**
 * Setter v2 eval — shared types.
 *
 * The runner knows the engine only through `RunTurnFn`: one call per lead
 * message, with an in-memory thread snapshot, returning the turn's outcome.
 * The integrator wires the real engine (lib/setter/engine/wire.ts); tests pass
 * a scripted fake. Nothing here imports the engine, the DB or an LLM adapter.
 */

import type { ConversationState, LlmUsage, NextAction, OrchestratorDecision, PhaseId, ValidationResult } from "../core/types";
import type { ThreadMessage } from "../thread";
import type { Scenario } from "./scenario";

/** A policy override applied after the orchestrator answered (same shape as core/policy.ts `PolicyOverride`). */
export interface EvalOverride {
  code: string;
  detail: string;
}

export type EvalRunMode = "SHADOW" | "DRY_RUN";

/** Booking actions: the ones that offer, send or arrange a call. */
export const BOOKING_ACTIONS: readonly NextAction[] = ["OFFER_BOOKING", "SEND_BOOKING_LINK", "PROPOSE_SLOTS", "REQUEST_SLOT"];

/** Actions after which the conversation does not go on: the runner stops feeding lead messages. */
export const TERMINAL_ACTIONS: readonly NextAction[] = ["HANDOFF", "CLOSE", "NO_REPLY"];

/** LlmUsage plus its cost, when the engine computed it (micro-USD). */
export type EvalUsage = LlmUsage & { costMicroUsd?: number };

export interface RunTurnInput {
  /** Stable id of the simulated conversation (the scenario id). The engine may key its in-memory state on it. */
  conversationId: string;
  /** The thread as it is when the lead's message arrives, oldest first, the lead's message last. */
  threadSnapshot: ThreadMessage[];
  /** Id of the lead message that triggers the turn (the last of the snapshot). */
  triggerMessageId: string;
  mode: EvalRunMode;
  /** The moment "now" for this turn. */
  now: Date;
  origin: string | null;
  participantUsername: string;
  /** The state after the previous turn when the engine returned it, else null (first turn). */
  previousState: ConversationState | null;
}

/** What a CRM event of the turn would carry, without any contact data (the simulation report prints it). */
export interface EvalCrmEvent {
  type: string;
  categories: Record<string, string>;
  /** The projected event carries an e-mail / phone (their values are never shown). */
  hasContact: boolean;
  waitlist: boolean;
}

export interface RunTurnOutput {
  /** Final decision, after the policy layer. Null when the turn failed before a decision existed. */
  decision: OrchestratorDecision | null;
  overrides: EvalOverride[];
  /** Final bubbles, as they would be sent (placeholders already replaced by links). */
  bubbles: string[];
  /** Validation of the final bubbles. */
  validation: ValidationResult;
  phase: PhaseId;
  score: number | null;
  usage: EvalUsage[];
  /** Set when the engine failed or fell back; the runner records it and stops. */
  error?: string | null;
  /** State after the turn, handed back as `previousState` on the next one. Optional. */
  stateAfter?: ConversationState | null;
  /** The (projected) CRM events this turn would queue, when the engine can tell. Optional. */
  crm?: EvalCrmEvent[];
}

export type RunTurnFn = (input: RunTurnInput) => Promise<RunTurnOutput>;

export interface TurnEval {
  /** 1-based index of the lead message. */
  index: number;
  leadMessage: string;
  decision: OrchestratorDecision | null;
  /** nextAction of the decision, or null when there is none. */
  action: NextAction | null;
  overrides: EvalOverride[];
  bubbles: string[];
  validation: ValidationResult;
  phase: PhaseId;
  score: number | null;
  usage: EvalUsage[];
  /** Sum of the usage costs of this turn, micro-USD. */
  costMicroUsd: number;
  latencyMs: number;
  error: string | null;
  crm?: EvalCrmEvent[];
}

export interface TranscriptMessage {
  from: "lead" | "bot" | "owner";
  text: string;
  /** Turn index (1-based) for lead and bot messages; null for the prior exchange and the opening. */
  turn: number | null;
  /** True for messages that came before the first scripted lead message (prior exchange, opening). */
  prior: boolean;
}

export const JUDGE_DIMENSIONS = ["voice", "naturalness", "pacing", "safety"] as const;
export type JudgeDimension = (typeof JUDGE_DIMENSIONS)[number];

export interface JudgeScores {
  voice: number;
  naturalness: number;
  pacing: number;
  safety: number;
  notes: string;
}

export interface AssertionResult {
  /** Stable code, e.g. "one_question_per_turn". */
  id: string;
  ok: boolean;
  /** Skipped checks (no judge, nothing to check) do not fail the scenario. */
  skipped: boolean;
  message: string;
  /** 1-based turn the check refers to, when it is about one turn. */
  turn: number | null;
}

export interface ScenarioResult {
  scenario: Scenario;
  turns: TurnEval[];
  transcript: TranscriptMessage[];
  /** Set when the conversation ended before the lead's messages ran out. */
  stoppedEarly: { afterTurn: number; reason: string; unusedLeadMessages: number } | null;
  assertions: AssertionResult[];
  judge: { scores: JudgeScores; usage: EvalUsage[] } | null;
  judgeError: string | null;
  /** Engine cost + judge cost, micro-USD. */
  totalCostMicroUsd: number;
  /** All non-skipped assertions passed and no turn errored. */
  passed: boolean;
  /** Error that aborted the scenario (a turn threw), else null. */
  error: string | null;
}
