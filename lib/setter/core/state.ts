/**
 * Setter v2 — conversation state reducer (pure).
 *
 * `reduceState(prev, decision, score, now)` folds one (already policy-checked)
 * orchestrator decision into the stored state and returns a new object: `prev`
 * is never mutated. The store does the optimistic-lock check on `version`.
 *
 * The helpers `mergeFacts`, `mergeCommitment`, `resolveName`, `mergedOfferFit`
 * and `mergedBreakdown` are shared with the policy so both read the world the
 * same way ("state as it will be after this decision").
 */

import type {
  Commitment,
  ConversationState,
  Fact,
  Objection,
  OfferFit,
  OrchestratorDecision,
  ScoreEntry,
} from "./types";

/**
 * Merge changed facts into the known ones by id. A fact with a known id
 * replaces text/evidence/intensity (a null intensity keeps the one we had);
 * "resolved" keeps the fact with that status. New ids are appended.
 */
export function mergeFacts<T extends Fact>(known: T[], incoming: T[]): T[] {
  const out = known.map((f) => ({ ...f }));
  for (const f of incoming) {
    const idx = out.findIndex((k) => k.id === f.id);
    if (idx < 0) {
      out.push({ ...f });
      continue;
    }
    const prev = out[idx];
    out[idx] = {
      ...prev,
      ...f,
      intensity: f.intensity ?? prev.intensity,
      status: f.status === "resolved" ? "resolved" : "updated",
    };
  }
  return out;
}

/** Same as mergeFacts, for objections: `handled` comes from the latest decision. */
export function mergeObjections(known: Objection[], incoming: Objection[]): Objection[] {
  return mergeFacts(known, incoming);
}

/** A commitment already given ("yes") is not forgotten because the orchestrator says "not_asked". */
export function mergeCommitment(prev: Commitment, next: Commitment): Commitment {
  if (prev === "yes" && next === "not_asked") return "yes";
  return next;
}

/** The offer fit after this decision: an "undecided" answer does not erase a decision already taken. */
export function mergedOfferFit(prev: OfferFit, next: OfferFit): OfferFit {
  if (next.status === "undecided" && prev.status !== "undecided") return { ...prev };
  return { ...next };
}

/**
 * The name after this decision. `value` holds the best known first name (the
 * candidate while status is "to_confirm"); only trust it when status is
 * "confirmed". A confirmed name is sticky unless the person declines it.
 */
export function resolveName(
  prev: ConversationState["name"],
  next: OrchestratorDecision["name"]
): ConversationState["name"] {
  if (next.status === "declined") return { value: null, status: "declined" };
  if (next.status === "confirmed") return { value: next.candidate ?? prev.value, status: "confirmed" };
  if (prev.status === "confirmed") return { ...prev };
  return { value: next.candidate ?? prev.value, status: next.status };
}

/** Criterion ratings known so far (state) overlaid with this decision's, as the entries `computeScore` reads. */
export function mergedBreakdown(prev: ConversationState["scoreBreakdown"], entries: ScoreEntry[]): ScoreEntry[] {
  const known: ScoreEntry[] = Object.entries(prev).map(([criterionId, e]) => ({
    criterionId,
    value: e.value,
    evidence: e.evidence,
  }));
  return [...known, ...entries];
}

/** Facts counted for the booking gates: not the ones the person says no longer apply. */
export function activeFacts(facts: Fact[]): Fact[] {
  return facts.filter((f) => f.status !== "resolved");
}

/** What the engine knows besides the decision itself when it folds a turn into the state. */
export interface ReduceExtras {
  /** E-mail / phone found in the lead's inbound messages of this turn (core/contact.ts). */
  contact?: { email?: string; phone?: string };
  /**
   * Allowed CRM categories (`harness.crm.fieldPolicy.categories`: key -> values). The orchestrator's
   * `categoryTags` are kept only when key AND value are listed here; without it no tag is kept.
   */
  allowedCategories?: Record<string, string[]>;
}

/** Category tags of the decision that survive the whitelist (`offerInterest` is owned by offerFit, never tagged). */
export function acceptedCategoryTags(
  tags: OrchestratorDecision["categoryTags"],
  allowed: Record<string, string[]> | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!tags || !allowed) return out;
  for (const { key, value } of tags) {
    if (key === "offerInterest") continue;
    if (!Object.hasOwn(allowed, key)) continue;
    const values = allowed[key];
    if (Array.isArray(values) && values.includes(value)) out[key] = value;
  }
  return out;
}

export function reduceState(
  prev: ConversationState,
  decision: OrchestratorDecision,
  score: number | null,
  now: Date,
  extras: ReduceExtras = {}
): ConversationState {
  const at = now.toISOString();

  const phaseHistory =
    decision.phase !== prev.phase ? [...prev.phaseHistory, { phase: decision.phase, at }] : [...prev.phaseHistory];

  const scoreBreakdown: ConversationState["scoreBreakdown"] = { ...prev.scoreBreakdown };
  for (const e of decision.scoreBreakdown) scoreBreakdown[e.criterionId] = { value: e.value, evidence: e.evidence, at };

  const offerFit = mergedOfferFit(prev.offerFit, decision.offerFit);
  const categories = { ...prev.categories, ...acceptedCategoryTags(decision.categoryTags, extras.allowedCategories) };
  if (offerFit.status === "fit" && offerFit.offerId) categories.offerInterest = offerFit.offerId;
  else if (offerFit.status === "not_fit") categories.offerInterest = "no_encaja";

  const sensitiveFlags = [...prev.sensitiveFlags];
  for (const flag of decision.sensitiveFlags) if (!sensitiveFlags.includes(flag)) sensitiveFlags.push(flag);

  const contact = {
    email: extras.contact?.email || prev.contact.email,
    phone: extras.contact?.phone || prev.contact.phone,
  };
  const waitlist = { consentAt: prev.waitlist.consentAt ?? (decision.waitlistConsent === true ? at : null) };

  return {
    ...prev,
    phase: decision.phase,
    phaseHistory,
    score,
    scoreBreakdown,
    pains: mergeFacts(prev.pains, decision.facts.pains),
    desires: mergeFacts(prev.desires, decision.facts.desires),
    objections: mergeObjections(prev.objections, decision.facts.objections),
    offerFit,
    commitment: mergeCommitment(prev.commitment, decision.commitment),
    name: resolveName(prev.name, decision.name),
    nextAction: decision.nextAction,
    followUp: decision.followUp
      ? { at: new Date(now.getTime() + decision.followUp.afterHours * 3_600_000).toISOString(), brief: decision.followUp.brief }
      : null,
    rollingSummary: decision.rollingSummary.trim() ? decision.rollingSummary : prev.rollingSummary,
    sensitiveFlags,
    categories,
    contact,
    waitlist,
    turns: prev.turns + 1,
    version: prev.version + 1,
  };
}
