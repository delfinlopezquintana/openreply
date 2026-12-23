/**
 * Setter v2 engine — the pieces the pipeline and the follow-up compose: lessons
 * blocks, thread slices, the validator context, the forced decisions, follow-up
 * limits, the writing stage (writer -> validators -> repair -> finalize) and the
 * builders of the turn record and the legacy-column patch. Everything
 * impure is injected through `EngineDeps`; nothing here imports WS2/WS3 modules.
 */

import { questionSentences } from "../core/validators/questions";
import { REPAIR_SOFT_CODES } from "../core/validators/echo";
import { blockingViolations, salvageBubbles } from "../core/validators/salvage";
import type { LockHandle } from "../ports/lock";
import type { SpecialistCtx, WriterInput } from "../agents/types";
import type {
  ConversationState,
  EngineKind,
  LlmUsage,
  NextAction,
  OrchestratorDecision,
  RunMode,
  TurnRecord,
  ValidationResult,
  WriterBrief,
} from "../core/types";
import { normalizeText } from "../decide";
import type { EffectiveHarness } from "../harness/schema";
import type { CalendarPort } from "../ports/calendar";
import type { LegacyConversationPatch, LessonRow, SetterStageName } from "../ports/store";
import type { ThreadMessage } from "../thread";
import type { EngineDeps, EngineOptions, TurnJob, UsageWithCost, ValidatorCtxLike } from "./deps";

// ─── Lessons ─────────────────────────────────────────────────────────────────

/**
 * The lessons block of one agent: at most `maxRules` rules and `maxExamples`
 * worked examples (the store already orders them by priority). Null when empty.
 * `target` filters defensively: a row for the other agent is left out.
 */
export function formatLessons(
  rows: LessonRow[],
  target: "orchestrator" | "writer",
  limits: Pick<EngineOptions, "maxLessonRules" | "maxLessonExamples">
): string | null {
  const mine = rows.filter((r) => r.target === null || r.target === target);
  const rules = mine
    .filter((r) => r.kind === "RULE" && r.text.trim())
    .slice(0, limits.maxLessonRules)
    .map((r) => `- ${r.text.trim()}`);
  const examples = mine
    .filter((r) => r.kind === "EXAMPLE" && r.reply?.trim())
    .slice(0, limits.maxLessonExamples)
    .map((r, i) => `Ejemplo ${i + 1}. Situación: ${r.text.trim()}\nRespuesta buena:\n${(r.reply ?? "").trim()}`);
  if (!rules.length && !examples.length) return null;
  return [
    "## Correcciones aprendidas",
    "Salen de borradores que la persona que lleva la cuenta corrigió. Mandan sobre lo anterior si chocan, salvo las reglas de seguridad.",
    ...(rules.length ? ["", "Reglas:", ...rules] : []),
    ...(examples.length ? ["", "Ejemplos (imita el tono y la forma, no copies los datos):", "", examples.join("\n\n")] : []),
  ].join("\n");
}

// ─── Thread helpers ──────────────────────────────────────────────────────────

/** Incoming messages after our last outgoing one (what the person wrote since we last spoke). */
export function pendingInbound(thread: ThreadMessage[]): ThreadMessage[] {
  const lastOutgoing = thread.map((m) => m.direction).lastIndexOf("outgoing");
  return thread.slice(lastOutgoing + 1).filter((m) => m.direction === "incoming");
}

export function pendingInboundText(thread: ThreadMessage[]): string {
  return pendingInbound(thread)
    .map((m) => m.text)
    .filter(Boolean)
    .join("\n");
}

export function lastOutgoingAt(thread: ThreadMessage[]): Date | null {
  const last = [...thread].reverse().find((m) => m.direction === "outgoing");
  return last ? last.createdAt : null;
}

export function lastIncomingMessage(thread: ThreadMessage[]): ThreadMessage | null {
  return [...thread].reverse().find((m) => m.direction === "incoming") ?? null;
}

/** Time of the newest message of any direction (the fallback for an empty thread): the owner check looks for hand-typed messages after it. */
export function newestAt(thread: ThreadMessage[], fallback: Date): Date {
  if (!thread.length) return fallback;
  return new Date(Math.max(...thread.map((m) => m.createdAt.getTime())));
}

