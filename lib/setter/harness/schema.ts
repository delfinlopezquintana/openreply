/**
 * Setter v2 — harness schemas (workstream 0).
 *
 * The harness is what drives the behaviour of the setter. It comes in layers:
 * global (in the repo) -> optional packs -> client. Each layer is a
 * `HarnessLayer`: every field optional, lists may be patched. The resolver
 * merges the layers into one `EffectiveHarness` (no patches, everything
 * present) and stamps it with a hash and the list of its sources.
 *
 * Patch semantics (implemented by the resolver, not here):
 *  - `ListPatch<T>`: a plain array REPLACES the inherited list; an object
 *    applies `$replace` (wholesale), then `$remove` (equal items), then
 *    `$append` (items not already present).
 *  - `KeyedListPatch<T>`: array of partial items matched by `id`. Unknown id =
 *    new item (must be complete once merged); known id = shallow merge of the
 *    given fields; `{id, $remove: true}` deletes it. Order: inherited items
 *    first, new ones appended.
 *  - Objects merge key by key; `Record` fields merge by key; scalars override.
 *  - `locks` (dot paths, e.g. "safety", "rules.handoff[crisis]",
 *    "writer.maxQuestions:max") stop a later layer from changing that part
 *    (":max" = it may only get stricter downwards). Breaking a lock is a
 *    resolver error.
 */

import { z } from "zod";
import { CrmEventTypeSchema, FieldPolicyFieldSchema, NextActionSchema, PhaseIdSchema } from "../core/types";

// ─── Patch helpers ───────────────────────────────────────────────────────────

export type ListPatch<T> = T[] | { $replace?: T[]; $append?: T[]; $remove?: T[] };
export type KeyedListPatch<T extends { id: string }> = Array<Partial<T> & { id: string; $remove?: true }>;

/** Zod builder for `ListPatch<T>`. */
export function listPatch<S extends z.ZodType>(item: S) {
  return z.union([
    z.array(item),
    z
      .object({
        $replace: z.array(item).optional(),
        $append: z.array(item).optional(),
        $remove: z.array(item).optional(),
      })
      .strict(),
  ]);
}

/** Zod builder for `KeyedListPatch<T>`: each entry is a partial item with a mandatory `id`. */
export function keyedListPatch<S extends z.ZodObject<z.ZodRawShape & { id: z.ZodType<string> }>>(item: S) {
  return z.array(
    item
      .partial()
      .extend({ id: item.shape.id, $remove: z.literal(true).optional() })
      .strict()
  );
}

// ─── Building blocks (effective shapes) ──────────────────────────────────────

const str = z.string();
const effort = z.enum(["low", "medium", "high"]);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "HH:MM");

export const HarnessMetaSchema = z.object({
  name: str,
  description: str,
  /** ISO date or datetime of the last edit. */
  updatedAt: str,
});

export const HarnessClientSchema = z.object({
  /** Stable client key, e.g. "yeimy". Matches SetterAccountSettings.clientKey. */
  key: str,
  /** Instagram usernames of the accounts that use this harness. */
  accounts: z.array(str),
  ownerName: str,
  /** How the setter refers to the person behind the account, e.g. "Yeimy y su equipo". */
  contactLabel: str,
  /** BCP-47, e.g. "es-ES". Keys of safety.* records. */
  locale: str,
  /** IANA, e.g. "Europe/Madrid". */
  timeZone: str,
});

export const HarnessTypingSchema = z.object({
  charsPerSecond: z.number(),
  minMs: z.number(),
  maxMs: z.number(),
  /** 0..1 fraction of random variation. */
  jitter: z.number(),
});

export const HarnessBusinessHoursSchema = z.object({
  tz: str,
  /** 0 = Sunday … 6 = Saturday. */
  days: z.array(z.number()),
  from: hhmm,
  to: hhmm,
  /** delay: hold the reply until opening; reply: answer anyway. */
  outside: z.enum(["delay", "reply"]),
});

