/**
 * Setter v2 — deterministic policy (pure). The code, not the model, has the
 * last word on what the orchestrator's decision may do.
 *
 * `applyPolicy` takes the orchestrator's decision and returns a corrected copy
 * plus the list of overrides it applied (each is logged on the turn):
 *  1. computes the lead score (state ratings overlaid with this decision's);
 *  2. clamps the phase to a legal transition;
 *  3. gates the booking actions (call offer, link, slots, slot request);
 *  4. requires a real offer for the link / slots;
 *  5. keeps the action inside the phase's allowedActions;
 *  6. never lets the writer use a name that is not confirmed;
 *  7. clamps the brief (bubble cap, link placeholders).
 *
 * Booking gate (all must hold): the conversation has moved beyond
 * CONEXION_INICIAL and DESCUBRIMIENTO; the person has written back at least
 * `scoring.minLeadRepliesBeforeBooking` times; enough pains and desires are
 * known; score > threshold; commitment is "yes". Exception: the lead asked for
 * the call themselves, the harness says "allow_after_one_pain" and one pain is
 * known: then none of those gates applies, and the phase may jump to AGENDAR.
 *
 * While the gate is closed, every brief also carries a "do not mention the
 * agenda or the call yet" line (17/12/2026: Nahum's setter announced that he was
 * opening his agenda in the first bubbles of a plain REPLY).
 */

import { MAIN_LINE, clampTransition, isPhaseActive, mainLineIndex } from "./phases";
import { computeScore, meetsBookingThreshold } from "./scoring";
import { activeFacts, mergeCommitment, mergedBreakdown, mergedOfferFit, mergeFacts, resolveName } from "./state";
import type { ConversationState, NextAction, OrchestratorDecision, PhaseId, WriterBrief } from "./types";
import type { EffectiveHarness } from "../harness/schema";
import { NO_AGENDA_YET } from "./validators/early-agenda";

export interface PolicyOverride {
  code: string;
  detail: string;
}

export interface PolicyInput {
  decision: OrchestratorDecision;
  state: ConversationState;
  harness: EffectiveHarness;
  /** The lead asked for a call on their own in the last messages. */
  leadAskedForCall: boolean;
  /**
   * The setter takes over a conversation the account already had by hand (first v2 turn, earlier
   * real exchange in the thread). The orchestrator's phase is then the starting point, not a jump.
   */
  takeover?: boolean;
  /**
   * How many times the person has written back in this conversation (runs of incoming
   * messages, the pending one included). Undefined skips the minimum-replies gate.
   */
  leadReplies?: number;
}

export interface PolicyResult {
  decision: OrchestratorDecision;
  score: number | null;
  overrides: PolicyOverride[];
}

export const BOOKING_ACTIONS: readonly NextAction[] = ["OFFER_BOOKING", "SEND_BOOKING_LINK", "PROPOSE_SLOTS", "REQUEST_SLOT"];
/** Actions that need a concrete offer (a link or slots to give). */
const NEEDS_OFFER: readonly NextAction[] = ["SEND_BOOKING_LINK", "PROPOSE_SLOTS"];
/** Always allowed, whatever the phase says. */
const ALWAYS_ALLOWED: readonly NextAction[] = ["HANDOFF", "NO_REPLY", "CLOSE"];

export const NOT_YET_BOOKING = "No ofrezcas todavía la llamada";
const NO_LINKS_YET = "No envíes enlaces ni propongas horas todavía: pregunta qué días y horas le vienen bien";
export { NO_AGENDA_YET };

function isBookingAction(a: NextAction): boolean {
  return BOOKING_ACTIONS.includes(a);
}

function plain(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();
}

function bare(placeholder: string): string {
  return placeholder.replace(/^\[+|\]+$/g, "").trim();
}

/** Has the conversation gone beyond `phase`? (index-based: any visited main-line phase further along). */
function passed(phase: PhaseId, visited: PhaseId[], h: EffectiveHarness): boolean {
  if (!isPhaseActive(phase, h)) return true;
  const idx = mainLineIndex(phase);
  return visited.some((p) => mainLineIndex(p) > idx);
}

interface GateReport {
  ok: boolean;
  failures: string[];
}

