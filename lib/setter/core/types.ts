/**
 * Setter v2 — shared contract (workstream 0).
 *
 * Everything the orchestrator, the writer, the validator, the harness runtime,
 * the store and the CRM exporter agree on lives here. Naming convention:
 * `XSchema` is the zod schema, `X` the inferred type, `X_VALUES`/`XS` the
 * option list of an enum.
 *
 * Two kinds of schemas:
 *  - LLM-facing (`OrchestratorDecisionSchema`, `WriterOutputSchema`, and what
 *    they contain) are handed to Claude as structured-output schemas. They use
 *    no numeric or length bounds (min/max/int/length are not supported by the
 *    JSON-Schema subset of structured outputs) and no `.optional()`; absent
 *    values are `null`. Bounds are enforced afterwards by
 *    `validateDecisionBounds`.
 *  - Storage / wire schemas (`ConversationStateSchema`, `CrmEventSchema`, …)
 *    are never shown to the model, so they may be as strict as needed.
 */

import { z } from "zod";

// ─── Enums ───────────────────────────────────────────────────────────────────

export const PhaseIdSchema = z.enum([
  "CONEXION_INICIAL",
  "DESCUBRIMIENTO",
  "CUALIFICACION",
  "COMPROMISO",
  "OBJECIONES",
  "AGENDAR",
  "SEGUIMIENTO",
  "NURTURE",
  "DESCALIFICADO",
  "CERRADO",
]);
export type PhaseId = z.infer<typeof PhaseIdSchema>;
export const PHASE_IDS = PhaseIdSchema.options;

export const NextActionSchema = z.enum([
  "REPLY",
  "OFFER_BOOKING",
  "SEND_BOOKING_LINK",
  "PROPOSE_SLOTS",
  "REQUEST_SLOT",
  "HANDOFF",
  "NO_REPLY",
  "CLOSE",
  "SCHEDULE_FOLLOWUP",
]);
export type NextAction = z.infer<typeof NextActionSchema>;
export const NEXT_ACTIONS = NextActionSchema.options;

export const CommitmentSchema = z.enum(["not_asked", "asked", "yes", "no", "unclear"]);
export type Commitment = z.infer<typeof CommitmentSchema>;

export const NameStatusSchema = z.enum(["unknown", "to_confirm", "confirmed", "declined"]);
export type NameStatus = z.infer<typeof NameStatusSchema>;

export const OfferFitStatusSchema = z.enum(["undecided", "fit", "not_fit"]);
export type OfferFitStatus = z.infer<typeof OfferFitStatusSchema>;

export const FactStatusSchema = z.enum(["new", "updated", "resolved"]);
export type FactStatus = z.infer<typeof FactStatusSchema>;

export const BriefIntentSchema = z.enum([
  "reply",
  "offer_booking",
  "send_link",
  "propose_slots",
  "handoff_message",
  "close",
  "follow_up",
  "objection",
]);
export type BriefIntent = z.infer<typeof BriefIntentSchema>;

export const NameActionSchema = z.enum(["none", "confirm", "ask"]);
export type NameAction = z.infer<typeof NameActionSchema>;

export const GreetingModeSchema = z.enum(["none", "allowed", "required"]);
export type GreetingMode = z.infer<typeof GreetingModeSchema>;

/** Which engine owns a conversation (mirrors the Prisma enum SetterEngine). */
export const EngineKindSchema = z.enum(["LEGACY", "SHADOW", "V2"]);
export type EngineKind = z.infer<typeof EngineKindSchema>;

/** How a turn runs (mirrors the Prisma enum SetterRunMode). */
export const RunModeSchema = z.enum(["LIVE", "DRY_RUN", "SHADOW"]);
export type RunMode = z.infer<typeof RunModeSchema>;

// ─── Facts, brief, decision (LLM-facing) ─────────────────────────────────────