/** The slice of the thread the agents read (`runtime.historyWindow`). */
export function windowThread(thread: ThreadMessage[], harness: EffectiveHarness): ThreadMessage[] {
  const n = Math.max(1, harness.runtime.historyWindow);
  return thread.slice(-n);
}

export const WRITER_RECENT_MESSAGES = 10;

const CALL_WORDS =
  /\b(llamada|llamarnos|llamarme|llamame|videollamada|agendar|agenda|reservar|reserva|cita|call|reunion|hablar contigo|hablar con vosotros|hablar por telefono|(la|lo) quiero|como (la|lo) (compro|consigo|pago)|donde (la|lo) (compro|consigo)|(pasame|mandame|enviame) (el )?(enlace|link)|quiero (comprarla|comprarlo|la guia|el enlace|el link))\b/;

/**
 * Heuristic: did the person ask for a call themselves? (the policy treats an
 * inbound booking request differently from one the setter suggested.)
 */
export function leadAskedForCall(text: string): boolean {
  return CALL_WORDS.test(normalizeText(text));
}

/** Setter follow-ups already sent: groups of outgoing messages after the person's last one, minus the reply itself. */
export function countFollowUpsSent(thread: ThreadMessage[], gapMs = 30 * 60_000): number {
  const lastIncoming = thread.map((m) => m.direction).lastIndexOf("incoming");
  const after = thread.slice(lastIncoming + 1).filter((m) => m.direction === "outgoing");
  let groups = 0;
  let previous = Number.NEGATIVE_INFINITY;
  for (const m of after) {
    if (m.createdAt.getTime() - previous > gapMs) groups++;
    previous = m.createdAt.getTime();
  }
  return Math.max(0, groups - 1);
}

// ─── Decisions ───────────────────────────────────────────────────────────────

/** Actions whose message must come from the writer (they need a brief). */
export const WRITING_ACTIONS: ReadonlySet<string> = new Set(["REPLY", "OFFER_BOOKING", "SEND_BOOKING_LINK", "PROPOSE_SLOTS"]);

/**
 * A hand-off under a harness rule: undefined = not a rule hand-off (the writer writes as usual);
 * a string = the rule's fixed message, sent verbatim; null = the rule hands off in silence.
 */
export function fixedHandoffMessage(decision: OrchestratorDecision, harness: EffectiveHarness): string | null | undefined {
  if (decision.nextAction !== "HANDOFF" || !decision.handoffRuleId) return undefined;
  const rule = harness.rules.handoff.find((r) => r.id === decision.handoffRuleId);
  if (!rule) return undefined;
  // The crisis rule's text has Spain's lines (112 / 024): any other locale gets its own help lines.
  if (rule.id === "crisis" && harness.client.locale !== "es-ES") {
    const local = harness.safety.crisisLines[harness.client.locale];
    if (local) return local;
  }
  return rule.message;
}

/** Whether the action ends in a written message: the writing actions, or any other that came with a brief. */
export function needsWriting(decision: OrchestratorDecision): boolean {
  if (decision.nextAction === "NO_REPLY" || decision.nextAction === "SCHEDULE_FOLLOWUP") return false;
  return decision.brief !== null;
}

export function confirmedNameOf(state: ConversationState, decision: OrchestratorDecision): string | null {
  if (decision.name.status === "confirmed" && decision.name.candidate) return decision.name.candidate;
  return state.name.status === "confirmed" ? state.name.value : null;
}

export function buildValidatorCtx(args: {
  harness: EffectiveHarness;
  brief: WriterBrief;
  state: ConversationState;
  decision: OrchestratorDecision;
  thread: ThreadMessage[];
  now: Date;
}): ValidatorCtxLike {
  return {
    harness: args.harness,
    brief: args.brief,
    confirmedName: confirmedNameOf(args.state, args.decision),
    lastOutgoingAt: lastOutgoingAt(args.thread),
    now: args.now,
    ownerName: args.harness.client.ownerName,
    previousQuestions: previousQuestions(args.thread),
    previousOutgoing: args.thread.filter((m) => m.direction === "outgoing" && m.text).map((m) => m.text ?? ""),
    lastInbound: pendingInboundText(args.thread),
  };
}

