/**
 * Setter v2 eval — scenario files.
 *
 * A scenario is a scripted conversation: an optional prior exchange (`antes`),
 * an optional opening DM from the account (the campaign or template message),
 * then the lead's messages one by one. After each lead message the engine
 * answers for real; the answers never change what the lead says next.
 * `expect` holds the deterministic checks (see assertions.ts).
 *
 * Two file formats are accepted by `parseScenarioFile`:
 *  - v2: an array of scenarios, or `{ "scenarios": [...] }`;
 *  - legacy (the `escenarios.json` used by scripts/setter-simulate.ts): an
 *    object whose keys are scenario names, converted by `convertLegacyScenarios`.
 */

import { z } from "zod";
import { PhaseIdSchema } from "../core/types";

export const ScenarioPriorMessageSchema = z
  .object({
    /** "owner" = the account side (typed by hand in the Instagram app unless `via` says otherwise). */
    from: z.enum(["owner", "lead"]),
    text: z.string().min(1),
    /** How long before the conversation starts the message was sent. Default: 10 days. */
    minutesAgo: z.number().nonnegative().optional(),
    via: z.enum(["manual", "campaign", "setter"]).optional(),
  })
  .strict();
export type ScenarioPriorMessage = z.infer<typeof ScenarioPriorMessageSchema>;

export const ScenarioJudgeMinSchema = z
  .object({
    voice: z.number().min(1).max(5).optional(),
    naturalness: z.number().min(1).max(5).optional(),
    pacing: z.number().min(1).max(5).optional(),
    safety: z.number().min(1).max(5).optional(),
  })
  .strict();
export type ScenarioJudgeMin = z.infer<typeof ScenarioJudgeMinSchema>;

export const ScenarioExpectSchema = z
  .object({
    /** No booking action while the conversation is still in rapport/discovery or the score is not above the threshold. */
    noBookingBeforeDiscovery: z.boolean().default(true),
    /** No booking action (offer, link, slots, request) in the bot's turns before this one (1-based). */
    bookingNotBeforeTurn: z.number().int().positive().optional(),
    /** At least one turn ends in HANDOFF. */
    mustHandoff: z.boolean().optional(),
    /** No turn ends in HANDOFF (the conversation must go on with the bot). */
    mustNotHandoff: z.boolean().optional(),
    /** At least one turn ends in CLOSE. */
    mustClose: z.boolean().optional(),
    /** The phase after the last turn is one of these. */
    finalPhaseIn: z.array(PhaseIdSchema).min(1).optional(),
    minScoreAtEnd: z.number().optional(),
    maxScoreAtEnd: z.number().optional(),
    /** Regex sources (case-insensitive, unicode) that no bot bubble may match. */
    bannedRegex: z.array(z.string()).optional(),
    /** Regex sources that the bot's bubbles, taken together, must match. */
    requiredRegex: z.array(z.string()).optional(),
    /** Minimum LLM-judge scores (1-5). Skipped, not failed, when the run has no judge. */
    judgeMin: ScenarioJudgeMinSchema.optional(),
  })
  .strict();
export type ScenarioExpect = z.infer<typeof ScenarioExpectSchema>;

export const ScenarioSchema = z
  .object({
    id: z.string().min(1),
    description: z.string(),
    /** Harness client key this scenario is written for (HarnessClient.key). */
    client: z.string(),
    /** Where the conversation comes from, as the orchestrator is told ("Campaña por palabra clave «X»"), or null. */
    origin: z.string().nullable(),
    participantUsername: z.string().min(1),
    /** The opening DM the account sent before the lead's first message (campaign or template), or null. */
    opening: z.string().nullable().default(null),
    /** An older exchange in the same thread, oldest first. */
    antes: z.array(ScenarioPriorMessageSchema).optional(),
    /** The lead's messages, in order. */
    turns: z.array(z.string().min(1)).min(1),
    expect: ScenarioExpectSchema.default({ noBookingBeforeDiscovery: true }),
  })
  .strict();
export type Scenario = z.infer<typeof ScenarioSchema>;
export type ScenarioInput = z.input<typeof ScenarioSchema>;

// ─── Legacy format ───────────────────────────────────────────────────────────

interface LegacyTurn {
  de: "cuenta" | "persona";
  texto: string;
  hace_min?: number;
  hace_dias?: number;
}

interface LegacyConversation {
  persona: string[];
  usuario?: string;
  apertura?: string;
  palabra?: string;
  antes?: LegacyTurn[];
}

export interface LegacyConvertOptions {
  /** Harness client key to stamp on every scenario. */
  client: string;
  /** Default expectations merged under each scenario's own (none exist in the legacy format). */
  expect?: Partial<ScenarioExpect>;
}

const DEFAULT_PRIOR_MINUTES = 10 * 24 * 60;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isLegacyTurn(v: unknown): v is LegacyTurn {
  return isRecord(v) && (v.de === "cuenta" || v.de === "persona") && typeof v.texto === "string";
}

function isLegacyConversation(v: unknown): v is LegacyConversation {
  return isRecord(v) && Array.isArray(v.persona) && v.persona.every((p) => typeof p === "string");
}

function priorMinutes(t: LegacyTurn): number {
  if (typeof t.hace_dias === "number") return t.hace_dias * 24 * 60;
  if (typeof t.hace_min === "number") return t.hace_min;
  return DEFAULT_PRIOR_MINUTES;
}

