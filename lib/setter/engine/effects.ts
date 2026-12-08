/**
 * Setter v2 engine — side effects of a turn, by run mode.
 *
 *  - LIVE: wait the humanize delay, then send the bubbles one by one with a typing
 *    pause and an owner check before each; notify the owner on hand-offs, call
 *    requests and notices. If the owner types by hand meanwhile, the rest is not sent.
 *  - DRY_RUN: nothing is sent; the draft goes to the reviewer (legacy DRAFT event + email).
 *  - SHADOW: nothing happens at all.
 *
 * Alerts never carry what the person wrote or health facts: who, why, a link, and
 * for a call request the availability, time zone and email she gave for the booking.
 */

import type { OrchestratorDecision, RunMode } from "../core/types";
import type { EffectiveHarness } from "../harness/schema";
import type { AlertLink, AlertMessage } from "../ports/alerts";
import type { ThreadMessage } from "../thread";
import { typingDelayMs } from "../typing";
import { newestAt, offerOf } from "./context";
import type { ConversationRecord, EngineDeps, TurnJob, TurnOutcomeName } from "./deps";

export interface EffectsInput {
  mode: RunMode;
  job: TurnJob;
  harness: EffectiveHarness;
  /** The final decision (policy applied, validator fallback applied). */
  decision: OrchestratorDecision;
  /** Final bubbles; empty when there is nothing to say. */
  bubbles: string[];
  /** The thread the decision was made on. */
  thread: ThreadMessage[];
  conversation: ConversationRecord;
  now: Date;
  /** Humanize delay still to wait before the first bubble (LIVE). */
  waitMs: number;
  /** True once the lock was lost: the turn stops sending. */
  isLockLost: () => boolean;
}

export interface SentBubble {
  text: string;
  messageId: string | null;
}

export interface EffectsResult {
  outcome: TurnOutcomeName;
  sent: SentBubble[];
  ownerTookOver: boolean;
  /** Set when the send failed for good (Instagram refused) and the turn became a hand-off. */
  handoffReason: string | null;
}

type EffectDeps = Pick<EngineDeps, "ports" | "drafts" | "links" | "toLegacyReply" | "random">;

const RECENT_INCOMING = 3;

export async function deliverTurn(input: EffectsInput, deps: EffectDeps): Promise<EffectsResult> {
  if (input.mode === "SHADOW") return { outcome: "SHADOWED", sent: [], ownerTookOver: false, handoffReason: null };
  if (input.mode === "DRY_RUN") return reviewDraft(input, deps);
  return sendLive(input, deps);
}

// ─── LIVE ────────────────────────────────────────────────────────────────────

async function sendLive(input: EffectsInput, deps: EffectDeps): Promise<EffectsResult> {
  const { job, decision } = input;
  const sendOutcome = await sendBubbles(input, deps);
  if (sendOutcome.ownerTookOver) {
    return { outcome: "OWNER_TOOK_OVER", sent: sendOutcome.sent, ownerTookOver: true, handoffReason: null };
  }
  if (sendOutcome.refusedStatus !== null) {
    const reason = `Instagram no me deja escribir (error ${sendOutcome.refusedStatus})`;
    await notifyHandoff(input, deps, reason, "owner");
    return { outcome: "HANDOFF", sent: sendOutcome.sent, ownerTookOver: false, handoffReason: reason };
  }

  const sent = sendOutcome.sent;
  switch (decision.nextAction) {
    case "HANDOFF":
      await notifyHandoff(input, deps, decision.reason, "owner");
      return result("HANDOFF", sent);
    case "REQUEST_SLOT":
      await deps.ports.alerts.notifyOwner(job.instagramAccountId, slotRequestMessage(input, deps));
      await notifyOwnerNotice(input, deps);
      return result("BOOKING_REQUESTED", sent);
    case "CLOSE":
      await notifyOwnerNotice(input, deps);
      return result("CLOSED", sent);
    case "NO_REPLY":
      return result("NO_REPLY", sent);
    case "SCHEDULE_FOLLOWUP":
      return result("FOLLOWUP_SCHEDULED", sent);
    default:
      await notifyOwnerNotice(input, deps);
      return result(sent.length ? "SENT" : "NO_REPLY", sent);
  }
}

function result(outcome: TurnOutcomeName, sent: SentBubble[]): EffectsResult {
  return { outcome, sent, ownerTookOver: false, handoffReason: null };
}

