/**
 * Pre-call brief: an hour before each booked call, one e-mail to the account owner
 * with what is known of the person, so they walk into the call with context.
 *
 *  - Calls from the setter: who she is, campaign, programme and score, a short
 *    summary, the key points with her own words quoted, and every health detail she
 *    gave in the DMs (the owner asked for them: it is their own client's call).
 *  - Other calls (Calendly or booked by hand): a shorter e-mail with the name, the
 *    e-mails and what the CRM has.
 *  - Both carry the link to the person's record in the CRM, when one is found.
 *
 * On for an account when SetterAccountSettings.preCallEmail is set and the mail
 * provider is configured (mail.ts). The worker runs it every 5 minutes; a call found
 * less than an hour ahead (booked late) gets its e-mail on the next run. Each call is
 * claimed once (preCallSentAt) so it never goes twice; a failed send frees it again.
 *
 * Quotes are checked against her real messages: a quote the model did not copy
 * word for word is dropped, never shown as hers.
 */

import { z } from "zod";
import type { EffectiveHarness } from "../harness/schema";
import type { LlmPort } from "../ports/llm";
import type { ThreadMessage } from "../thread";
import { escapeHtml } from "../mail";

export const PRECALL_LEAD_MS = 60 * 60_000;

// ─── The model's part ────────────────────────────────────────────────────────

const Cited = (what: string) =>
  z.object({
    [what]: z.string(),
    cita: z
      .string()
      .describe("Copia exacta, palabra por palabra, de un mensaje de la Persona que lo respalda (el fragmento clave si es largo). Cadena vacía si no hay."),
  });

export const PreCallBriefSchema = z.object({
  resumen: z.string().describe("3 o 4 frases para el dueño: quién es, qué busca, qué le pasa, en qué punto quedó la conversación y qué programa encaja."),
  puntosClave: z
    .array(Cited("punto"))
    .describe("De 3 a 6 cosas que el dueño debe tener en cuenta en la llamada, cada una con su cita literal."),
  salud: z
    .array(Cited("dato"))
    .describe("TODOS los datos de salud que la persona contó, cada uno con su cita literal. Lista vacía si no contó ninguno."),
});
export type PreCallBrief = { resumen: string; puntosClave: { punto: string; cita: string }[]; salud: { dato: string; cita: string }[] };

const CONTEXT_MESSAGES = 80;
const MAX_CHARS = 800;
const MAX_TOKENS = 2_000;

export function buildBriefSystem(harness: EffectiveHarness): string {
  const owner = harness.client.ownerName;
  const offers = harness.offers.map((o) => `- ${o.name}: ${o.summary}`).join("\n") || "- (sin ofertas en el arnés)";
  return [
    `Preparas a ${owner} para una llamada de valoración que empieza en una hora. La persona llegó por Instagram y habló por DM con la cuenta de ${owner} (parte de los mensajes los escribió el setter automático).`,
    "",
    `Lo que ofrece ${owner}:`,
    offers,
    "",
    `Escribe en español, directo y sin adornos, para que ${owner} lo lea en un minuto antes de entrar.`,
    "",
    "resumen: 3 o 4 frases. Quién es, qué quiere conseguir, qué le pasa, qué ha probado, en qué punto quedó la conversación y qué programa encaja.",
    "puntosClave: de 3 a 6 cosas que conviene tener presentes en la llamada: su objetivo y por qué ahora, lo que la frena (precio, tiempo, dudas, malas experiencias), lo que ya ha intentado, su disponibilidad o urgencia, preguntas que dejó pendientes. Cada punto con la cita que lo respalda.",
    "salud: TODOS los datos de salud que la persona haya contado, sin dejarte ninguno: síntomas, molestias, diagnósticos, enfermedades, medicación o suplementos, analíticas, hormonas, peso o cambios de peso, digestión, sueño, energía, ciclo, embarazo o lactancia, alergias o intolerancias, relación con la comida. Uno por dato, cada uno con su cita. Si no contó nada, lista vacía.",
    "",
    "Reglas:",
    "- Las citas son copia exacta de lo que escribió la Persona (nunca de la cuenta), sin corregir faltas ni cambiar palabras. Si el mensaje es largo, copia solo el fragmento clave. Cada cita tiene que entenderse sola: una palabra suelta como «Sigo» o «Con ellos» no sirve. Si no hay cita así, deja la cita vacía.",
    "- No inventes ni deduzcas: solo lo que la persona dijo o lo que consta en los datos del setter.",
    "- No des consejos médicos ni diagnósticos.",
  ].join("\n");
}