export const HarnessRuntimeSchema = z.object({
  engine: z.enum(["LEGACY", "SHADOW", "V2"]),
  dryRun: z.boolean(),
  takeNewConversations: z.boolean(),
  /**
   * With takeNewConversations: also take a thread the account typed in by hand, when it has not
   * typed there for this many days and her new messages show interest in what the account offers
   * (a short LLM check with the writer's model). Absent or null: never (owner_typed_before).
   */
  reopenOwnerThreadsAfterDays: z.number().int().positive().nullable().optional(),
  /** Phrase of the owner's template that hands a conversation to the setter; null = not used. */
  templatePhrase: str.nullable(),
  /**
   * The template phrase also counts in automated sends (a campaign DM), not only in messages typed by hand.
   * Lets the setter answer replies to a keyword campaign's link DM without changing the campaign. Default false.
   */
  templateIncludesAutomated: z.boolean().optional(),
  /**
   * What a crisis hand-off sends. "helplines" (default): the harness's help-line message.
   * "silent": nothing; the owner is alerted and answers in person (Diego García, 17/12/2026).
   */
  crisisReply: z.enum(["helplines", "silent"]).optional(),
  debounceMs: z.number(),
  typing: HarnessTypingSchema,
  businessHours: HarnessBusinessHoursSchema.nullable(),
  firstReplyJitterMs: z.object({ min: z.number(), max: z.number() }),
  /** How many recent messages of the thread the agents see. */
  historyWindow: z.number(),
  followUps: z.object({ max: z.number(), minHours: z.number(), maxHours: z.number() }),
  canaryNewConversations: z.boolean(),
});

export const HarnessModelSchema = z.object({
  model: str,
  effort,
  maxTokens: z.number(),
});

export const HarnessPricingEntrySchema = z.object({
  inputPerMTok: z.number(),
  outputPerMTok: z.number(),
  /** Optional: defaults to 0.1 x input when missing. */
  cacheReadPerMTok: z.number().optional(),
  /** Optional: defaults to 1.25 x input (5m) when missing. */
  cacheWritePerMTok: z.number().optional(),
});

export const HarnessModelsSchema = z.object({
  orchestrator: HarnessModelSchema,
  writer: HarnessModelSchema,
  judge: HarnessModelSchema,
  /** model id -> USD per million tokens. */
  pricing: z.record(str, HarnessPricingEntrySchema),
});

export const HarnessCacheSchema = z.object({ ttl: z.enum(["5m", "1h"]) });

export const HarnessPhaseSchema = z.object({
  id: PhaseIdSchema,
  label: str,
  goal: str,
  exitCriteria: z.array(str),
  allowedActions: z.array(NextActionSchema),
  enabled: z.boolean(),
});

export const HarnessCriterionSchema = z.object({
  id: str,
  label: str,
  description: str,
  weight: z.number(),
});

export const HarnessScoringSchema = z.object({
  criteria: z.array(HarnessCriterionSchema),
  /** Weighted score (0-10) from which booking can be offered. */
  bookingThreshold: z.number(),
  minPainsBeforeBooking: z.number(),
  minDesiresBeforeBooking: z.number(),
  /** What to do when the person asks for a call themselves. */
  inboundBookingRequest: z.enum(["allow", "allow_after_one_pain", "gate"]),
});

export const HarnessOfferSchema = z.object({
  id: str,
  name: str,
  summary: str,
  /** Who it fits. */
  fit: z.array(str),
  /** Who it does not fit. */
  notFit: z.array(str),
  booking: z.object({
    /** Placeholder in `links`, e.g. "ENLACE_INTEGRA". */
    linkPlaceholder: str,
    calendar: z.enum(["calendly", "none"]),
  }),
});

export const HarnessEmojisSchema = z.object({
  policy: z.enum(["whitelist", "any", "none"]),
  allowed: z.array(str),
});

export const HarnessWriterSchema = z.object({
  maxBubbles: z.number(),
  maxWordsPerBubble: z.number(),
  maxWordsPerTurn: z.number(),
  maxQuestions: z.number(),
  emojis: HarnessEmojisSchema,
  bannedPhrases: z.array(str),
  /** Regex SOURCES (no slashes), compiled case-insensitive with the `u` flag. */
  bannedPatterns: z.array(str),
  /** Hours of silence after which a greeting is required again. */
  greetingGapHours: z.number(),
  /**
   * When set, a message that sends the offer link must end with a question; the value is the
   * question intent used when the orchestrator left the brief without one. null = not required.
   */
  questionWithLink: z.string().nullable().default(null),
});

