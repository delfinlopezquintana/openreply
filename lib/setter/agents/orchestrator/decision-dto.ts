/**
 * Setter v2 — the orchestrator's wire format (anti-corruption layer).
 *
 * The domain type `OrchestratorDecision` (core/types.ts) is rich: nullable fields,
 * three fact lists, a nested brief inside the follow-up… Compiled as a structured-output
 * grammar it is too large for the API ("compiled grammar is too large"). So the model
 * answers this FLAT DTO — no nullables (empty string / 0 instead), one fact list with a
 * `kind`, booking and follow-up as plain fields — and `decisionFromDto` maps it to the
 * domain type. Nothing outside this folder sees the DTO.
 */
import { z } from "zod";
import {
  BriefIntentSchema,
  CommitmentSchema,
  FactStatusSchema,
  GreetingModeSchema,
  NameActionSchema,
  NameStatusSchema,
  NextActionSchema,
  OfferFitStatusSchema,
  PhaseIdSchema,
  type Fact,
  type Objection,
  type OrchestratorDecision,
  type WriterBrief,
} from "../../core/types";

const DtoFactSchema = z.object({
  kind: z.enum(["pain", "desire", "objection"]).describe("pain = dolor de su situación actual; desire = deseo del resultado que busca; objection = objeción."),
  id: z.string().describe("Id estable (minúsculas y guiones bajos). Reutiliza el del estado si es el mismo hecho."),
  text: z.string().describe("El hecho con las palabras de la persona, en una frase."),
  intensity: z.number().describe("De 1 (apenas le pesa) a 5 (le consume); 0 si aún no se sabe."),
  evidence: z.string().describe("Cita breve del mensaje que lo demuestra."),
  status: FactStatusSchema,
  handled: z.boolean().describe("Solo objeciones: true si la persona ha dado por buena tu respuesta. false en lo demás."),
});

const DtoBriefSchema = z.object({
  intent: BriefIntentSchema,
  goal: z.string(),
  acknowledge: z.string(),
  keyPoints: z.array(z.string()),
  question: z.string().describe("La única pregunta, como intención. Cadena vacía si no hay pregunta."),
  facts: z.array(z.string()),
  links: z.array(z.string()).describe("Nombres de marcadores de enlace, sin corchetes ni URL."),
  nameAction: NameActionSchema,
  addressAs: z.string().describe("Nombre ya confirmado con el que dirigirse a la persona; cadena vacía si no."),
  greeting: GreetingModeSchema,
  tone: z.string(),
  maxBubbles: z.number(),
  mustAvoid: z.array(z.string()),
});

export const OrchestratorDecisionDtoSchema = z.object({
  phase: PhaseIdSchema,
  phaseReason: z.string(),
  scoreBreakdown: z.array(z.object({ criterionId: z.string(), value: z.number(), evidence: z.string() })),
  facts: z.array(DtoFactSchema).describe("Solo lo nuevo o lo que cambia en este turno."),
  offerId: z.string().describe("Id de la oferta que encaja; cadena vacía si ninguna o no se sabe."),
  offerStatus: OfferFitStatusSchema,
  offerReason: z.string(),
  commitment: CommitmentSchema.describe(
    "Compromiso con el paso que le has propuesto (la llamada, la compra o el recurso gratuito): not_asked (aún no se le ha propuesto), asked (se le ha propuesto y falta su respuesta), yes (ha dicho que sí: «sí», «vale», «pásamelo», «quiero»; entonces toca mandar el enlace), no, unclear."
  ),
  nameCandidate: z.string().describe("Nombre de pila deducido; cadena vacía si no hay."),
  nameStatus: NameStatusSchema,
  sensitiveFlags: z.array(z.string()),
  nextAction: NextActionSchema,
  specialist: z.string().describe("Cadena vacía salvo que la configuración nombre un especialista."),
  hasBrief: z.boolean().describe("false con NO_REPLY o con un HANDOFF/CLOSE silencioso; true en lo demás."),
  brief: DtoBriefSchema.describe("Si hasBrief es false, rellénalo igualmente con valores vacíos: se ignora."),
  bookingAvailability: z.string().describe("Solo con REQUEST_SLOT: cuándo le viene bien, con sus palabras. Vacío si no."),
  bookingTimeZone: z.string(),
  bookingEmail: z.string(),
  followUpHours: z
    .number()
    .describe("Con SCHEDULE_FOLLOWUP, SEND_BOOKING_LINK o REPLY: horas de espera antes del recordatorio. 0 si no hay recordatorio."),
  followUpGoal: z.string().describe("Qué debe lograr el recordatorio, en una frase. Vacío si no hay."),
  ownerNotice: z.string().describe("Aviso para quien lleva la cuenta; vacío si no hay."),
  handoffRule: z.string().describe("Con HANDOFF: el id de la regla de «Pasar a una persona del equipo» que se aplica. Vacío si no es por una regla."),
  waitlistConsent: z
    .boolean()
    .describe("true solo si la persona ha dicho con claridad que sí a apuntarse a la lista de espera o a que la contacten por correo o WhatsApp sobre el programa (ahora o en un turno anterior). false en lo demás."),
  categoryTags: z
    .array(z.object({ key: z.string(), value: z.string() }))
    .describe("Categorías del CRM tomadas SOLO de las claves y valores permitidos que lista la configuración. [] si no hay nada nuevo."),
  reason: z.string(),
  rollingSummary: z.string(),
});
export type OrchestratorDecisionDto = z.infer<typeof OrchestratorDecisionDtoSchema>;