export const FactSchema = z.object({
  id: z
    .string()
    .describe(
      "Identificador corto y estable en minúsculas con guiones bajos (p. ej. «dolor_rodilla»). Reutiliza el id de un hecho ya conocido en vez de crear uno nuevo para lo mismo."
    ),
  text: z.string().describe("El hecho con las palabras de la persona, en una frase. Sin inventar ni interpretar de más."),
  intensity: z
    .number()
    .nullable()
    .describe("Qué tanto le pesa, de 1 (apenas) a 5 (le consume). null si no se puede saber todavía."),
  evidence: z.string().describe("Cita breve o paráfrasis fiel del mensaje de la persona que lo demuestra."),
  status: FactStatusSchema.describe(
    "new: lo acabas de descubrir; updated: ya lo conocías y cambia algo (intensidad, matiz); resolved: la persona dice que ya no es así."
  ),
});
export type Fact = z.infer<typeof FactSchema>;

export const ObjectionSchema = FactSchema.extend({
  handled: z
    .boolean()
    .describe("true si ya la has respondido de forma que la persona la da por buena; false si sigue en pie."),
});
export type Objection = z.infer<typeof ObjectionSchema>;

export const WriterBriefSchema = z.object({
  intent: BriefIntentSchema.describe(
    "Qué tiene que lograr este mensaje: reply (seguir la conversación), offer_booking (proponer una llamada), send_link (dar el enlace de la agenda), propose_slots (proponer horas concretas), handoff_message (avisar de que la persona que lleva la cuenta toma el relevo), close (despedida), follow_up (recordatorio tras silencio), objection (responder una objeción)."
  ),
  goal: z.string().describe("El objetivo de este mensaje en una frase: qué debe pasar en la cabeza de la persona al leerlo."),
  acknowledge: z
    .string()
    .describe("Lo que hay que reconocer o reflejar de lo que acaba de decir la persona antes de nada más. Cadena vacía si no hace falta."),
  keyPoints: z.array(z.string()).describe("Los puntos que debe tocar el mensaje, en orden de importancia. Pocos y concretos."),
  question: z
    .string()
    .nullable()
    .describe("La única pregunta que debe cerrar el mensaje, formulada como intención (el redactor la dice con su voz). null si no hay pregunta."),
  facts: z.array(z.string()).describe("Datos de la persona que el redactor puede usar tal cual (nombre, dolor, deseo…), como frases cortas."),
  links: z
    .array(z.string())
    .describe("Marcadores de enlace que debe incluir, p. ej. «ENLACE_INTEGRA». Nunca una URL: el sistema los sustituye."),
  slots: z.array(z.string()).describe("Horas concretas que se proponen, tal como deben aparecer. Vacío si no se proponen horas."),
  nameAction: NameActionSchema.describe(
    "none: no tocar el nombre; confirm: confirmar el nombre que se supone («¿te llamo X?»); ask: preguntarlo."
  ),
  addressAs: z.string().nullable().describe("Cómo dirigirse a la persona (su nombre ya confirmado). null si no se sabe o no se usa."),
  greeting: GreetingModeSchema.describe(
    "none: no saludar; allowed: puede saludar si encaja; required: debe saludar (primer contacto o tras un silencio largo)."
  ),
  tone: z.string().describe("Tono concreto para este mensaje en pocas palabras (p. ej. «cercano y tranquilo, sin prisa»)."),
  maxBubbles: z.number().describe("Máximo de burbujas (mensajes separados) del mensaje: un entero de 1 a 5."),
  mustAvoid: z.array(z.string()).describe("Cosas que este mensaje concreto no debe hacer ni decir."),
});
export type WriterBrief = z.infer<typeof WriterBriefSchema>;

export const OfferFitSchema = z.object({
  offerId: z.string().nullable().describe("Id de la oferta que encaja, o null si aún no hay una."),
  status: OfferFitStatusSchema.describe("undecided: aún no se sabe; fit: encaja; not_fit: no encaja."),
  reason: z.string().describe("Por qué, en una frase. Cadena vacía si undecided."),
});
export type OfferFit = z.infer<typeof OfferFitSchema>;

export const ScoreEntrySchema = z.object({
  criterionId: z.string().describe("Id de un criterio de puntuación definido en el arnés. No inventes criterios."),
  value: z.number().describe("Puntuación del criterio: entero de 0 a 10."),
  evidence: z.string().describe("Qué ha dicho o hecho la persona que justifica esta puntuación."),
});
export type ScoreEntry = z.infer<typeof ScoreEntrySchema>;