interface SendOutcome {
  sent: SentBubble[];
  ownerTookOver: boolean;
  /** HTTP status when the channel refused a bubble for good (4xx); null otherwise. */
  refusedStatus: number | null;
}

async function sendBubbles(input: EffectsInput, deps: EffectDeps): Promise<SendOutcome> {
  const { job, bubbles, harness, thread } = input;
  const { channel, clock } = deps.ports;
  const sent: SentBubble[] = [];
  if (!bubbles.length) return { sent, ownerTookOver: false, refusedStatus: null };

  const sinceIso = newestAt(thread, input.now).toISOString();
  const random = deps.random ?? Math.random;
  if (input.waitMs > 0) await clock.sleep(input.waitMs);

  for (const [index, text] of bubbles.entries()) {
    if (index > 0) {
      const pause = typingPause(text, harness, random);
      if (pause > 0) await clock.sleep(pause);
    }
    if (input.isLockLost()) throw new Error("setter lock lost while sending");
    if (await ownerWrote(deps, job, sinceIso)) return { sent, ownerTookOver: true, refusedStatus: null };
    try {
      const { messageId } = await channel.send(job.instagramAccountId, job.participantId, text, `setterv2:${job.jobId}:${index}`);
      sent.push({ text, messageId });
    } catch (error) {
      const status = permanentStatus(error);
      if (status === null) throw error;
      return { sent, ownerTookOver: false, refusedStatus: status };
    }
  }
  return { sent, ownerTookOver: false, refusedStatus: null };
}

/** Typing pause before a bubble; the harness jitter replaces typing.ts's fixed ±15 %. */
function typingPause(text: string, harness: EffectiveHarness, random: () => number): number {
  const { charsPerSecond, minMs, maxMs, jitter } = harness.runtime.typing;
  // typingDelayMs scales by 0.85 + r * 0.3; map r so the factor becomes 1 - jitter + 2 * jitter * random().
  const adapted = () => (1 - jitter + 2 * jitter * random() - 0.85) / 0.3;
  return typingDelayMs(text, { minMs, charsPerSecond, maxMs }, adapted);
}

async function ownerWrote(deps: EffectDeps, job: TurnJob, sinceIso: string): Promise<boolean> {
  try {
    return await deps.ports.channel.ownerWroteSince(job.instagramAccountId, job.participantId, sinceIso);
  } catch (error) {
    // Same as legacy: if the thread cannot be read, the reply goes out.
    console.error("[setter-v2] could not check the thread before a bubble:", error instanceof Error ? error.message : error);
    return false;
  }
}

/** 4xx status of a send error (a refusal that retrying cannot fix), or null for anything else. */
export function permanentStatus(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const rec = error as { code?: unknown; status?: unknown };
  for (const value of [rec.code, rec.status]) {
    if (typeof value === "number" && value >= 400 && value < 500) return value;
  }
  return null;
}

// ─── Alerts ──────────────────────────────────────────────────────────────────

function who(job: TurnJob): string {
  return job.participantUsername ? `@${job.participantUsername}` : "alguien";
}

function dmLinks(input: EffectsInput, deps: EffectDeps): AlertLink[] {
  return [{ label: "Abrir el DM", url: deps.links.dm(input.job.participantUsername) }];
}

async function notifyHandoff(input: EffectsInput, deps: EffectDeps, reason: string, target: "owner" | "reviewer"): Promise<void> {
  const dry = input.mode === "DRY_RUN";
  const message: AlertMessage = {
    text: `${dry ? "[PRUEBA] " : ""}Setter: ${who(input.job)} necesita que le atiendas tú. Motivo: ${reason}.`,
    subject: `${dry ? "[PRUEBA] " : ""}Setter: ${who(input.job)} necesita atención`,
    links: dmLinks(input, deps),
    urgent: !dry,
  };
  const send = dry || target === "reviewer" ? deps.ports.alerts.notifyReviewer : deps.ports.alerts.notifyOwner;
  await send(input.job.instagramAccountId, message);
}