/**
 * First v2 turn of a conversation the account already had by hand: at least two account
 * messages and one answer from the person before the message that triggers this turn.
 */
export function isTakeover(state: ConversationState, thread: ThreadMessage[]): boolean {
  if (state.turns > 0) return false;
  const pending = new Set(pendingInbound(thread).map((m) => m.id));
  const before = thread.filter((m) => !pending.has(m.id));
  return before.filter((m) => m.direction === "outgoing").length >= 2 && before.some((m) => m.direction === "incoming");
}

/** The questions the account already asked (outgoing messages, oldest first). */
export function previousQuestions(thread: ThreadMessage[]): string[] {
  return thread
    .filter((m) => m.direction === "outgoing" && m.text)
    .flatMap((m) => questionSentences(m.text ?? ""));
}

/**
 * The decision for a turn the safety net takes over (crisis or minor): hand off,
 * keep the phase and everything the state knew, no brief (the harness text is the message).
 */
export function buildForcedDecision(args: {
  state: ConversationState;
  action: NextAction;
  flag: string;
  reason: string;
  phaseReason: string;
  /** The brief to write from (a scheduled follow-up); null for hand-offs without a message. */
  brief?: WriterBrief | null;
}): OrchestratorDecision {
  const { state } = args;
  return {
    phase: state.phase,
    phaseReason: args.phaseReason,
    scoreBreakdown: [],
    facts: { pains: [], desires: [], objections: [] },
    offerFit: state.offerFit,
    commitment: state.commitment,
    name: { candidate: state.name.value, status: state.name.status },
    sensitiveFlags: args.flag ? [args.flag] : [],
    nextAction: args.action,
    specialist: null,
    brief: args.brief ?? null,
    booking: null,
    followUp: null,
    ownerNotice: null,
    reason: args.reason,
    rollingSummary: state.rollingSummary,
  };
}

/** The state's score breakdown as the entries `computeScore` takes. */
export function breakdownEntries(state: ConversationState): Array<{ criterionId: string; value: number; evidence: string }> {
  return Object.entries(state.scoreBreakdown).map(([criterionId, e]) => ({ criterionId, value: e.value, evidence: e.evidence }));
}

// ─── Harness helpers ─────────────────────────────────────────────────────────

/** Published version of the client layer, or null when the client came from files or the environment. */
export function clientHarnessVersion(harness: EffectiveHarness): number | null {
  return harness.sources.find((s) => s.layer === "client")?.version ?? null;
}

/** Harness links (by placeholder name) that the account already sent in this thread, campaign DMs included. */
export function alreadySentLinkNames(thread: ThreadMessage[], harness: EffectiveHarness): string[] {
  const outgoing = thread.filter((m) => m.direction === "outgoing").map((m) => m.text ?? "");
  return Object.entries(harness.links)
    .filter(([, url]) => Boolean(url) && outgoing.some((text) => text.includes(url as string)))
    .map(([name]) => name);
}

/** The person asks for the link again («pásame el enlace», «no me abre», «otra vez»). */
const ASKS_FOR_LINK = /(enlace|link|no\s+(me\s+)?(llega|abre|funciona|carga|sale)|otra\s+vez|de\s+nuevo|p[aá]same|m[aá]ndame|env[ií]ame|d[oó]nde\s+(est[aá]|la\s+compro|lo\s+compro))/iu;

/**
 * Drops from the brief the links already sent in the thread, so the writer does not send
 * the same guide or page twice in a row. They stay when the person asks for the link again.
 */
export function withoutResentLinks(brief: WriterBrief, thread: ThreadMessage[], harness: EffectiveHarness): WriterBrief {
  if (brief.links.length === 0) return brief;
  if (ASKS_FOR_LINK.test(pendingInboundText(thread))) return brief;
  const sent = new Set(alreadySentLinkNames(thread, harness));
  const bare = (name: string) => name.replace(/^\{+|\}+$/g, "");
  const kept = brief.links.filter((name) => !sent.has(bare(name)));
  if (kept.length === brief.links.length) return brief;
  const dropped = brief.links.filter((name) => sent.has(bare(name))).map(bare);
  return {
    ...brief,
    links: kept,
    mustAvoid: [...brief.mustAvoid, `No vuelvas a mandar ni a prometer ${dropped.join(", ")}: ya se lo mandaste en esta conversación.`],
  };
}