export const NameInfoSchema = z.object({
  candidate: z.string().nullable().describe("El nombre de pila que se deduce de la conversación o del perfil, o null."),
  status: NameStatusSchema.describe(
    "unknown: no se sabe; to_confirm: hay un candidato sin confirmar; confirmed: la persona lo ha confirmado o se presentó; declined: no quiere dar su nombre."
  ),
});
export type NameInfo = z.infer<typeof NameInfoSchema>;

export const BookingRequestSchema = z.object({
  offerId: z.string().nullable().describe("Oferta para la que se agenda la llamada, o null."),
  availabilityText: z.string().describe("Días y horas que ha dicho la persona, con sus palabras. Cadena vacía si no ha dicho."),
  timeZone: z.string().describe("Zona horaria, ciudad o país de la persona. Cadena vacía si no lo ha dicho."),
  email: z.string().describe("Correo electrónico de la persona. Cadena vacía si no lo ha dado."),
});
export type BookingRequest = z.infer<typeof BookingRequestSchema>;

export const FollowUpPlanSchema = z.object({
  afterHours: z.number().describe("Horas de espera desde ahora hasta el seguimiento. Entero positivo."),
  brief: WriterBriefSchema.describe("Brief del mensaje de seguimiento, que se escribirá cuando llegue la hora."),
});
export type FollowUpPlan = z.infer<typeof FollowUpPlanSchema>;

export const DecisionFactsSchema = z.object({
  pains: z.array(FactSchema).describe("Dolores y problemas de la persona detectados hasta ahora (solo los nuevos o que cambian en este turno)."),
  desires: z.array(FactSchema).describe("Deseos y objetivos de la persona (solo los nuevos o que cambian en este turno)."),
  objections: z.array(ObjectionSchema).describe("Objeciones puestas por la persona (solo las nuevas o que cambian en este turno)."),
});
export type DecisionFacts = z.infer<typeof DecisionFactsSchema>;

export const OrchestratorDecisionSchema = z.object({
  phase: PhaseIdSchema.describe("Fase en la que queda la conversación DESPUÉS de este turno."),
  phaseReason: z.string().describe("Por qué esa fase, en una frase. Menciona qué criterio de salida se cumple si cambia de fase."),
  scoreBreakdown: z
    .array(ScoreEntrySchema)
    .describe("Puntuación por criterio con el estado actual de la conversación. Incluye todos los criterios del arnés que tengan evidencia."),
  facts: DecisionFactsSchema.describe("Cambios en lo que sabes de la persona en este turno."),
  offerFit: OfferFitSchema.describe("Qué oferta encaja con la persona, si ya se sabe."),
  commitment: CommitmentSchema.describe(
    "Compromiso de la persona con dar el paso: not_asked (no se le ha pedido), asked (se le ha pedido y espera respuesta), yes, no, unclear."
  ),
  name: NameInfoSchema.describe("Lo que sabes del nombre de la persona."),
  sensitiveFlags: z
    .array(z.string())
    .describe(
      "Marcas de seguridad detectadas en este turno: «crisis», «menor», «medicacion», «embarazo», «ia_pregunta», etc. Vacío si no hay ninguna."
    ),
  nextAction: NextActionSchema.describe("Siguiente acción del sistema. Solo las permitidas en la fase de destino."),
  specialist: z
    .string()
    .nullable()
    .describe("Id del especialista que debe redactar el mensaje si el arnés define uno para este caso; null para el redactor normal."),
  brief: WriterBriefSchema.nullable().describe(
    "Instrucciones para el redactor. Obligatorio salvo con NO_REPLY (y con HANDOFF/CLOSE si no hay mensaje que enviar), donde es null."
  ),
  booking: BookingRequestSchema.nullable().describe("Datos para agendar la llamada. Solo con REQUEST_SLOT; si no, null."),
  followUp: FollowUpPlanSchema.nullable().describe("Seguimiento que se programa si la persona se calla. Solo con SCHEDULE_FOLLOWUP; si no, null."),
  ownerNotice: z
    .string()
    .nullable()
    .describe("Algo que la persona que lleva la cuenta debe saber aunque sigas tú (p. ej. «toma medicación»). null si no hay nada."),
  reason: z.string().describe("Frase corta para quien revisa: por qué esta acción."),
  rollingSummary: z
    .string()
    .describe("Resumen actualizado de toda la conversación hasta ahora (máx. unas 150 palabras), para el próximo turno. Sustituye al anterior."),
  /** With HANDOFF: the harness rule (rules.handoff[].id) that applies; its fixed message, if any, is sent verbatim. */
  handoffRuleId: z.string().nullable().optional(),
  /**
   * true only when the person has clearly said yes (now or earlier) to joining the waitlist / being
   * contacted by e-mail or WhatsApp about the program. Absent = false. Sticky once stored in the state.
   */
  waitlistConsent: z.boolean().optional(),
  /** CRM categories taken only from the harness's allowed keys and values; the reducer drops anything else. Absent = none. */
  categoryTags: z.array(z.object({ key: z.string(), value: z.string() })).optional(),
});
export type OrchestratorDecision = z.infer<typeof OrchestratorDecisionSchema>;

