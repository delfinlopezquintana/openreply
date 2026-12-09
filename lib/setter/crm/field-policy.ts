/**
 * Setter v2 — CRM field policy (the RGPD gate).
 *
 * `projectEvent` is the ONLY door between a conversation and a CRM. It builds a
 * brand-new event from an allow-list: a field leaves only if the client's policy
 * allows it, and anything listed in `deny` is dropped even if allowed. Free text
 * (pains, desires, objections, summary, flags, name) has no slot in `CrmEvent`
 * (strict schema), so the worst a bad policy can do is leak a structural field.
 *
 * Mapping policy.allow -> event:
 *   stage -> lead.stage, phase -> lead.phase, score -> lead.score,
 *   offerInterest / leadSource / callBooked / turns / lastActivityAt -> lead.categories.<same name>.
 * Category keys that are not policy fields (e.g. "origen") pass when `policy.categories`
 * lists the key; in every case the VALUE must be in the list, otherwise it is dropped.
 *   contact -> lead.contact (e-mail / phone), only when the event itself carries the lead's consent
 *   (`contact.consentAt`); waitlist -> lead.waitlist. Without the field in `allow` (or with it in `deny`,
 *   also as `contact.email` / `contact.phone`) they are dropped, whatever the event holds.
 * `lead.participantId` and `lead.username` are the dedupe key and always travel
 * (username only is nulled when listed in `deny`).
 */

import {
  CrmEventSchema,
  FieldPolicyFieldSchema,
  type CrmEvent,
} from "../core/types";
import type { HarnessCrm } from "../harness/schema";

export interface CrmProjectionPolicy {
  allow: string[];
  categories: Record<string, string[]>;
  deny: string[];
}

const POLICY_FIELDS: ReadonlySet<string> = new Set(FieldPolicyFieldSchema.options);

function lower(list: string[]): Set<string> {
  return new Set(list.map((s) => s.toLowerCase()));
}

function isDenied(deny: Set<string>, ...names: string[]): boolean {
  return names.some((n) => deny.has(n.toLowerCase()));
}

/**
 * Deep-scans an object and throws when any key (or dotted path) matches `denyKeys`
 * (case-insensitive). Used as a last guard and in tests.
 */
export function assertNoSensitiveData(payload: unknown, denyKeys: string[]): void {
  const deny = lower(denyKeys);
  const seen = new WeakSet<object>();
  const walk = (value: unknown, path: string): void => {
    if (value === null || typeof value !== "object") return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, `${path}[${i}]`));
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      if (isDenied(deny, key, childPath)) {
        throw new Error(`CRM payload contains denied field "${childPath}"`);
      }
      walk(child, childPath);
    }
  };
  walk(payload, "");
}

function projectCategories(source: Record<string, string>, policy: CrmProjectionPolicy, allow: Set<string>, deny: Set<string>): Record<string, string> {
  const kept: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(source)) {
    if (isDenied(deny, key, `categories.${key}`, `lead.categories.${key}`)) continue;
    if (POLICY_FIELDS.has(key) && !allow.has(key.toLowerCase())) continue;
    if (!Object.hasOwn(policy.categories, key)) continue;
    const allowedValues = policy.categories[key];
    if (!Array.isArray(allowedValues) || !allowedValues.includes(value)) continue;
    kept.push([key, value]);
  }
  return Object.fromEntries(kept);
}

/** The lead's contact as the policy lets it out: needs consent, `allow: contact`, and each channel not denied. */
function projectContact(e: CrmEvent, may: (field: string) => boolean, deny: Set<string>): CrmEvent["lead"]["contact"] {
  const contact = e.lead.contact;
  if (!contact || !contact.consentAt || !may("contact")) return undefined;
  const email = contact.email && !isDenied(deny, "email", "contact.email", "lead.contact.email") ? contact.email : undefined;
  const phone = contact.phone && !isDenied(deny, "phone", "contact.phone", "lead.contact.phone") ? contact.phone : undefined;
  if (!email && !phone) return undefined;
  return { ...(email ? { email } : {}), ...(phone ? { phone } : {}), consentAt: contact.consentAt };
}

export function projectEvent(e: CrmEvent, policy: CrmProjectionPolicy): CrmEvent {
  const allow = lower(policy.allow);
  const deny = lower(policy.deny);
  const may = (field: string): boolean => allow.has(field.toLowerCase()) && !isDenied(deny, field, `lead.${field}`);

  const categories = projectCategories(e.lead.categories, policy, allow, deny);
  assertNoSensitiveData(categories, policy.deny);
  const contact = projectContact(e, may, deny);

  const projected = {
    id: e.id,
    type: e.type,
    occurredAt: e.occurredAt,
    client: e.client,
    account: e.account,
    lead: {
      participantId: e.lead.participantId,
      username: isDenied(deny, "username", "lead.username") ? null : e.lead.username,
      ...(may("stage") && e.lead.stage !== undefined ? { stage: e.lead.stage } : {}),
      ...(may("phase") && e.lead.phase !== undefined ? { phase: e.lead.phase } : {}),
      ...(may("score") && e.lead.score !== undefined ? { score: e.lead.score } : {}),
      categories,
      ...(contact ? { contact } : {}),
      ...(may("waitlist") && e.lead.waitlist === true ? { waitlist: true } : {}),
    },
    previous: {
      ...(may("stage") && e.previous.stage !== undefined ? { stage: e.previous.stage } : {}),
      ...(may("phase") && e.previous.phase !== undefined ? { phase: e.previous.phase } : {}),
      ...(may("score") && e.previous.score !== undefined ? { score: e.previous.score } : {}),
    },
  };
  return CrmEventSchema.parse(projected);
}

/** The field an event type is about; an event whose field is not allowed would carry no information. */
const EVENT_FIELD = {
  "lead.phase_changed": "phase",
  "lead.score_changed": "score",
  "lead.stage_changed": "stage",
  "lead.waitlist_joined": "waitlist",
} as const;

/**
 * Whole-harness step for the engine: [] when the client has the CRM off, otherwise
 * the events of the enabled types whose field is allowed, each one projected.
 */
export function projectEvents(events: CrmEvent[], crm: Pick<HarnessCrm, "enabled" | "events" | "fieldPolicy">): CrmEvent[] {
  if (!crm.enabled) return [];
  const allow = lower(crm.fieldPolicy.allow);
  const deny = lower(crm.fieldPolicy.deny);
  return events
    .filter((e) => crm.events.includes(e.type))
    .filter((e) => {
      // created / updated carry the whole lead snapshot: they are meaningful whatever is allowed.
      if (e.type === "lead.created" || e.type === "lead.updated") return true;
      const field = EVENT_FIELD[e.type];
      return allow.has(field) && !isDenied(deny, field, `lead.${field}`);
    })
    .map((e) => projectEvent(e, crm.fieldPolicy));
}