/**
 * With `writer.questionWithLink`, the message that sends the link always ends with a question:
 * when the orchestrator left the brief without one, the harness's question intent goes in.
 */
export function withLinkQuestion(brief: WriterBrief, harness: EffectiveHarness): WriterBrief {
  const intent = harness.writer.questionWithLink;
  if (!intent || brief.intent !== "send_link" || brief.question) return brief;
  return { ...brief, question: intent };
}

/**
 * She has just written her e-mail or phone after saying yes to the waitlist: she always gets
 * an answer confirming it. A SCHEDULE_FOLLOWUP / NO_REPLY (silence now) becomes REPLY; a
 * reminder the orchestrator planned stays.
 */
export function confirmWaitlistContact(
  decision: OrchestratorDecision,
  state: ConversationState,
  inboundText: string,
  extract: ((text: string) => { email?: string; phone?: string }) | undefined
): { decision: OrchestratorDecision; changed: boolean } {
  if (!extract || (decision.nextAction !== "SCHEDULE_FOLLOWUP" && decision.nextAction !== "NO_REPLY")) return { decision, changed: false };
  const consent = decision.waitlistConsent === true || Boolean(state.waitlist?.consentAt);
  const got = extract(inboundText);
  if (!consent || (!got.email && !got.phone)) return { decision, changed: false };
  const goal = "Confirmar en una frase corta y cálida que ya queda apuntada a la lista de espera y que la avisarás la primera.";
  const brief: WriterBrief = decision.brief
    ? { ...decision.brief, intent: "reply", question: null, links: [] }
    : {
        intent: "reply",
        goal,
        acknowledge: "",
        keyPoints: [goal],
        question: null,
        facts: [],
        links: [],
        slots: [],
        nameAction: "none",
        addressAs: null,
        greeting: "none",
        tone: "breve, cercano y alegre",
        maxBubbles: 1,
        mustAvoid: ["No volver a mandar enlaces", "No hacer preguntas", "No repetir lo que ya se dijo"],
      };
  return { decision: { ...decision, nextAction: "REPLY", brief }, changed: true };
}

/** Whether any bubble carries one of the harness's links (the legacy `linkSent` column). */
export function carriesHarnessLink(bubbles: string[], harness: EffectiveHarness): boolean {
  const urls = Object.values(harness.links).filter(Boolean);
  return bubbles.some((b) => urls.some((url) => b.includes(url)));
}

/** The offer a decision refers to (booking request first, then the fit), if the harness has it. */
export function offerOf(decision: OrchestratorDecision, harness: EffectiveHarness) {
  const id = decision.booking?.offerId ?? decision.offerFit.offerId;
  return id ? (harness.offers.find((o) => o.id === id) ?? null) : null;
}

/** The legacy `program` column: the offer id, "no_encaja", or null while undecided. */
export function legacyProgram(decision: OrchestratorDecision): string | null {
  if (decision.offerFit.status === "not_fit") return "no_encaja";
  if (decision.offerFit.status === "fit" && decision.offerFit.offerId) return decision.offerFit.offerId.slice(0, 60);
  return null;
}

// ─── Follow-up limits ────────────────────────────────────────────────────────

const HOUR_MS = 3_600_000;

export function followUpJobId(conversationId: string): string {
  return `setter_followup_${conversationId}`;
}

/**
 * The decision with its follow-up brought within the harness limits: the wait is
 * clamped to [minHours, maxHours], and the follow-up is dropped when the maximum
 * is already reached or it would fall outside Meta's 24 h window.
 */