export const WriterOutputSchema = z.object({
  bubbles: z
    .array(z.string())
    .describe("Burbujas del DM en orden, tal como se enviarán. Texto plano, sin comillas envolventes ni etiquetas."),
  selfCheck: z
    .string()
    .describe("Una o dos frases: qué reglas del brief y de la voz has comprobado y si las cumples (preguntas, longitud, enlaces, saludo)."),
});
export type WriterOutput = z.infer<typeof WriterOutputSchema>;

// ─── Conversation state (storage; never shown to the model) ──────────────────

export const ScoreStateEntrySchema = z.object({
  value: z.number(),
  evidence: z.string(),
  /** ISO timestamp of the turn that set it. */
  at: z.string(),
});
export type ScoreStateEntry = z.infer<typeof ScoreStateEntrySchema>;

export const PhaseHistoryEntrySchema = z.object({ phase: PhaseIdSchema, at: z.string() });
export type PhaseHistoryEntry = z.infer<typeof PhaseHistoryEntrySchema>;

export const ConversationStateSchema = z.object({
  conversationId: z.string(),
  engine: EngineKindSchema,
  phase: PhaseIdSchema,
  phaseHistory: z.array(PhaseHistoryEntrySchema),
  score: z.number().nullable(),
  scoreBreakdown: z.record(z.string(), ScoreStateEntrySchema),
  pains: z.array(FactSchema),
  desires: z.array(FactSchema),
  objections: z.array(ObjectionSchema),
  offerFit: OfferFitSchema,
  commitment: CommitmentSchema,
  name: z.object({ value: z.string().nullable(), status: NameStatusSchema }),
  nextAction: NextActionSchema.nullable(),
  followUp: z.object({ at: z.string(), brief: WriterBriefSchema }).nullable(),
  rollingSummary: z.string(),
  summaryThroughMessageId: z.string().nullable(),
  sensitiveFlags: z.array(z.string()),
  /** CRM categories the orchestrator tagged the lead with (category -> value). */
  categories: z.record(z.string(), z.string()),
  /** What the lead wrote down (latest value wins). Only leaves towards a CRM with `waitlist.consentAt` set and the field policy's say-so. */
  contact: z.object({ email: z.string().nullable(), phone: z.string().nullable() }).default({ email: null, phone: null }),
  /** ISO timestamp of the first clear yes to the waitlist; null while there is none. */
  waitlist: z.object({ consentAt: z.string().nullable() }).default({ consentAt: null }),
  turns: z.number(),
  /** Optimistic-lock counter; the store increments it on every write. */
  version: z.number(),
});
export type ConversationState = z.infer<typeof ConversationStateSchema>;

export function initialConversationState(conversationId: string, engine: EngineKind): ConversationState {
  return {
    conversationId,
    engine,
    phase: "CONEXION_INICIAL",
    phaseHistory: [],
    score: null,
    scoreBreakdown: {},
    pains: [],
    desires: [],
    objections: [],
    offerFit: { offerId: null, status: "undecided", reason: "" },
    commitment: "not_asked",
    name: { value: null, status: "unknown" },
    nextAction: null,
    followUp: null,
    rollingSummary: "",
    summaryThroughMessageId: null,
    sensitiveFlags: [],
    categories: {},
    contact: { email: null, phone: null },
    waitlist: { consentAt: null },
    turns: 0,
    version: 0,
  };
}

// ─── CRM ─────────────────────────────────────────────────────────────────────