export const HarnessHandoffRuleSchema = z.object({
  id: str,
  when: str,
  /** Message to the person; null = no message (silent hand-off). */
  message: str.nullable(),
  urgent: z.boolean(),
});

export const HarnessObjectionRuleSchema = z.object({
  id: str,
  trigger: str,
  response: str,
});

export const HarnessRulesSchema = z.object({
  never: z.array(str),
  handoff: z.array(HarnessHandoffRuleSchema),
  close: z.array(str),
  objections: z.array(HarnessObjectionRuleSchema),
});

export const HarnessSafetySchema = z.object({
  /** locale -> text with the crisis line(s). */
  crisisLines: z.record(str, str),
  /** locale -> message for a minor. */
  minorText: z.record(str, str),
  /** locale -> what to say when asked whether it is an AI. */
  aiDisclosure: z.record(str, str),
  crisisKeywords: z.record(str, z.array(str)),
  minorKeywords: z.record(str, z.array(str)),
});

/** Markdown inlined by the CLI when it publishes the harness. */
export const HarnessTextsSchema = z.object({
  orchestrator: str,
  writer: str,
  safety: str,
  playbook: str,
  voice: str,
  knowledge: str,
  examples: z.array(str),
});

export const HarnessCrmFieldPolicySchema = z.object({
  allow: z.array(FieldPolicyFieldSchema),
  categories: z.record(str, z.array(str)),
  /** Fields or paths that never leave, whatever `allow` says. */
  deny: z.array(str),
});

/** Logical field -> Airtable field name. A logical field that is left out is simply not written. */
export const AirtableFieldMapSchema = z
  .object({
    /** Match key (required): the Instagram participant id. */
    participantId: str.min(1),
    username: str.optional(),
    score: str.optional(),
    /** Date field, touched on every event. */
    lastActivity: str.optional(),
    /** Date field, only written when the record is created. */
    createdDate: str.optional(),
    email: str.optional(),
    phone: str.optional(),
    /** Checkbox, set together with email / phone (they only travel with consent). */
    consent: str.optional(),
    consentDate: str.optional(),
    consentSource: str.optional(),
    /** Checkbox. */
    waitlist: str.optional(),
    waitlistDate: str.optional(),
    /** Single select. */
    stage: str.optional(),
    /** Text field (e.g. the primary "Nombre") that gets the @username only while it is empty. */
    displayName: str.optional(),
    /** Single select: the setter's conversation phase, written with `phaseLabels`. */
    phase: str.optional(),
  })
  .strict();

/** Where and how an Airtable base is used as CRM (provider "airtable"). */
export const HarnessCrmAirtableSchema = z
  .object({
    baseId: str.min(1),
    /** Table id (tbl…) or name. */
    table: str.min(1),
    fields: AirtableFieldMapSchema,
    /** Fields written only when the record is created (Airtable field name -> value). */
    onCreate: z.record(str, str).default({}),
    /** Text stored in `fields.consentSource` together with the consent. */
    consentSource: str.optional(),
    /** Category id -> Airtable field name. */
    categoryFields: z.record(str, str).default({}),
    /** Airtable fields that are multiple select: new values are merged with the current ones, never replacing them. */
    multiSelectFields: z.array(str).default([]),
    /** Category id -> (value id -> label shown in Airtable). */
    valueLabels: z.record(str, z.record(str, str)).default({}),
    /** On waitlist: set `fields.stage` to `value`, but only when the current stage is one of `onlyFrom` ("" = empty). */
    waitlistStage: z.object({ value: str, onlyFrom: z.array(str).default([]) }).strict().optional(),
    /** Setter phase id (CONEXION_INICIAL…) -> label written in `fields.phase`. A phase without a label is not written. */
    phaseLabels: z.record(str, str).default({}),
    /** Label written in `fields.phase` while the lead's funnel stage is HANDED_OFF (it wins over `phaseLabels`). */
    handedOffPhase: str.optional(),
    /**
     * Funnel stage of the setter (OPEN, LINK_SENT, SLOT_REQUESTED, CALL_BOOKED…) -> label of `fields.stage`.
     * It is only written when the current stage of the record is in `onlyFrom` ("" = empty), so a stage set
     * by hand or by a later step (a booked call, a purchase) is never pulled back.
     */
    stageSync: z.object({ labels: z.record(str, str), onlyFrom: z.array(str).default([]) }).strict().optional(),
  })
  .strict();