export function normalizeFollowUp(args: {
  decision: OrchestratorDecision;
  harness: EffectiveHarness;
  thread: ThreadMessage[];
  now: Date;
  lastInboundAt: Date | null;
  windowMarginMs: number;
}): OrchestratorDecision {
  const { decision, harness } = args;
  if (!decision.followUp) return decision;
  const limits = harness.runtime.followUps;
  const drop = { ...decision, followUp: null };
  if (limits.max <= 0 || countFollowUpsSent(args.thread) >= limits.max) return drop;
  const hours = Math.min(Math.max(decision.followUp.afterHours, limits.minHours), Math.max(limits.minHours, limits.maxHours));
  if (args.lastInboundAt) {
    const deadline = args.lastInboundAt.getTime() + 24 * HOUR_MS - args.windowMarginMs;
    if (args.now.getTime() + hours * HOUR_MS > deadline) return drop;
  }
  return { ...decision, followUp: { ...decision.followUp, afterHours: hours } };
}

// ─── Writing stage (shared by the turn pipeline and the follow-up) ───────────

/** A failure that is not worth retrying: the turn ends in a hand-off. */
export class TurnFailure extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "TurnFailure";
  }
}

export type WriteDeps = Pick<
  EngineDeps,
  "ports" | "calendarFor" | "getWriter" | "repairWriterOutput" | "validateBubbles" | "sanitizeBubbles" | "finalizeBubbles" | "withRetry" | "estimateCostMicroUsd"
>;

export interface WriteArgs {
  harness: EffectiveHarness;
  state: ConversationState;
  decision: OrchestratorDecision;
  thread: ThreadMessage[];
  now: Date;
  lessons: string | null;
  accountKey: string;
  resourceUrl: string | null;
  /** SetterConversation.id, put in Calendly links as utm_content to trace bookings back. */
  trackingId?: string | null;
  retryDelaysMs: number[];
  /** Filled with every LLM call of the stage, cost included. */
  usage: UsageWithCost[];
}

export interface WriteResult {
  /** The decision, with the booking brief resolved (slots or link). */
  decision: OrchestratorDecision;
  bubbles: string[];
  validation: ValidationResult;
  repaired: boolean;
  /** True when the draft cannot go out: what is left breaks more than style and could not be saved (validators/salvage.ts). */
  blocked: boolean;
}

export function recordUsage(usage: UsageWithCost[], calls: LlmUsage[], deps: Pick<EngineDeps, "estimateCostMicroUsd">, harness: EffectiveHarness): void {
  for (const u of calls) usage.push({ ...u, costMicroUsd: deps.estimateCostMicroUsd(u, harness) });
}

/**
 * PROPOSE_SLOTS gets real free slots from the calendar; with none (or without a
 * calendar, or on error) it becomes SEND_BOOKING_LINK. SEND_BOOKING_LINK always
 * carries the offer's link placeholder.
 */
export async function resolveBooking(decision: OrchestratorDecision, harness: EffectiveHarness, calendar: CalendarPort): Promise<OrchestratorDecision> {
  const brief = decision.brief;
  if (!brief) return decision;
  const offer = offerOf(decision, harness);
  const withLink = (d: OrchestratorDecision, b: WriterBrief): OrchestratorDecision => {
    const links = offer && !b.links.includes(offer.booking.linkPlaceholder) ? [...b.links, offer.booking.linkPlaceholder] : b.links;
    return { ...d, brief: { ...b, links } };
  };
  if (decision.nextAction === "SEND_BOOKING_LINK") return withLink(decision, brief);
  if (decision.nextAction !== "PROPOSE_SLOTS") return decision;

  let slots: string[] = [];
  if (offer && offer.booking.calendar === "calendly") {
    try {
      slots = await calendar.freeSlots({ offerId: offer.id, linkPlaceholder: offer.booking.linkPlaceholder, timeZone: harness.client.timeZone, max: 3 });
    } catch (error) {
      console.error("[setter-v2] free slots failed:", error instanceof Error ? error.message : error);
    }
  }
  if (slots.length) return { ...decision, brief: { ...brief, slots } };
  return withLink({ ...decision, nextAction: "SEND_BOOKING_LINK" }, { ...brief, intent: "send_link", slots: [] });
}