export const FieldPolicyFieldSchema = z.enum([
  "stage",
  "phase",
  "score",
  "offerInterest",
  "leadSource",
  "turns",
  "lastActivityAt",
  "callBooked",
  "contact",
  "waitlist",
]);
export type FieldPolicyField = z.infer<typeof FieldPolicyFieldSchema>;

/** What a client lets out of the setter towards its CRM. Anything not allowed is dropped. */
export const FieldPolicySchema = z.object({
  allow: z.array(FieldPolicyFieldSchema),
  /** category id -> allowed values; a lead value outside the list is dropped. */
  categories: z.record(z.string(), z.array(z.string())),
});
export type FieldPolicy = z.infer<typeof FieldPolicySchema>;

export const CrmEventTypeSchema = z.enum([
  "lead.created",
  "lead.phase_changed",
  "lead.score_changed",
  "lead.stage_changed",
  "lead.waitlist_joined",
  "lead.updated",
]);
export type CrmEventType = z.infer<typeof CrmEventTypeSchema>;
export const CRM_EVENT_TYPES = CrmEventTypeSchema.options;

/**
 * The only thing that leaves the setter towards a CRM. `.strict()` on purpose:
 * pains, desires, objections, summaries or message text must never fit in here.
 */
export const CrmEventSchema = z
  .object({
    id: z.uuid(),
    type: CrmEventTypeSchema,
    occurredAt: z.iso.datetime({ offset: true }),
    /** Harness client key. */
    client: z.string(),
    /** Instagram username of the account that talks to the lead. */
    account: z.string(),
    lead: z
      .object({
        participantId: z.string(),
        username: z.string().nullable(),
        stage: z.string().optional(),
        phase: z.string().optional(),
        score: z.number().nullable().optional(),
        categories: z.record(z.string(), z.string()),
        /** Only with explicit consent (`consentAt`) and when the field policy allows `contact`. */
        contact: z
          .object({
            email: z.string().optional(),
            phone: z.string().optional(),
            consentAt: z.string(),
          })
          .strict()
          .optional(),
        /** true only when the lead consented to the waitlist and the field policy allows `waitlist`. */
        waitlist: z.boolean().optional(),
      })
      .strict(),
    previous: z
      .object({
        stage: z.string().optional(),
        phase: z.string().optional(),
        score: z.number().nullable().optional(),
      })
      .strict(),
  })
  .strict();
export type CrmEvent = z.infer<typeof CrmEventSchema>;

// ─── Validation ──────────────────────────────────────────────────────────────

export const ViolationSchema = z.object({
  /** Stable machine code, e.g. "banned_phrase", "too_many_questions", "score_out_of_range". */
  code: z.string(),
  message: z.string(),
  /** hard: the draft cannot go out as is (repair or fall back); soft: log it, send anyway. */
  severity: z.enum(["hard", "soft"]),
  bubbleIndex: z.number().optional(),
});
export type Violation = z.infer<typeof ViolationSchema>;

export const ValidationResultSchema = z.object({
  /** true when there is no hard violation. */
  ok: z.boolean(),
  violations: z.array(ViolationSchema),
});
export type ValidationResult = z.infer<typeof ValidationResultSchema>;

/** Builds a ValidationResult from a list of violations (ok = no hard one). */
export function validationResult(violations: Violation[]): ValidationResult {
  return { ok: !violations.some((v) => v.severity === "hard"), violations };
}

// ─── LLM usage ───────────────────────────────────────────────────────────────