function label(m: ThreadMessage, owner: string): string {
  return m.direction === "incoming" ? "Persona" : m.sentVia ? `${owner} (automático)` : owner;
}

export interface SetterFacts {
  /** When the call is, already in the owner's zone ("martes, 15 de diciembre, a las 11:15"). */
  callAt?: string | null;
  phase?: string | null;
  score?: number | null;
  program?: string | null;
  campaign?: string | null;
  pains?: unknown;
  desires?: unknown;
  objections?: unknown;
  rollingSummary?: string | null;
}

export function buildBriefUserTurn(thread: ThreadMessage[], harness: EffectiveHarness, facts: SetterFacts): string {
  const owner = harness.client.ownerName;
  const json = (v: unknown) => (v == null || (Array.isArray(v) && !v.length) ? "—" : JSON.stringify(v));
  const lines = thread.slice(-CONTEXT_MESSAGES).map((m) => {
    const date = m.createdAt.toISOString().slice(0, 10);
    const text = (m.text ?? "").trim().slice(0, MAX_CHARS) || (m.hasAttachments ? "[foto, audio o vídeo]" : "[sin texto]");
    return `${label(m, owner)} (${date}): ${text}`;
  });
  return [
    `La persona YA ha reservado la llamada: ${facts.callAt ?? "empieza en una hora"} (hora de ${owner}). No digas que falta reservar.`,
    "",
    "Datos del setter:",
    `- Campaña de origen: ${facts.campaign ?? "—"}`,
    `- Fase: ${facts.phase ?? "—"} · Puntuación: ${facts.score ?? "—"} · Programa: ${facts.program ?? "—"}`,
    `- Dolores: ${json(facts.pains)}`,
    `- Deseos: ${json(facts.desires)}`,
    `- Objeciones: ${json(facts.objections)}`,
    `- Resumen del setter: ${facts.rollingSummary?.trim() || "—"}`,
    "",
    "Conversación (de la más antigua a la más reciente):",
    lines.join("\n") || "(sin mensajes)",
  ].join("\n");
}

/** One call with the harness writer's model (DeepSeek on Nahum's account). */
export async function writeBrief(input: { harness: EffectiveHarness; thread: ThreadMessage[]; facts: SetterFacts; llm: LlmPort }): Promise<PreCallBrief> {
  const result = await input.llm.parse({
    agent: "precall",
    model: input.harness.models.writer.model,
    effort: "low",
    maxTokens: MAX_TOKENS,
    system: [{ text: buildBriefSystem(input.harness) }],
    messages: [{ role: "user", content: buildBriefUserTurn(input.thread, input.harness, input.facts) }],
    schema: PreCallBriefSchema,
    schemaName: "precall_brief",
  });
  return result.parsed as PreCallBrief;
}

// ─── Quotes: only her real words ─────────────────────────────────────────────