export type AirtableCrmConfig = z.infer<typeof HarnessCrmAirtableSchema>;
/** What a layer may write (the defaults above are filled in when it is parsed). */
export type AirtableCrmLayer = z.input<typeof HarnessCrmAirtableSchema>;

export const CrmProviderSchema = z.enum(["webhook", "airtable"]);
export type CrmProvider = z.infer<typeof CrmProviderSchema>;

export const HarnessCrmSchema = z.object({
  enabled: z.boolean(),
  /** Where the signed JSON goes (provider "webhook"); not used with "airtable". */
  provider: CrmProviderSchema.default("webhook"),
  url: str.nullable(),
  /**
   * Name of the env var holding the secret: the HMAC secret (webhook) or the Airtable token
   * (airtable). Never the secret itself.
   */
  secretEnv: str.nullable(),
  events: z.array(CrmEventTypeSchema),
  fieldPolicy: HarnessCrmFieldPolicySchema,
  /** Provider "airtable": base, table and field mapping. */
  airtable: HarnessCrmAirtableSchema.nullable().default(null),
  /** Category id -> one-line description that the orchestrator prompt shows next to its allowed values. */
  categoryHints: z.record(str, str).default({}),
});

// ─── EffectiveHarness (resolved) ─────────────────────────────────────────────

export const HarnessSourceSchema = z.object({
  layer: z.enum(["global", "pack", "client"]),
  name: str,
  /** Published version number (client layer from the DB); null for files in the repo. */
  version: z.number().nullable(),
  hash: str,
});
export type HarnessSource = z.infer<typeof HarnessSourceSchema>;

export const EffectiveHarnessSchema = z.object({
  schemaVersion: z.literal(1),
  meta: HarnessMetaSchema,
  /** Packs applied, in order. */
  packs: z.array(str),
  client: HarnessClientSchema,
  runtime: HarnessRuntimeSchema,
  models: HarnessModelsSchema,
  cache: HarnessCacheSchema,
  phases: z.array(HarnessPhaseSchema),
  scoring: HarnessScoringSchema,
  offers: z.array(HarnessOfferSchema),
  /** placeholder -> URL. The model only ever sees the placeholder. */
  links: z.record(str, str),
  /** Free-form named resources (e.g. "calendly_event" -> URL or id). */
  resources: z.record(str, str),
  writer: HarnessWriterSchema,
  rules: HarnessRulesSchema,
  safety: HarnessSafetySchema,
  texts: HarnessTextsSchema,
  crm: HarnessCrmSchema,
  /** Accumulated locks of all layers. */
  locks: z.array(str),
  /** sha256 (hex) of the canonical JSON of everything above. */
  hash: str,
  sources: z.array(HarnessSourceSchema),
});
export type EffectiveHarness = z.infer<typeof EffectiveHarnessSchema>;

// ─── HarnessLayer (what a file or a DB version holds) ────────────────────────
// Strict so that a typo in a client's harness fails loudly instead of being ignored.