function evaluateBookingGate(args: {
  visited: PhaseId[];
  leadReplies: number | undefined;
  pains: number;
  desires: number;
  score: number | null;
  commitment: ConversationState["commitment"];
  harness: EffectiveHarness;
}): GateReport {
  const { visited, leadReplies, pains, desires, score, commitment, harness } = args;
  const failures: string[] = [];
  if (!passed("CONEXION_INICIAL", visited, harness)) failures.push("aún no ha pasado de CONEXION_INICIAL");
  if (!passed("DESCUBRIMIENTO", visited, harness)) failures.push("aún no ha pasado de DESCUBRIMIENTO");
  const minReplies = harness.scoring.minLeadRepliesBeforeBooking;
  if (leadReplies !== undefined && leadReplies < minReplies)
    failures.push(`la persona solo ha contestado ${leadReplies} ${leadReplies === 1 ? "vez" : "veces"} (hacen falta ${minReplies})`);
  if (pains < harness.scoring.minPainsBeforeBooking)
    failures.push(`dolores conocidos ${pains} < ${harness.scoring.minPainsBeforeBooking}`);
  if (desires < harness.scoring.minDesiresBeforeBooking)
    failures.push(`deseos conocidos ${desires} < ${harness.scoring.minDesiresBeforeBooking}`);
  if (!meetsBookingThreshold(score, harness))
    failures.push(`puntuación ${score ?? "sin datos"} no supera ${harness.scoring.bookingThreshold}`);
  if (commitment !== "yes") failures.push(`compromiso «${commitment}» (hace falta «yes»)`);
  return { ok: failures.length === 0, failures };
}

/** Brief fixes that keep the writer inside the harness. Mutates the clone it is given. */
function clampBrief(brief: WriterBrief, where: string, ctx: { harness: EffectiveHarness; confirmedName: string | null }, overrides: PolicyOverride[]): void {
  const { harness, confirmedName } = ctx;

  // Name: only a confirmed name may be used to address the person.
  if (brief.addressAs !== null) {
    if (confirmedName === null) {
      overrides.push({ code: "name_unconfirmed", detail: `${where}.addressAs «${brief.addressAs}» anulado: el nombre no está confirmado.` });
      brief.addressAs = null;
    } else if (plain(brief.addressAs) !== plain(confirmedName)) {
      overrides.push({ code: "name_mismatch", detail: `${where}.addressAs «${brief.addressAs}» cambiado por el nombre confirmado «${confirmedName}».` });
      brief.addressAs = confirmedName;
    }
  }

  const cap = Math.max(1, Math.floor(harness.writer.maxBubbles));
  if (!Number.isFinite(brief.maxBubbles) || brief.maxBubbles > cap || brief.maxBubbles < 1) {
    const to = Number.isFinite(brief.maxBubbles) ? Math.min(cap, Math.max(1, Math.floor(brief.maxBubbles))) : cap;
    overrides.push({ code: "max_bubbles_clamped", detail: `${where}.maxBubbles ${brief.maxBubbles} → ${to} (máximo del arnés: ${cap}).` });
    brief.maxBubbles = to;
  }

  const known = brief.links.filter((l) => Object.prototype.hasOwnProperty.call(harness.links, bare(l)));
  if (known.length !== brief.links.length) {
    const dropped = brief.links.filter((l) => !known.includes(l));
    overrides.push({ code: "unknown_link_placeholder", detail: `${where}.links: quitados los marcadores que el arnés no define (${dropped.join(", ")}).` });
    brief.links = known;
  }
}

function addMustAvoid(brief: WriterBrief, text: string): void {
  if (!brief.mustAvoid.includes(text)) brief.mustAvoid.push(text);
}

/** A booking action cannot go out: remove its call-to-action from the brief. */
function stripBookingFromBrief(brief: WriterBrief, harness: EffectiveHarness, avoid: string): void {
  const bookingPlaceholders = new Set(harness.offers.map((o) => bare(o.booking.linkPlaceholder)));
  brief.links = brief.links.filter((l) => !bookingPlaceholders.has(bare(l)));
  brief.slots = [];
  addMustAvoid(brief, avoid);
}