/** Writer -> validators -> repair -> sanitize -> second repair if still needed -> salvage -> finalize. Never sends anything. */
export async function writeStage(args: WriteArgs, deps: WriteDeps): Promise<WriteResult> {
  const { harness } = args;
  const decision = await resolveBooking(args.decision, harness, deps.calendarFor ? deps.calendarFor(harness) : deps.ports.calendar);
  const planned = decision.brief;
  if (!planned) throw new TurnFailure("brief_missing", `La acción ${decision.nextAction} necesita un brief y no lo trae.`);
  const brief = withLinkQuestion(withoutResentLinks(planned, args.thread, harness), harness);

  const input: WriterInput = { brief, recent: args.thread.slice(-WRITER_RECENT_MESSAGES), ownerName: harness.client.ownerName };
  const ctx: SpecialistCtx = { harness, llm: deps.ports.llm, lessons: args.lessons, accountKey: args.accountKey };
  const retry = { delaysMs: args.retryDelaysMs, sleep: (ms: number) => deps.ports.clock.sleep(ms) };
  const vctx = buildValidatorCtx({ harness, brief, state: args.state, decision, thread: args.thread, now: args.now });

  const first = await deps.withRetry(() => deps.getWriter(decision.specialist).run(input, ctx), retry);
  recordUsage(args.usage, first.usage, deps, harness);
  let output = first.output;
  let validation = deps.validateBubbles(output.bubbles, vctx);
  let repaired = false;
  // Hard violations, and the soft echo/repetition ones (they never block, but deserve the rewrite).
  const toRepair = validation.violations.filter((v) => v.severity === "hard" || REPAIR_SOFT_CODES.has(v.code));
  if (toRepair.length) {
    const fixed = await deps.withRetry(() => deps.repairWriterOutput(input, output, toRepair, ctx), retry);
    recordUsage(args.usage, fixed.usage, deps, harness);
    output = fixed.output;
    repaired = true;
    validation = deps.validateBubbles(output.bubbles, vctx);
  }
  // Deterministic last-resort fixes (stray emojis, an extra question…), then judge what would really go out.
  let cleaned = deps.sanitizeBubbles(output.bubbles, vctx);
  validation = deps.validateBubbles(cleaned, vctx);

  // Still a hard violation: one more rewrite. It is extra, so if it fails the draft we have stands.
  if (!validation.ok) {
    try {
      const again = await deps.repairWriterOutput(input, { ...output, bubbles: cleaned }, validation.violations.filter((v) => v.severity === "hard"), ctx);
      recordUsage(args.usage, again.usage, deps, harness);
      repaired = true;
      const retried = deps.sanitizeBubbles(again.output.bubbles, vctx);
      const check = deps.validateBubbles(retried, vctx);
      if (check.ok || blockingViolations(check).length <= blockingViolations(validation).length) {
        cleaned = retried;
        validation = check;
      }
    } catch (error) {
      console.error("[setter-v2] second repair failed:", error instanceof Error ? error.message : error);
    }
  }
  // Style alone never silences the person; other faults lose the sentence, and only then the draft.
  if (blockingViolations(validation).length) {
    const saved = salvageBubbles(cleaned, (b) => deps.validateBubbles(b, vctx));
    // A link that had to go out must not disappear with the sentence (the stage would say it was sent).
    const losesLink = brief.links.some((l) => cleaned.join("\n").includes(l) && !saved?.join("\n").includes(l));
    if (saved && !losesLink) {
      cleaned = saved;
      validation = deps.validateBubbles(cleaned, vctx);
    }
  }
  const bubbles = deps.finalizeBubbles(cleaned, harness, { resourceUrl: args.resourceUrl, trackingId: args.trackingId });
  return { decision, bubbles, validation, repaired, blocked: blockingViolations(validation).length > 0 };
}

// ─── Persistence builders ────────────────────────────────────────────────────

export function engineKindFor(mode: RunMode): EngineKind {
  return mode === "SHADOW" ? "SHADOW" : "V2";
}