export const HarnessLayerSchema = z
  .object({
    schemaVersion: z.literal(1),
    meta: HarnessMetaSchema.partial().strict(),
    extends: z.literal("global"),
    packs: z.array(str),
    client: HarnessClientSchema.partial().strict(),
    runtime: HarnessRuntimeSchema.partial()
      .extend({
        typing: HarnessTypingSchema.partial().strict().optional(),
        businessHours: HarnessBusinessHoursSchema.partial().strict().nullable().optional(),
        firstReplyJitterMs: z.object({ min: z.number(), max: z.number() }).partial().strict().optional(),
        followUps: z.object({ max: z.number(), minHours: z.number(), maxHours: z.number() }).partial().strict().optional(),
      })
      .strict(),
    models: z
      .object({
        orchestrator: HarnessModelSchema.partial().strict(),
        writer: HarnessModelSchema.partial().strict(),
        judge: HarnessModelSchema.partial().strict(),
        pricing: z.record(str, HarnessPricingEntrySchema),
      })
      .partial()
      .strict(),
    cache: HarnessCacheSchema.partial().strict(),
    phases: keyedListPatch(HarnessPhaseSchema),
    scoring: z
      .object({
        criteria: keyedListPatch(HarnessCriterionSchema),
        bookingThreshold: z.number(),
        minPainsBeforeBooking: z.number(),
        minDesiresBeforeBooking: z.number(),
        inboundBookingRequest: z.enum(["allow", "allow_after_one_pain", "gate"]),
      })
      .partial()
      .strict(),
    offers: keyedListPatch(HarnessOfferSchema),
    links: z.record(str, str),
    resources: z.record(str, str),
    writer: z
      .object({
        maxBubbles: z.number(),
        maxWordsPerBubble: z.number(),
        maxWordsPerTurn: z.number(),
        maxQuestions: z.number(),
        emojis: z
          .object({ policy: z.enum(["whitelist", "any", "none"]), allowed: listPatch(str) })
          .partial()
          .strict(),
        bannedPhrases: listPatch(str),
        bannedPatterns: listPatch(str),
        greetingGapHours: z.number(),
        questionWithLink: z.string().nullable(),
      })
      .partial()
      .strict(),
    rules: z
      .object({
        never: listPatch(str),
        handoff: keyedListPatch(HarnessHandoffRuleSchema),
        close: listPatch(str),
        objections: keyedListPatch(HarnessObjectionRuleSchema),
      })
      .partial()
      .strict(),
    safety: HarnessSafetySchema.partial().strict(),
    texts: z
      .object({
        orchestrator: str,
        writer: str,
        safety: str,
        playbook: str,
        voice: str,
        knowledge: str,
        examples: listPatch(str),
      })
      .partial()
      .strict(),
    crm: z
      .object({
        enabled: z.boolean(),
        provider: CrmProviderSchema,
        url: str.nullable(),
        secretEnv: str.nullable(),
        events: listPatch(CrmEventTypeSchema),
        airtable: (HarnessCrmAirtableSchema as unknown as z.ZodType<AirtableCrmLayer>).nullable(),
        categoryHints: z.record(str, str),
        fieldPolicy: z
          .object({
            allow: listPatch(FieldPolicyFieldSchema),
            categories: z.record(str, z.array(str)),
            deny: listPatch(str),
          })
          .partial()
          .strict(),
      })
      .partial()
      .strict(),
    locks: z.array(str),
  })
  .partial()
  .strict();
export type HarnessLayer = z.infer<typeof HarnessLayerSchema>;

// Section types, handy for the code that consumes the harness.
export type HarnessPhase = z.infer<typeof HarnessPhaseSchema>;
export type HarnessCriterion = z.infer<typeof HarnessCriterionSchema>;
export type HarnessOffer = z.infer<typeof HarnessOfferSchema>;
export type HarnessHandoffRule = z.infer<typeof HarnessHandoffRuleSchema>;
export type HarnessObjectionRule = z.infer<typeof HarnessObjectionRuleSchema>;
export type HarnessModel = z.infer<typeof HarnessModelSchema>;
export type HarnessRuntime = z.infer<typeof HarnessRuntimeSchema>;
export type HarnessWriter = z.infer<typeof HarnessWriterSchema>;
export type HarnessRules = z.infer<typeof HarnessRulesSchema>;
export type HarnessSafety = z.infer<typeof HarnessSafetySchema>;
export type HarnessTexts = z.infer<typeof HarnessTextsSchema>;
export type HarnessCrm = z.infer<typeof HarnessCrmSchema>;
export type HarnessScoring = z.infer<typeof HarnessScoringSchema>;
export type HarnessPricingEntry = z.infer<typeof HarnessPricingEntrySchema>;