/** What the owner needs to book the call (never health facts). */
function slotLines(input: EffectsInput): string[] {
  const { decision, harness } = input;
  const booking = decision.booking;
  const offer = offerOf(decision, harness);
  return [
    ...(offer ? [`Programa: ${offer.name}. ${decision.reason}`] : [`Motivo: ${decision.reason}`]),
    `Disponibilidad: ${booking?.availabilityText.trim() || "no la ha dicho"}`,
    `Zona horaria: ${booking?.timeZone.trim() || "no la ha dicho"}`,
    `Correo: ${booking?.email.trim() || "no lo ha dado"}`,
  ];
}

function slotRequestMessage(input: EffectsInput, deps: EffectDeps): AlertMessage {
  const { job, conversation, harness, decision } = input;
  const offer = offerOf(decision, harness);
  const again = conversation.stage === "SLOT_REQUESTED";
  const call = deps.links.call(conversation.conversationId);
  return {
    subject: `${again ? "Datos nuevos · " : ""}Llamada: ${who(job)}${offer ? ` (${offer.id})` : ""}`,
    text: `Setter: ${who(job)} quiere la llamada. Agéndala y confírmasela por DM.`,
    details: [...slotLines(input), `DM: ${deps.links.dm(job.participantUsername)}`],
    links: [...(call ? [{ label: "Llamada confirmada / No encaja", url: call }] : []), ...dmLinks(input, deps)],
  };
}

/** Something the owner should know although the setter carries on ("toma medicación"). */
async function notifyOwnerNotice(input: EffectsInput, deps: EffectDeps): Promise<void> {
  const notice = input.decision.ownerNotice?.trim();
  if (!notice) return;
  await deps.ports.alerts.notifyOwner(input.job.instagramAccountId, {
    subject: `Para que lo sepas: ${who(input.job)}`,
    text: `Setter: sigo con ${who(input.job)}, pero para que lo sepas: ${notice}.`,
    links: dmLinks(input, deps),
  });
}

// ─── DRY_RUN ─────────────────────────────────────────────────────────────────

function recentIncoming(thread: ThreadMessage[]): string[] {
  return thread
    .filter((m) => m.direction === "incoming")
    .slice(-RECENT_INCOMING)
    .map((m) => m.text || (m.hasAttachments ? "[audio, foto o archivo sin texto]" : ""))
    .filter(Boolean);
}

/** The would-be side effects, as lines for the reviewer's email. */
function wouldDo(input: EffectsInput): string[] {
  const { decision, harness } = input;
  const owner = harness.client.ownerName;
  const lines: string[] = [];
  if (decision.nextAction === "REQUEST_SLOT") lines.push(`A ${owner} le llegaría la petición de llamada:`, ...slotLines(input));
  if (decision.ownerNotice?.trim()) lines.push(`A ${owner} le llegaría este aviso: ${decision.ownerNotice.trim()}`);
  if (decision.nextAction === "HANDOFF") lines.push(`Pasaría la conversación a ${owner}: ${decision.reason}`);
  if (decision.nextAction === "SCHEDULE_FOLLOWUP" && decision.followUp) {
    lines.push(`Programaría un seguimiento dentro de ${decision.followUp.afterHours} h.`);
  }
  return lines;
}

async function reviewDraft(input: EffectsInput, deps: EffectDeps): Promise<EffectsResult> {
  const { job, decision, harness, conversation } = input;
  const reply = deps.toLegacyReply(decision, input.bubbles);
  const eventId = await deps.drafts.record({
    conversationId: conversation.conversationId,
    instagramAccountId: job.instagramAccountId,
    participantId: job.participantId,
    reply,
    context: recentIncoming(input.thread),
  });
  const review = eventId ? deps.links.review(eventId) : null;
  const lessons = deps.links.lessons(job.instagramAccountId);
  const bubbleText = input.bubbles.map((m) => `«${m}»`).join("\n");
  const program = offerOf(decision, harness)?.id;
  await deps.ports.alerts.notifyReviewer(job.instagramAccountId, {
    subject: `[PRUEBA] Borrador para ${who(job)} (${decision.phase})`,
    text: `[PRUEBA] Setter → ${who(job)} (${decision.phase}, ${decision.nextAction}${program ? `, ${program}` : ""}: ${decision.reason})\n${bubbleText || "(sin mensaje)"}`,
    details: wouldDo(input),
    links: [
      ...(review ? [{ label: "Aprobar o corregir", url: review }] : []),
      ...(lessons ? [{ label: "Reglas aprendidas", url: lessons }] : []),
      ...dmLinks(input, deps),
    ],
  });
  return result("DRAFTED", []);
}

