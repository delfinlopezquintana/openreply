/**
 * Shared EffectiveHarness fixture for the setter v2 tests (all workstreams).
 * Realistic Spanish health-coaching client. Use `makeTestHarness({...})` to override
 * top-level sections (shallow per section). Do not import from production code.
 */
import { EffectiveHarnessSchema, type EffectiveHarness } from "@/lib/setter/harness/schema";

const ALL_ACTIONS = [
  "REPLY", "OFFER_BOOKING", "SEND_BOOKING_LINK", "PROPOSE_SLOTS", "REQUEST_SLOT",
  "HANDOFF", "NO_REPLY", "CLOSE", "SCHEDULE_FOLLOWUP",
] as const;

export const TEST_HARNESS: EffectiveHarness = {
  schemaVersion: 1,
  meta: { name: "test-client", description: "Cliente de prueba (coaching de salud)", updatedAt: "2026-12-09" },
  packs: ["health_coaching"],
  client: {
    key: "testclient", accounts: ["test.client"], ownerName: "Nahum",
    contactLabel: "Persona", locale: "es-ES", timeZone: "Europe/Madrid",
  },
  runtime: {
    engine: "V2", dryRun: true, takeNewConversations: false, templatePhrase: null, debounceMs: 60000,
    typing: { charsPerSecond: 5, minMs: 2500, maxMs: 40000, jitter: 0.15 },
    businessHours: null, firstReplyJitterMs: { min: 0, max: 0 }, historyWindow: 30,
    followUps: { max: 1, minHours: 20, maxHours: 22 }, canaryNewConversations: false,
  },
  models: {
    orchestrator: { model: "claude-opus-5-5", effort: "medium", maxTokens: 8000 },
    writer: { model: "claude-sonnet-5-5", effort: "medium", maxTokens: 4000 },
    judge: { model: "claude-sonnet-5-5", effort: "low", maxTokens: 2000 },
    pricing: {
      "claude-sonnet-5-5": { inputPerMTok: 3, outputPerMTok: 15 },
      "claude-opus-5-5": { inputPerMTok: 5, outputPerMTok: 25 },
    },
  },
  cache: { ttl: "1h" },
  phases: [
    { id: "CONEXION_INICIAL", label: "Conexión", goal: "Rapport y confianza", exitCriteria: ["Ha contado algo suyo"], allowedActions: ["REPLY", "NO_REPLY", "HANDOFF", "CLOSE"], enabled: true },
    { id: "DESCUBRIMIENTO", label: "Descubrimiento", goal: "Dolor actual y deseo", exitCriteria: ["Al menos un dolor y un deseo"], allowedActions: ["REPLY", "NO_REPLY", "HANDOFF", "CLOSE"], enabled: true },
    { id: "CUALIFICACION", label: "Cualificación", goal: "¿Encaja con alguna oferta?", exitCriteria: ["offerFit decidido"], allowedActions: ["REPLY", "HANDOFF", "CLOSE", "NO_REPLY"], enabled: true },
    { id: "COMPROMISO", label: "Compromiso", goal: "¿Abierta a empezar ya con ayuda?", exitCriteria: ["commitment yes/no"], allowedActions: ["REPLY", "OFFER_BOOKING", "HANDOFF", "NO_REPLY"], enabled: true },
    { id: "OBJECIONES", label: "Objeciones", goal: "Resolver la duda sin presionar", exitCriteria: ["Objeción tratada"], allowedActions: ["REPLY", "OFFER_BOOKING", "HANDOFF", "SCHEDULE_FOLLOWUP", "CLOSE"], enabled: true },
    { id: "AGENDAR", label: "Agendar", goal: "Que reserve la llamada", exitCriteria: ["Enlace enviado o hueco pedido"], allowedActions: [...ALL_ACTIONS], enabled: true },
    { id: "SEGUIMIENTO", label: "Seguimiento", goal: "Retomar sin presionar", exitCriteria: [], allowedActions: ["REPLY", "SCHEDULE_FOLLOWUP", "CLOSE", "NO_REPLY"], enabled: true },
    { id: "NURTURE", label: "Nutrir", goal: "Dejar la puerta abierta", exitCriteria: [], allowedActions: ["REPLY", "CLOSE", "NO_REPLY"], enabled: true },
    { id: "DESCALIFICADO", label: "No encaja", goal: "Cerrar con cariño y un recurso", exitCriteria: [], allowedActions: ["REPLY", "CLOSE", "NO_REPLY"], enabled: true },
    { id: "CERRADO", label: "Cerrado", goal: "Nada más que hacer", exitCriteria: [], allowedActions: ["NO_REPLY", "CLOSE"], enabled: true },
  ],
  scoring: {
    criteria: [
      { id: "pain_intensity", label: "Dolor", description: "Cuánto le pesa su situación actual", weight: 1 },
      { id: "desire_clarity", label: "Deseo", description: "Lo claro que tiene lo que quiere", weight: 1 },
      { id: "urgency", label: "Urgencia", description: "Quiere cambiarlo ya", weight: 1 },
      { id: "offer_fit", label: "Encaje", description: "Encaja con una oferta", weight: 1 },
      { id: "openness", label: "Apertura", description: "Abierta a que la guíen e invertir", weight: 1 },
      { id: "engagement", label: "Implicación", description: "Contesta con detalle", weight: 1 },
    ],
    bookingThreshold: 5, minPainsBeforeBooking: 1, minDesiresBeforeBooking: 1, minLeadRepliesBeforeBooking: 5,
    inboundBookingRequest: "allow_after_one_pain",
  },
  offers: [
    { id: "integra", name: "Integra", summary: "Acompañamiento 1 a 1 de digestión", fit: ["Problemas digestivos de meses"], notFit: ["Menores", "TCA activo"], booking: { linkPlaceholder: "ENLACE_INTEGRA", calendar: "calendly" } },
    { id: "activa", name: "Activa", summary: "Programa de pérdida de grasa", fit: ["Quiere perder grasa sin contar calorías"], notFit: ["Embarazo"], booking: { linkPlaceholder: "ENLACE_ACTIVA", calendar: "none" } },
  ],
  links: { ENLACE_INTEGRA: "https://calendly.com/test/integra", ENLACE_ACTIVA: "https://calendar.app.google/test" },
  resources: {},
  writer: {
    maxBubbles: 3, maxWordsPerBubble: 35, maxWordsPerTurn: 70, maxQuestions: 1, questionWithLink: null,
    emojis: { policy: "whitelist", allowed: ["🙌🏻", "💪🏻", "😄", "👉🏻", "🔥"] },
    bannedPhrases: ["excelente pregunta", "estoy aquí para ayudarte", "sin prisa", "cómo lo llevas"],
    bannedPatterns: ["transforma(r)? tu vida"],
    greetingGapHours: 12,
  },
  rules: {
    never: ["Dar precios por DM", "Prometer curas o resultados", "Inventar huecos, cifras o datos"],
    handoff: [
      { id: "crisis", when: "Habla de hacerse daño o de no querer vivir", message: "Si estás en peligro ahora mismo, llama al 112. Y si necesitas hablar con alguien, en el 024 te atienden gratis y a cualquier hora.", urgent: true },
      { id: "minor", when: "Es menor de edad o lo parece", message: null, urgent: false },
      { id: "asks_if_ai", when: "Pregunta si es un bot o una IA", message: "Me ayudo de un asistente con IA, pero leo todas las conversaciones", urgent: false },
      { id: "price_third_time", when: "Insiste en el precio por tercera vez", message: null, urgent: false },
    ],
    close: ["Insultos, spam o mensajes sexuales"],
    objections: [{ id: "time", trigger: "No tengo tiempo", response: "Coste de oportunidad: cuánto tiempo lleva así" }],
  },
  safety: {
    crisisLines: { "es-ES": "Si estás en peligro ahora mismo, llama al 112. Y si necesitas hablar con alguien, en el 024 te atienden gratis y a cualquier hora." },
    minorText: { "es-ES": "Gracias por escribir! Esto es para mayores de edad, cuídate mucho" },
    aiDisclosure: { "es-ES": "Me ayudo de un asistente con IA, pero leo todas las conversaciones" },
    crisisKeywords: { "es-ES": ["suicid", "quitarme la vida", "no quiero vivir", "hacerme daño", "autolesi"] },
    minorKeywords: { "es-ES": ["tengo 14", "tengo 15", "tengo 16", "tengo 17", "en el instituto", "soy menor"] },
  },
  texts: {
    orchestrator: "Eres el orquestador del setter.", writer: "Eres el redactor de DMs.", safety: "Reglas de seguridad.",
    playbook: "Cómo lleva Nahum la conversación.", voice: "Escribe rápido, con !!! y sin ¿.", knowledge: "Estado de la agenda: plazas abiertas.",
    examples: ["Muy buenas !!! Has podido revisar mi mensaje? 🙌🏻"],
  },
  crm: {
    enabled: false, provider: "webhook", url: null, secretEnv: null, airtable: null, categoryHints: {},
    events: ["lead.created", "lead.phase_changed", "lead.score_changed", "lead.stage_changed"],
    fieldPolicy: { allow: ["stage", "phase", "score", "offerInterest"], categories: { offerInterest: ["integra", "activa", "no_encaja"] }, deny: ["pains", "desires", "objections", "rollingSummary", "sensitiveFlags"] },
  },
  locks: ["safety", "rules.handoff[crisis]", "rules.handoff[minor]", "rules.handoff[asks_if_ai]", "writer.maxQuestions:max", "phases[CONEXION_INICIAL].enabled", "phases[DESCUBRIMIENTO].enabled", "crm.fieldPolicy.deny"],
  hash: "0".repeat(64),
  sources: [{ layer: "global", name: "global", version: null, hash: "1".repeat(64) }],
};

/** Valid by construction (parsed); override whole sections shallowly. */
export function makeTestHarness(overrides: Partial<EffectiveHarness> = {}): EffectiveHarness {
  return EffectiveHarnessSchema.parse({ ...structuredClone(TEST_HARNESS), ...overrides });
}