/** Lowercase, no accents, quotes or ellipses, single spaces: how a quote is compared. */
export function normalizeQuote(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[«»"“”'‘’]|\.\.\.|…/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Keeps a quote only when it is a fragment of one of her messages; otherwise it is emptied. */
export function verifyQuotes(brief: PreCallBrief, thread: ThreadMessage[]): PreCallBrief {
  const hers = thread.filter((m) => m.direction === "incoming").map((m) => normalizeQuote(m.text ?? ""));
  const check = (cita: string) => {
    const q = normalizeQuote(cita);
    // At least two words: a lone "Sigo" says nothing without its context.
    return q.split(" ").length >= 2 && hers.some((t) => t.includes(q)) ? cita.trim().replace(/^[«"“]+|[»"”]+$/g, "") : "";
  };
  return {
    resumen: brief.resumen.trim(),
    puntosClave: brief.puntosClave.filter((p) => p.punto.trim()).map((p) => ({ punto: p.punto.trim(), cita: check(p.cita) })),
    salud: brief.salud.filter((s) => s.dato.trim()).map((s) => ({ dato: s.dato.trim(), cita: check(s.cita) })),
  };
}

// ─── The e-mail ──────────────────────────────────────────────────────────────

export interface PreCallEmailInput {
  ownerName: string;
  timeZone: string;
  startAt: Date;
  title: string | null;
  name: string | null;
  emails: string[];
  username: string | null;
  fromSetter: boolean;
  campaign: string | null;
  program: string | null;
  score: number | null;
  crm: { url: string; stage?: string | null; program?: string | null } | null;
  brief: PreCallBrief | null;
  /** True when there was a conversation but the summary could not be written. */
  briefFailed?: boolean;
}

function hourOf(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("es-ES", { timeZone, hour: "2-digit", minute: "2-digit" }).format(date);
}

/** "GMT+8", to say which hour it is. */
function zoneOf(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("es-ES", { timeZone, timeZoneName: "short" }).formatToParts(date).find((p) => p.type === "timeZoneName")?.value ?? timeZone;
}

function dayOf(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("es-ES", { timeZone, weekday: "long", day: "numeric", month: "long" }).format(date);
}

export function renderPreCallEmail(input: PreCallEmailInput): { subject: string; text: string; html: string } {
  const who = input.name?.trim() || (input.username ? `@${input.username}` : input.emails[0] ?? "sin nombre");
  const hour = hourOf(input.startAt, input.timeZone);
  const subject = `En 1 hora: llamada con ${who} (${hour})`;
  const ig = input.username ? `https://instagram.com/${encodeURIComponent(input.username)}` : null;
  const program = input.program ?? input.crm?.program ?? null;

  const facts: [string, string][] = [
    ["Cuándo", `${dayOf(input.startAt, input.timeZone)}, a las ${hour} (${zoneOf(input.startAt, input.timeZone)})`],
    ["Nombre", input.name?.trim() || "—"],
    ["Instagram", input.username ? `@${input.username}` : "—"],
    ["Email", input.emails.join(", ") || "—"],
    ["Origen", input.fromSetter ? `Setter de Instagram${input.campaign ? ` · campaña ${input.campaign}` : ""}` : "No viene del setter (agenda directa o a mano)"],
  ];
  if (program) facts.push(["Programa que encaja", program]);
  if (input.score != null) facts.push(["Puntuación del setter", `${Math.round(input.score * 10) / 10} / 10`]);
  if (input.crm?.stage) facts.push(["Etapa en el CRM", input.crm.stage]);
  if (input.title) facts.push(["Evento", input.title]);

  const note = !input.fromSetter
    ? "No hay conversación del setter con esta persona: solo los datos de la agenda y del CRM."
    : input.briefFailed
      ? "No se pudo preparar el resumen de la conversación: mírala en el DM."
      : null;

  // Plain text
  const t: string[] = [`${input.ownerName}, en una hora tienes llamada con ${who}.`, ""];
  for (const [k, v] of facts) t.push(`${k}: ${v}`);
  if (note) t.push("", note);
  if (input.brief) {
    t.push("", "RESUMEN", input.brief.resumen);
    if (input.brief.puntosClave.length) {
      t.push("", "PUNTOS CLAVE");
      for (const p of input.brief.puntosClave) t.push(`- ${p.punto}${p.cita ? `\n  «${p.cita}»` : ""}`);
    }
    t.push("", "SALUD (lo que contó)");
    if (input.brief.salud.length) for (const s of input.brief.salud) t.push(`- ${s.dato}${s.cita ? `\n  «${s.cita}»` : ""}`);
    else t.push("- No contó nada de salud en los DMs.");
  }
  t.push("");
  if (input.crm) t.push(`Ficha en el CRM: ${input.crm.url}`);
  else t.push("Ficha en el CRM: no se ha encontrado.");
  if (ig) t.push(`Perfil de Instagram: ${ig}`);
  t.push("", "Aviso automático de OpenReply. Lleva datos de salud: no lo reenvíes.");

  // HTML
  const e = escapeHtml;
  const quote = (c: string) =>
    c ? `<div style="margin:4px 0 0;padding:4px 10px;border-left:3px solid #c9b8a6;color:#5a4b3c;font-style:italic">«${e(c)}»</div>` : "";
  const list = (items: { label: string; cita: string }[]) =>
    `<ul style="margin:6px 0 0;padding-left:20px">${items.map((i) => `<li style="margin:0 0 10px">${e(i.label)}${quote(i.cita)}</li>`).join("")}</ul>`;
  const h = (s: string) => `<h2 style="font-size:15px;margin:22px 0 6px;color:#2f2a24">${e(s)}</h2>`;
  const button = (href: string, text: string) =>
    `<a href="${e(href)}" style="display:inline-block;margin:0 8px 8px 0;padding:10px 16px;background:#2f2a24;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600">${e(text)}</a>`;

  const parts: string[] = [
    `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#2f2a24;max-width:600px">`,
    `<p style="margin:0 0 14px">${e(input.ownerName)}, en una hora tienes llamada con <strong>${e(who)}</strong>.</p>`,
    `<table role="presentation" style="border-collapse:collapse;font-size:14px">${facts
      .map(([k, v]) => `<tr><td style="padding:3px 14px 3px 0;color:#6b5d50;vertical-align:top">${e(k)}</td><td style="padding:3px 0">${e(v)}</td></tr>`)
      .join("")}</table>`,
  ];
  if (note) parts.push(`<p style="margin:14px 0 0;color:#6b5d50">${e(note)}</p>`);
  if (input.brief) {
    parts.push(h("Resumen"), `<p style="margin:0">${e(input.brief.resumen)}</p>`);
    if (input.brief.puntosClave.length) parts.push(h("Puntos clave"), list(input.brief.puntosClave.map((p) => ({ label: p.punto, cita: p.cita }))));
    parts.push(h("Salud (lo que contó)"));
    parts.push(
      input.brief.salud.length
        ? list(input.brief.salud.map((s) => ({ label: s.dato, cita: s.cita })))
        : `<p style="margin:0">No contó nada de salud en los DMs.</p>`
    );
  }
  parts.push(`<div style="margin:24px 0 0">`);
  if (input.crm) parts.push(button(input.crm.url, "Ver ficha en el CRM"));
  if (ig) parts.push(button(ig, "Perfil de Instagram"));
  parts.push(`</div>`);
  if (!input.crm) parts.push(`<p style="margin:4px 0 0;color:#6b5d50;font-size:13px">No se ha encontrado su ficha en el CRM.</p>`);
  parts.push(`<p style="margin:24px 0 0;color:#8a7d70;font-size:12px">Aviso automático de OpenReply. Lleva datos de salud: no lo reenvíes.</p></div>`);

  return { subject, text: t.join("\n"), html: parts.join("") };
}

// ─── CRM record (Airtable) ───────────────────────────────────────────────────

export interface CrmLookup {
  baseId: string;
  table: string;
  token: string;
  participantField: string;
  emailField: string;
  stageField?: string;
  programField?: string;
}

export function airtableRecordUrl(baseId: string, table: string, recordId: string): string {
  return `https://airtable.com/${baseId}/${table}/${recordId}`;
}

const formulaString = (v: string) => `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

/** The person's record: by Instagram id first, then by each e-mail. Null when not found or on any error. */
export async function findCrmRecord(
  lookup: CrmLookup,
  who: { participantId?: string | null; emails: string[] },
  doFetch: typeof fetch = fetch
): Promise<{ url: string; stage: string | null; program: string | null } | null> {
  const formulas: string[] = [];
  if (who.participantId) formulas.push(`{${lookup.participantField}}=${formulaString(who.participantId)}`);
  for (const em of who.emails) formulas.push(`LOWER({${lookup.emailField}})=${formulaString(em.trim().toLowerCase())}`);
  for (const formula of formulas) {
    try {
      const url = `https://api.airtable.com/v0/${encodeURIComponent(lookup.baseId)}/${encodeURIComponent(lookup.table)}?maxRecords=1&filterByFormula=${encodeURIComponent(formula)}`;
      const res = await doFetch(url, { headers: { Authorization: `Bearer ${lookup.token}` }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) continue;
      const rec = ((await res.json()) as { records?: { id: string; fields: Record<string, unknown> }[] }).records?.[0];
      if (!rec) continue;
      const str = (f?: string) => {
        const v = f ? rec.fields[f] : undefined;
        return typeof v === "string" ? v : Array.isArray(v) ? v.filter((x) => typeof x === "string").join(", ") || null : null;
      };
      return { url: airtableRecordUrl(lookup.baseId, lookup.table, rec.id), stage: str(lookup.stageField), program: str(lookup.programField) };
    } catch {
      // try the next key
    }
  }
  return null;
}