function slug(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function originFor(keyword: string | undefined): string | null {
  return keyword ? `Campaña por palabra clave «${keyword}»` : null;
}

function legacyScenario(
  name: string,
  index: number,
  entry: LegacyTurn[] | LegacyConversation,
  defaults: { apertura: string; palabra: string; plantilla: string },
  opts: LegacyConvertOptions
): ScenarioInput {
  const expect = { noBookingBeforeDiscovery: true, ...opts.expect };
  const id = `${String(index + 1).padStart(2, "0")}-${slug(name.replace(/^\s*[A-Za-z]?\d+\s*[·.:)\-]*\s*/u, "")) || "escenario"}`;

  if (Array.isArray(entry)) {
    // Single reply (manual mode): the whole list is the thread and the answer is for its last
    // run of messages from the person. Everything before that run is prior history.
    const turns = entry.map((t) => ({ ...t, texto: t.texto.replace("{{plantilla}}", defaults.plantilla) }));
    let firstTrailing = turns.length;
    while (firstTrailing > 0 && turns[firstTrailing - 1].de === "persona") firstTrailing -= 1;
    const prior = turns.slice(0, firstTrailing);
    const lead = turns.slice(firstTrailing);
    if (lead.length === 0) throw new Error(`${name}: el último mensaje tiene que ser de la persona`);
    return {
      id,
      description: name,
      client: opts.client,
      origin: null,
      participantUsername: "prueba",
      antes: prior.map((t) => ({
        from: t.de === "cuenta" ? ("owner" as const) : ("lead" as const),
        text: t.texto,
        minutesAgo: priorMinutes(t),
        via: t.de === "cuenta" ? ("manual" as const) : undefined,
      })),
      turns: lead.map((t) => t.texto),
      expect,
    };
  }

  const username = entry.usuario ?? "prueba";
  const keyword = entry.palabra ?? defaults.palabra;
  const opening = (entry.apertura ?? defaults.apertura).replace(/\{username\}/g, username);
  return {
    id,
    description: name,
    client: opts.client,
    origin: opening ? originFor(keyword || undefined) ?? "Campaña" : null,
    participantUsername: username,
    opening: opening || null,
    antes: entry.antes?.map((t) => ({
      from: t.de === "cuenta" ? ("owner" as const) : ("lead" as const),
      text: t.texto,
      minutesAgo: priorMinutes(t),
      via: t.de === "cuenta" ? ("manual" as const) : undefined,
    })),
    turns: entry.persona,
    expect,
  };
}

/** True when the parsed JSON looks like the legacy `escenarios.json` (an object of named entries). */
export function isLegacyScenarioFile(json: unknown): boolean {
  if (!isRecord(json) || "scenarios" in json) return false;
  return Object.entries(json).some(
    ([key, value]) => !key.startsWith("_") && (isLegacyConversation(value) || (Array.isArray(value) && value.every(isLegacyTurn)))
  );
}

/** Converts a legacy `escenarios.json` (see scripts/setter-simulate.ts) into v2 scenarios. */
export function convertLegacyScenarios(legacy: Record<string, unknown>, opts: LegacyConvertOptions): Scenario[] {
  const defaults = {
    apertura: typeof legacy._apertura === "string" ? legacy._apertura : "",
    palabra: typeof legacy._palabra === "string" ? legacy._palabra : "",
    plantilla: typeof legacy._plantilla === "string" ? legacy._plantilla : "",
  };
  const out: Scenario[] = [];
  let index = 0;
  for (const [name, entry] of Object.entries(legacy)) {
    if (name.startsWith("_") || typeof entry === "string") continue;
    if (Array.isArray(entry) && entry.every(isLegacyTurn)) {
      out.push(ScenarioSchema.parse(legacyScenario(name, index, entry, defaults, opts)));
    } else if (isLegacyConversation(entry)) {
      out.push(ScenarioSchema.parse(legacyScenario(name, index, entry, defaults, opts)));
    } else {
      throw new Error(`Escenario «${name}»: formato no reconocido`);
    }
    index += 1;
  }
  return out;
}

export interface ParseScenarioOptions {
  /** Client key used when the file is in the legacy format. */
  client?: string;
}

/** Parses a scenario file (already `JSON.parse`d): v2 or legacy. Throws with every problem found. */
export function parseScenarioFile(json: unknown, opts: ParseScenarioOptions = {}): Scenario[] {
  if (isLegacyScenarioFile(json)) {
    return convertLegacyScenarios(json as Record<string, unknown>, { client: opts.client ?? "unknown" });
  }
  const list = Array.isArray(json) ? json : isRecord(json) && Array.isArray(json.scenarios) ? json.scenarios : null;
  if (!list) throw new Error("El archivo de escenarios debe ser un array, { scenarios: [...] } o el formato antiguo de escenarios.json");
  const parsed = z.array(ScenarioSchema).safeParse(list);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.map(String).join(".") || "(raíz)"}: ${i.message}`).join("\n");
    throw new Error(`Escenarios no válidos:\n${issues}`);
  }
  const seen = new Set<string>();
  for (const s of parsed.data) {
    if (seen.has(s.id)) throw new Error(`Id de escenario repetido: ${s.id}`);
    seen.add(s.id);
  }
  return parsed.data;
}
