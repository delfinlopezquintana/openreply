/**
 * Setter v2 — interest screener: one short structured call for a thread the
 * account typed in long ago (decide(): reopenOwnerThreadsAfterDays), or one where
 * she answers a story with words. The setter takes it only when her new messages
 * show interest in what the account offers. A friend, a thank-you or a story
 * reaction stays with the owner; the word a story asked for («GUIA») does not.
 */

import { z } from "zod";
import type { LlmUsage } from "../../core/types";
import type { EffectiveHarness } from "../../harness/schema";
import type { LlmPort } from "../../ports/llm";
import type { ThreadMessage } from "../../thread";

export const InterestVerdictSchema = z.object({
  /** Short reason, for logs (no quotes of her words). */
  reason: z.string().describe("Por qué, en una frase corta y sin copiar sus palabras."),
  interested: z.boolean().describe("true si sus mensajes nuevos muestran interés por lo que ofrece la cuenta."),
});
export type InterestVerdict = z.infer<typeof InterestVerdictSchema>;

export interface ScreenInterestInput {
  harness: EffectiveHarness;
  /** Thread, oldest first. */
  thread: ThreadMessage[];
  llm: LlmPort;
}

/** Messages of context the model sees (oldest dropped first). */
const CONTEXT_MESSAGES = 10;
/** Characters kept per message. */
const MAX_CHARS = 600;
/** Output is a boolean and a short reason. */
const MAX_TOKENS = 300;

function offersText(harness: EffectiveHarness): string {
  const lines = harness.offers.map((o) => `- ${o.name}: ${o.summary}`);
  return lines.length ? lines.join("\n") : "- (sin ofertas en el arnés)";
}

export function buildScreenerSystem(harness: EffectiveHarness): string {
  const owner = harness.client.ownerName;
  return [
    `Eres el filtro de entrada del setter de ${owner} en Instagram. El setter responde por DM a personas interesadas en lo que ofrece ${owner} y las lleva hacia su programa.`,
    "",
    `Lo que ofrece ${owner}:`,
    offersText(harness),
    "",
    `Esta conversación ya existía: ${owner} habló a mano con esta persona antes y ahora vuelve a escribir. Decide si el setter debe cogerla.`,
    "",
    "interested = true cuando los mensajes nuevos de la persona (los que van después de la última respuesta de la cuenta) muestran interés por lo que ofrece la cuenta o por el problema que resuelve: pregunta por el programa, la guía, un curso, el precio o cómo empezar; cuenta lo que quiere conseguir (bajar de peso, tener energía, entrenar, quitarse un dolor o una molestia, comer mejor) o pide ayuda con eso.",
    `interested = false cuando es personal o no tiene que ver: una amiga, familia o alguien que conoce a ${owner} en persona, un saludo o una felicitación sin más, un emoji, una reacción a una historia sin pregunta, una colaboración, publicidad, spam o algo de trabajo.`,
    `Una palabra o dos en respuesta a una historia («GUIA», «INFO», «QUIERO», «la quiero») es casi siempre la palabra que ${owner} pidió en esa historia para mandar algo: eso es interés (true).`,
    "Si dudas, false: esa conversación la sigue atendiendo la persona.",
  ].join("\n");
}

function label(m: ThreadMessage, owner: string): string {
  return m.direction === "incoming" ? "Persona" : m.sentVia ? `${owner} (automático)` : owner;
}

export function buildScreenerUserTurn(thread: ThreadMessage[], harness: EffectiveHarness): string {
  const owner = harness.client.ownerName;
  const lastOutgoing = thread.map((m) => m.direction).lastIndexOf("outgoing");
  const recent = thread.slice(-CONTEXT_MESSAGES);
  const firstNew = Math.max(0, lastOutgoing + 1 - (thread.length - recent.length));
  const render = (m: ThreadMessage) => {
    const date = m.createdAt.toISOString().slice(0, 10);
    const text = (m.text ?? "").trim().slice(0, MAX_CHARS) || (m.hasAttachments ? "[foto, audio o vídeo]" : "[sin texto]");
    return `${label(m, owner)}${m.direction === "incoming" && m.storyReply ? ", respondiendo a una historia" : ""} (${date}): ${text}`;
  };
  const before = recent.slice(0, firstNew).map(render);
  const fresh = recent.slice(firstNew).map(render);
  return [
    "Conversación anterior:",
    before.length ? before.join("\n") : "(no se ve)",
    "",
    "Mensajes nuevos de la persona:",
    fresh.join("\n"),
  ].join("\n");
}

/** One call with the writer's model (the cheaper one in every harness). */
export async function screenInterest(input: ScreenInterestInput): Promise<InterestVerdict & { usage: LlmUsage[] }> {
  const m = input.harness.models.writer;
  const result = await input.llm.parse({
    agent: "screener",
    model: m.model,
    effort: "low",
    maxTokens: MAX_TOKENS,
    system: [{ text: buildScreenerSystem(input.harness) }],
    messages: [{ role: "user", content: buildScreenerUserTurn(input.thread, input.harness) }],
    schema: InterestVerdictSchema,
    schemaName: "interest_verdict",
  });
  return { ...result.parsed, usage: [result.usage] };
}