/** Text appended to the output contract: how the flat format maps to the fields described above it. */
export const DTO_FORMAT_NOTE = `## Formato de salida (campos planos)

La decisión se devuelve en un formato plano. Equivalencias con lo explicado arriba:
- Dolores, deseos y objeciones van en una sola lista \`facts\`, cada uno con \`kind\` (pain, desire u objection). intensity 0 significa «aún no se sabe». handled solo cuenta en las objeciones.
- offerFit va en offerId (cadena vacía si ninguna), offerStatus y offerReason. name va en nameCandidate (vacío si no hay) y nameStatus.
- Donde arriba dice null, aquí va cadena vacía: specialist, question y addressAs del brief, ownerNotice.
- hasBrief es false cuando no hay mensaje que enviar (NO_REPLY, o HANDOFF/CLOSE silencioso); entonces el brief se rellena con valores vacíos y se ignora.
- booking va en bookingAvailability, bookingTimeZone y bookingEmail (vacíos salvo con REQUEST_SLOT). La oferta de la llamada es offerId.
- followUp va en followUpHours (0 si no hay recordatorio) y followUpGoal: el recordatorio lo escribe el redactor con ese objetivo, breve y sin presión. Vale con SCHEDULE_FOLLOWUP, con SEND_BOOKING_LINK (recordatorio tras enviar el enlace) y con REPLY (contestas ahora y dejas un recordatorio por si no responde). SCHEDULE_FOLLOWUP significa NO escribir nada ahora: si hay que contestar ya (por ejemplo, confirmar que queda apuntada cuando acaba de dar sus datos), usa REPLY con followUpHours.
- waitlistConsent: true solo ante un sí claro a la lista de espera o a ser contactada por correo o WhatsApp; una vez dado, sigue en true. categoryTags: [{key, value}] con las categorías del CRM (solo las permitidas), [] si no hay nada nuevo.
- No hay campo de horas propuestas: si toca proponerlas, el sistema las añade.
- handoffRule: con HANDOFF por una regla de la cuenta, su id exacto. Si esa regla tiene mensaje fijo, el sistema lo envía tal cual (no hace falta brief); si no tiene, el traspaso es en silencio.`;

const orNull = (s: string): string | null => (s.trim() === "" ? null : s.trim());

function briefFromDto(b: OrchestratorDecisionDto["brief"]): WriterBrief {
  return {
    intent: b.intent,
    goal: b.goal,
    acknowledge: b.acknowledge,
    keyPoints: b.keyPoints,
    question: orNull(b.question),
    facts: b.facts,
    links: b.links.map((l) => l.replace(/^\[|\]$/g, "").trim()).filter(Boolean),
    slots: [],
    nameAction: b.nameAction,
    addressAs: orNull(b.addressAs),
    greeting: b.greeting,
    tone: b.tone,
    maxBubbles: b.maxBubbles,
    mustAvoid: b.mustAvoid,
  };
}

export function followUpBrief(goal: string, addressAs: string | null): WriterBrief {
  return {
    intent: "follow_up",
    goal,
    acknowledge: "",
    keyPoints: [goal],
    question: null,
    facts: [],
    links: [],
    slots: [],
    nameAction: "none",
    addressAs,
    greeting: "allowed",
    tone: "breve, cercano y sin presión",
    maxBubbles: 1,
    mustAvoid: ["No repetir lo que ya se dijo", "No presionar ni meter urgencia"],
  };
}