export function applyPolicy(input: PolicyInput): PolicyResult {
  const { state, harness, leadAskedForCall } = input;
  const decision: OrchestratorDecision = structuredClone(input.decision);
  const overrides: PolicyOverride[] = [];

  // 1. Score
  const score = computeScore(mergedBreakdown(state.scoreBreakdown, decision.scoreBreakdown), harness);

  // 2. Phase clamp (a takeover starts where the conversation already is)
  const wanted = decision.phase;
  const bootstrap = input.takeover === true && state.turns === 0 && isPhaseActive(wanted, harness);
  let phase = bootstrap ? wanted : clampTransition(state.phase, wanted, harness);
  if (bootstrap && wanted !== state.phase) {
    overrides.push({ code: "takeover_bootstrap", detail: `Conversación ya empezada a mano: arranca en ${wanted}.` });
  }

  // Facts as they will be after this turn
  const pains = activeFacts(mergeFacts(state.pains, decision.facts.pains)).length;
  const desires = activeFacts(mergeFacts(state.desires, decision.facts.desires)).length;
  const commitment = mergeCommitment(state.commitment, decision.commitment);
  const offerFit = mergedOfferFit(state.offerFit, decision.offerFit);
  const name = resolveName(state.name, decision.name);
  const confirmedName = name.status === "confirmed" ? name.value : null;

  // 3. Booking gate
  const inboundException =
    leadAskedForCall &&
    (harness.scoring.inboundBookingRequest === "allow" || (harness.scoring.inboundBookingRequest === "allow_after_one_pain" && pains >= 1));

  // The phase may jump to AGENDAR only through the inbound exception.
  if (inboundException && wanted === "AGENDAR" && phase !== "AGENDAR" && isPhaseActive("AGENDAR", harness)) {
    phase = "AGENDAR";
    overrides.push({ code: "inbound_booking_exception", detail: `La persona pidió la llamada y hay un dolor conocido: se permite pasar de ${state.phase} a AGENDAR.` });
  } else if (phase !== wanted && !bootstrap) {
    overrides.push({ code: "phase_clamped", detail: `Fase ${state.phase} → ${wanted} no es legal: se queda en ${phase}.` });
  }

  // On a takeover, the main-line phases before the starting one were done by hand.
  const handDone: PhaseId[] = bootstrap ? MAIN_LINE.filter((p) => mainLineIndex(p) < mainLineIndex(phase)) : [];
  const visited: PhaseId[] = [...state.phaseHistory.map((e) => e.phase), state.phase, ...handDone, phase];
  const gate = evaluateBookingGate({ visited, leadReplies: input.leadReplies, pains, desires, score, commitment, harness });
  const bookingAllowed = inboundException || gate.ok;
  const gateDetail = gate.failures.join("; ");

  // AGENDAR is the booking phase: not without the gate.
  if (phase === "AGENDAR" && !bookingAllowed) {
    const fallback: PhaseId = state.phase !== "AGENDAR" ? state.phase : "COMPROMISO";
    overrides.push({ code: "agendar_blocked", detail: `No se puede estar en AGENDAR todavía (${gateDetail}): vuelve a ${fallback}.` });
    phase = fallback;
  }

  decision.phase = phase;

  const downgradeToReply = (code: string, detail: string): void => {
    const from = decision.nextAction;
    overrides.push({ code, detail });
    decision.nextAction = "REPLY";
    if (decision.brief) {
      if (isBookingAction(from)) stripBookingFromBrief(decision.brief, harness, NOT_YET_BOOKING);
      decision.brief.intent = "reply";
    }
    if (from === "REQUEST_SLOT") decision.booking = null;
    if (from === "SCHEDULE_FOLLOWUP") decision.followUp = null;
  };

  if (isBookingAction(decision.nextAction) && !bookingAllowed) {
    downgradeToReply("booking_blocked", `${decision.nextAction} → REPLY: ${gateDetail}.`);
  }

  // 4. Link / slots need a real, fitting offer
  if (NEEDS_OFFER.includes(decision.nextAction)) {
    const offerOk =
      offerFit.status === "fit" && offerFit.offerId !== null && harness.offers.some((o) => o.id === offerFit.offerId);
    if (!offerOk) {
      const from = decision.nextAction;
      overrides.push({
        code: "offer_not_fit",
        detail: `${from} sin oferta que encaje (estado «${offerFit.status}», oferta «${offerFit.offerId ?? "ninguna"}»): se ofrece la llamada y se pregunta disponibilidad.`,
      });
      decision.nextAction = "OFFER_BOOKING";
      if (decision.brief) {
        stripBookingFromBrief(decision.brief, harness, NO_LINKS_YET);
        decision.brief.intent = "offer_booking";
      }
    }
  }

  // 5. Allowed in the phase?
  if (!ALWAYS_ALLOWED.includes(decision.nextAction)) {
    const def = harness.phases.find((p) => p.id === decision.phase);
    if (def && !def.allowedActions.includes(decision.nextAction)) {
      downgradeToReply("action_not_allowed", `${decision.nextAction} no está permitida en la fase ${decision.phase}: se usa REPLY.`);
    }
  }

  // Data that only makes sense with its action
  if (decision.nextAction !== "REQUEST_SLOT" && decision.booking !== null) decision.booking = null;
  // A follow-up only makes sense with SCHEDULE_FOLLOWUP, or after the link went out (SEND_BOOKING_LINK:
  // a reminder to ask what she thought / invite her to the waitlist). It is still clamped by the engine.
  // REPLY may also leave one: answer now and remind her later if she does not write back.
  if (decision.nextAction !== "SCHEDULE_FOLLOWUP" && decision.nextAction !== "SEND_BOOKING_LINK" && decision.nextAction !== "REPLY" && decision.followUp !== null) {
    decision.followUp = null;
  }

  // While the call cannot be offered (and was never on the table), no brief may announce it (or the agenda) either.
  if (!bookingAllowed && !visited.includes("AGENDAR")) {
    if (decision.brief) addMustAvoid(decision.brief, NO_AGENDA_YET);
    if (decision.followUp) addMustAvoid(decision.followUp.brief, NO_AGENDA_YET);
  }

  // 6 + 7. Briefs
  if (decision.brief) clampBrief(decision.brief, "brief", { harness, confirmedName }, overrides);
  if (decision.followUp) clampBrief(decision.followUp.brief, "followUp.brief", { harness, confirmedName }, overrides);

  return { decision, score, overrides };
}