/** What a sent (or aborted) LIVE turn writes into the legacy SetterConversation columns; null for dry runs and shadows. */
export function legacyPatchFor(args: {
  mode: RunMode;
  decision: OrchestratorDecision;
  outcome: string;
  sent: Array<{ text: string; messageId: string | null }>;
  handoffReason: string | null;
  harness: EffectiveHarness;
  lastInbound: ThreadMessage | null;
  now: Date;
  stageMoves: SetterStageName[];
}): LegacyConversationPatch | null {
  if (args.mode !== "LIVE") return null;
  const { decision, sent } = args;
  const patch: LegacyConversationPatch = { phase: decision.phase };
  const program = legacyProgram(decision);
  if (program) patch.program = program;
  if (args.lastInbound) patch.lastIncomingAt = args.lastInbound.createdAt;
  if (sent.length) {
    const texts = sent.map((s) => s.text);
    patch.turnsIncrement = 1;
    patch.lastReplyAt = args.now;
    patch.appendSentTexts = texts;
    patch.appendSentMessageIds = sent.map((s) => s.messageId).filter((id): id is string => Boolean(id));
    if (carriesHarnessLink(texts, args.harness)) patch.linkSent = true;
  }

  if (args.outcome === "OWNER_TOOK_OVER") {
    Object.assign(patch, { status: "OWNER_TOOK_OVER", statusReason: "owner_typed", stage: "HANDED_OFF", stageReason: "la cuenta escribió a mano" });
  } else if (args.outcome === "HANDOFF") {
    const reason = args.handoffReason ?? decision.reason;
    Object.assign(patch, { status: "HANDED_OFF", statusReason: reason, stage: "HANDED_OFF", stageReason: reason });
  } else {
    if (args.outcome === "CLOSED") Object.assign(patch, { status: "CLOSED", statusReason: decision.reason });
    const move = args.stageMoves.at(-1);
    if (move) Object.assign(patch, { stage: move, stageReason: decision.reason });
  }
  return patch;
}

export function buildTurnRecord(args: {
  job: Pick<TurnJob, "instagramAccountId" | "triggerMessageId" | "jobId" | "mode">;
  conversationId: string;
  harness: EffectiveHarness;
  stateBefore: ConversationState;
  stateAfter: ConversationState | null;
  decision: unknown;
  brief: WriterBrief | null;
  bubbles: string[];
  validation: ValidationResult;
  repaired: boolean;
  outcome: string;
  error: string | null;
  latencyMs: number;
}): TurnRecord {
  return {
    conversationId: args.conversationId,
    instagramAccountId: args.job.instagramAccountId,
    triggerMessageId: args.job.triggerMessageId,
    jobId: args.job.jobId,
    mode: args.job.mode,
    engine: engineKindFor(args.job.mode),
    harnessHash: args.harness.hash,
    harnessVersion: clientHarnessVersion(args.harness),
    phaseBefore: args.stateBefore.phase,
    phaseAfter: (args.stateAfter ?? args.stateBefore).phase,
    scoreBefore: args.stateBefore.score,
    scoreAfter: (args.stateAfter ?? args.stateBefore).score,
    decision: args.decision,
    brief: args.brief,
    bubbles: args.bubbles,
    validation: args.validation,
    repaired: args.repaired,
    outcome: args.outcome,
    error: args.error,
    latencyMs: Math.max(0, Math.round(args.latencyMs)),
  };
}

// ─── Lock ────────────────────────────────────────────────────────────────────

export function turnLockKey(accountId: string, participantId: string): string {
  return `setter:lock:${accountId}:${participantId}`;
}

export interface LockRenewal {
  isLost(): boolean;
  stop(): void;
}

/** Renews the lock every `renewEveryMs` while the work runs; remembers when it was lost. */
export function keepLockAlive(lock: LockHandle, opts: Pick<EngineOptions, "lockTtlMs" | "renewEveryMs">): LockRenewal {
  let lost = false;
  const timer = setInterval(() => {
    lock
      .renew(opts.lockTtlMs)
      .then((ok) => {
        if (!ok) lost = true;
      })
      .catch(() => {
        lost = true;
      });
  }, opts.renewEveryMs);
  if (typeof timer === "object" && "unref" in timer) timer.unref();
  return { isLost: () => lost, stop: () => clearInterval(timer) };
}