export function decisionFromDto(dto: OrchestratorDecisionDto): OrchestratorDecision {
  const toFact = (f: OrchestratorDecisionDto["facts"][number]): Fact => ({
    id: f.id,
    text: f.text,
    intensity: f.intensity > 0 ? f.intensity : null,
    evidence: f.evidence,
    status: f.status,
  });
  const brief = dto.hasBrief ? briefFromDto(dto.brief) : null;
  const wantsBooking = dto.nextAction === "REQUEST_SLOT" || dto.bookingAvailability.trim() !== "";
  const tags = dto.categoryTags.map((t) => ({ key: t.key.trim(), value: t.value.trim() })).filter((t) => t.key !== "" && t.value !== "");
  return {
    phase: dto.phase,
    phaseReason: dto.phaseReason,
    scoreBreakdown: dto.scoreBreakdown,
    facts: {
      pains: dto.facts.filter((f) => f.kind === "pain").map(toFact),
      desires: dto.facts.filter((f) => f.kind === "desire").map(toFact),
      objections: dto.facts.filter((f) => f.kind === "objection").map((f): Objection => ({ ...toFact(f), handled: f.handled })),
    },
    offerFit: { offerId: orNull(dto.offerId), status: dto.offerStatus, reason: dto.offerReason },
    commitment: dto.commitment,
    name: { candidate: orNull(dto.nameCandidate), status: dto.nameStatus },
    sensitiveFlags: dto.sensitiveFlags,
    nextAction: dto.nextAction,
    specialist: orNull(dto.specialist),
    brief,
    booking: wantsBooking
      ? { offerId: dto.offerId.trim(), availabilityText: dto.bookingAvailability.trim(), timeZone: dto.bookingTimeZone.trim(), email: dto.bookingEmail.trim() }
      : null,
    followUp: dto.followUpHours > 0 && dto.followUpGoal.trim() ? { afterHours: dto.followUpHours, brief: followUpBrief(dto.followUpGoal.trim(), brief?.addressAs ?? null) } : null,
    ownerNotice: orNull(dto.ownerNotice),
    reason: dto.reason,
    rollingSummary: dto.rollingSummary,
    handoffRuleId: dto.nextAction === "HANDOFF" ? orNull(dto.handoffRule) : null,
    ...(dto.waitlistConsent ? { waitlistConsent: true } : {}),
    ...(tags.length > 0 ? { categoryTags: tags } : {}),
  };
}

/** Inverse mapping (tests, fixtures, fake LLMs). Follow-up briefs collapse to their goal. */
export function decisionToDto(d: OrchestratorDecision): OrchestratorDecisionDto {
  const fact = (kind: "pain" | "desire" | "objection") => (f: Fact & { handled?: boolean }) => ({
    kind,
    id: f.id,
    text: f.text,
    intensity: f.intensity ?? 0,
    evidence: f.evidence,
    status: f.status,
    handled: f.handled ?? false,
  });
  const b = d.brief;
  return {
    phase: d.phase,
    phaseReason: d.phaseReason,
    scoreBreakdown: d.scoreBreakdown,
    facts: [...d.facts.pains.map(fact("pain")), ...d.facts.desires.map(fact("desire")), ...d.facts.objections.map(fact("objection"))],
    offerId: d.offerFit.offerId ?? d.booking?.offerId ?? "",
    offerStatus: d.offerFit.status,
    offerReason: d.offerFit.reason,
    commitment: d.commitment,
    nameCandidate: d.name.candidate ?? "",
    nameStatus: d.name.status,
    sensitiveFlags: d.sensitiveFlags,
    nextAction: d.nextAction,
    specialist: d.specialist ?? "",
    hasBrief: b !== null,
    brief: {
      intent: b?.intent ?? "reply",
      goal: b?.goal ?? "",
      acknowledge: b?.acknowledge ?? "",
      keyPoints: b?.keyPoints ?? [],
      question: b?.question ?? "",
      facts: b?.facts ?? [],
      links: b?.links ?? [],
      nameAction: b?.nameAction ?? "none",
      addressAs: b?.addressAs ?? "",
      greeting: b?.greeting ?? "none",
      tone: b?.tone ?? "",
      maxBubbles: b?.maxBubbles ?? 1,
      mustAvoid: b?.mustAvoid ?? [],
    },
    bookingAvailability: d.booking?.availabilityText ?? "",
    bookingTimeZone: d.booking?.timeZone ?? "",
    bookingEmail: d.booking?.email ?? "",
    followUpHours: d.followUp?.afterHours ?? 0,
    followUpGoal: d.followUp?.brief.goal ?? "",
    ownerNotice: d.ownerNotice ?? "",
    handoffRule: d.handoffRuleId ?? "",
    waitlistConsent: d.waitlistConsent === true,
    categoryTags: (d.categoryTags ?? []).map((t) => ({ key: t.key, value: t.value })),
    reason: d.reason,
    rollingSummary: d.rollingSummary,
  };
}