export const LlmUsageSchema = z.object({
  /** "orchestrator" | "writer" | "repair" | "judge" | any specialist id. */
  agent: z.string(),
  model: z.string(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  latencyMs: z.number(),
  stopReason: z.string().optional(),
});
export type LlmUsage = z.infer<typeof LlmUsageSchema>;

// ─── Turn record (mirrors the SetterTurn table) ──────────────────────────────

/** Suggested values for `TurnRecord.outcome` (it is a free string in the table). */
export const TURN_OUTCOMES = [
  "SENT",
  "DRAFTED",
  "HANDOFF",
  "NO_REPLY",
  "CLOSED",
  "BOOKING_REQUESTED",
  "FOLLOWUP_SCHEDULED",
  "SHADOWED",
  "SKIPPED",
  "OWNER_TOOK_OVER",
  "BLOCKED",
  "ERROR",
] as const;
export type TurnOutcome = (typeof TURN_OUTCOMES)[number];

export const TurnRecordSchema = z.object({
  conversationId: z.string(),
  instagramAccountId: z.string(),
  triggerMessageId: z.string(),
  jobId: z.string().nullable(),
  mode: RunModeSchema,
  engine: EngineKindSchema,
  harnessHash: z.string(),
  harnessVersion: z.number().nullable(),
  phaseBefore: z.string().nullable(),
  phaseAfter: z.string().nullable(),
  scoreBefore: z.number().nullable(),
  scoreAfter: z.number().nullable(),
  /** The orchestrator's decision as parsed, or whatever was left of it when the turn failed. */
  decision: z.unknown(),
  brief: WriterBriefSchema.nullable(),
  bubbles: z.array(z.string()),
  validation: ValidationResultSchema,
  repaired: z.boolean(),
  /** One of TURN_OUTCOMES (free string in the table). */
  outcome: z.string(),
  error: z.string().nullable(),
  latencyMs: z.number(),
});
export type TurnRecord = z.infer<typeof TurnRecordSchema>;

// ─── Bounds (LLM schemas carry none, so they are checked here) ───────────────

export interface DecisionBoundsOptions {
  scoreMin?: number;
  scoreMax?: number;
  intensityMin?: number;
  intensityMax?: number;
  maxBubblesMin?: number;
  /** Harness `writer.maxBubbles` is the usual value; default 5. */
  maxBubblesMax?: number;
}

const BOUNDS_DEFAULTS: Required<DecisionBoundsOptions> = {
  scoreMin: 0,
  scoreMax: 10,
  intensityMin: 1,
  intensityMax: 5,
  maxBubblesMin: 1,
  maxBubblesMax: 5,
};

/**
 * Numeric bounds the structured-output schema cannot express: score values are
 * integers in [0,10], fact intensity integers in [1,5] (or null), maxBubbles an
 * integer in [1,5] — for the brief and for the follow-up brief. Every violation
 * is "hard" (the caller repairs the decision or falls back).
 */
export function validateDecisionBounds(decision: OrchestratorDecision, opts: DecisionBoundsOptions = {}): Violation[] {
  const o = { ...BOUNDS_DEFAULTS, ...opts };
  const out: Violation[] = [];
  const hard = (code: string, message: string): void => {
    out.push({ code, message, severity: "hard" });
  };

  for (const entry of decision.scoreBreakdown) {
    const v = entry.value;
    if (!Number.isInteger(v) || v < o.scoreMin || v > o.scoreMax) {
      hard("score_out_of_range", `scoreBreakdown[${entry.criterionId}].value = ${v}: debe ser un entero de ${o.scoreMin} a ${o.scoreMax}.`);
    }
  }

  const groups: Array<[string, Fact[]]> = [
    ["pains", decision.facts.pains],
    ["desires", decision.facts.desires],
    ["objections", decision.facts.objections],
  ];
  for (const [group, facts] of groups) {
    for (const f of facts) {
      if (f.intensity === null) continue;
      if (!Number.isInteger(f.intensity) || f.intensity < o.intensityMin || f.intensity > o.intensityMax) {
        hard("intensity_out_of_range", `facts.${group}[${f.id}].intensity = ${f.intensity}: debe ser un entero de ${o.intensityMin} a ${o.intensityMax} o null.`);
      }
    }
  }

  const briefs: Array<[string, WriterBrief | null | undefined]> = [
    ["brief", decision.brief],
    ["followUp.brief", decision.followUp?.brief],
  ];
  for (const [where, brief] of briefs) {
    if (!brief) continue;
    const n = brief.maxBubbles;
    if (!Number.isInteger(n) || n < o.maxBubblesMin || n > o.maxBubblesMax) {
      hard("max_bubbles_out_of_range", `${where}.maxBubbles = ${n}: debe ser un entero de ${o.maxBubblesMin} a ${o.maxBubblesMax}.`);
    }
  }

  if (decision.followUp && !(decision.followUp.afterHours > 0)) {
    hard("follow_up_hours_invalid", `followUp.afterHours = ${decision.followUp.afterHours}: debe ser mayor que 0.`);
  }

  return out;
}
