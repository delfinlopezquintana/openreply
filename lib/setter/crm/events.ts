/**
 * Setter v2 — CRM event diff.
 *
 * Compares the conversation state before and after a turn and produces the
 * (still UNPROJECTED) CRM events: what changed in the funnel. The result must go
 * through `projectEvent` (field-policy.ts) before it is queued: this module only
 * decides WHEN something happened, the policy decides WHAT may leave.
 *
 * Only structural facts are read from the state (phase, score, offer, categories).
 * Pains, desires, objections, summaries, flags and the lead's name are never
 * touched here, so they cannot end up in an event by accident.
 *
 * Event rules:
 *  - lead.created       prev is null or prev.turns === 0. When it fires it is the ONLY
 *                       event of the turn: it already carries the full lead snapshot.
 *  - lead.phase_changed prev.phase !== next.phase.
 *  - lead.score_changed the score moved to another whole number (floor(prev) !==
 *                       floor(next), so 6.1 -> 6.2 is silent and 5.9 -> 6.0 is not),
 *                       OR it crossed the booking threshold (`ctx.threshold`, strictly
 *                       greater counts as above), OR it went from/to null.
 *  - lead.stage_changed ctx.stageBefore !== ctx.stageAfter.
 *  - lead.waitlist_joined the first turn in which the lead has consented to the waitlist
 *                       (`waitlist.consentAt`) AND left an e-mail or a phone, and that was not
 *                       already the case before the turn.
 *  - lead.updated       her categories, contact or waitlist consent changed and no other event
 *                       fires this turn (so a turn never produces two events about one change).
 *
 * The snapshot only carries `contact` (with its `consentAt`) and `waitlist: true` once the
 * consent exists: contact without consent is never put in an event, even unprojected.
 */

import { CrmEventSchema, type ConversationState, type CrmEvent, type CrmEventType } from "../core/types";
import type { CrmOutboxItem } from "../ports/store";

export interface CrmDiffContext {
  /** Legacy funnel stage before / after the turn (SetterStageName), null when unknown. */
  stageBefore: string | null;
  stageAfter: string | null;
  /** Harness client key. */
  client: string;
  /** Instagram username of the account that talks to the lead. */
  account: string;
  participantId: string;
  username: string | null;
  now: Date;
  /** Must return RFC-4122 UUIDs (CrmEventSchema validates them). */
  newId: () => string;
  /** Booking threshold of the harness; when given, crossing it counts as a score change. */
  threshold?: number;
  /**
   * Event types the client's CRM actually receives (`harness.crm.events`). `lead.updated` is only held back by
   * events in this list; without it every event counts, as if all were enabled.
   */
  enabledEvents?: readonly CrmEventType[];
}

type Score = number | null;

/** True when the score moved to another integer bucket, crossed the threshold or toggled null. */
export function scoreChanged(prev: Score, next: Score, threshold?: number): boolean {
  if (prev === null && next === null) return false;
  if (prev === null || next === null) return true;
  if (Math.floor(prev) !== Math.floor(next)) return true;
  if (threshold !== undefined && prev > threshold !== next > threshold) return true;
  return false;
}

/**
 * Categories of the lead as the CRM may eventually see them. `offerInterest` falls
 * back to the offer the orchestrator decided on (id or "no_encaja") when it did not
 * tag it explicitly; an explicit category always wins.
 */
function leadCategories(next: ConversationState): Record<string, string> {
  const out: Record<string, string> = { ...next.categories };
  if (out.offerInterest === undefined) {
    if (next.offerFit.status === "fit" && next.offerFit.offerId) out.offerInterest = next.offerFit.offerId;
    else if (next.offerFit.status === "not_fit") out.offerInterest = "no_encaja";
  }
  return out;
}

/** `contact` + `waitlist` of the lead snapshot: nothing at all without the waitlist consent. */
function consentSnapshot(state: ConversationState): Pick<CrmEvent["lead"], "contact" | "waitlist"> {
  const consentAt = state.waitlist?.consentAt ?? null;
  if (!consentAt) return {};
  const email = state.contact?.email ?? null;
  const phone = state.contact?.phone ?? null;
  return {
    ...(email || phone ? { contact: { ...(email ? { email } : {}), ...(phone ? { phone } : {}), consentAt } } : {}),
    waitlist: true,
  };
}

/** The consent is there and so is a way to reach her. */
function joinedWaitlist(state: ConversationState): boolean {
  return Boolean(state.waitlist?.consentAt && (state.contact?.email || state.contact?.phone));
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Everything `lead.updated` watches, in a stable order. */
function watched(state: ConversationState) {
  const categories = leadCategories(state);
  return { categories: Object.fromEntries(Object.entries(categories).sort(([a], [b]) => a.localeCompare(b))), ...consentSnapshot(state) };
}

export function diffCrmEvents(prev: ConversationState | null, next: ConversationState, ctx: CrmDiffContext): CrmEvent[] {
  const lead: CrmEvent["lead"] = {
    participantId: ctx.participantId,
    username: ctx.username,
    ...(ctx.stageAfter !== null ? { stage: ctx.stageAfter } : {}),
    phase: next.phase,
    score: next.score,
    categories: leadCategories(next),
    ...consentSnapshot(next),
  };

  const build = (type: CrmEventType, previous: CrmEvent["previous"]): CrmEvent =>
    CrmEventSchema.parse({
      id: ctx.newId(),
      type,
      occurredAt: ctx.now.toISOString(),
      client: ctx.client,
      account: ctx.account,
      lead,
      previous,
    });

  if (prev === null || prev.turns === 0) return [build("lead.created", {})];

  const events: CrmEvent[] = [];
  const previous: CrmEvent["previous"] = {
    ...(ctx.stageBefore !== null ? { stage: ctx.stageBefore } : {}),
    phase: prev.phase,
    score: prev.score,
  };

  if (prev.phase !== next.phase) events.push(build("lead.phase_changed", previous));
  if (scoreChanged(prev.score, next.score, ctx.threshold)) events.push(build("lead.score_changed", previous));
  if (ctx.stageBefore !== ctx.stageAfter) events.push(build("lead.stage_changed", previous));
  if (joinedWaitlist(next) && !joinedWaitlist(prev)) events.push(build("lead.waitlist_joined", previous));
  const delivered = events.filter((e) => !ctx.enabledEvents || ctx.enabledEvents.includes(e.type));
  if (delivered.length === 0 && !sameJson(watched(prev), watched(next))) events.push(build("lead.updated", previous));
  return events;
}

/** Outbox rows for the turn transaction. One event per type per turn, so the key is unique. */
export function toOutboxItems(
  events: CrmEvent[],
  ids: { conversationId: string; triggerMessageId: string }
): CrmOutboxItem[] {
  return events.map((event) => ({
    event,
    dedupeKey: `${ids.conversationId}:${event.type}:${ids.triggerMessageId}`,
  }));
}
