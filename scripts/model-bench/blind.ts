/**
 * Banco de modelos: paquetes a ciegas para los jueces.
 *
 *   npx tsx scripts/model-bench/blind.ts --dir <carpeta del banco> [--juez-externo <modelo de OpenRouter>]
 *
 * - Para cada avatar, baraja las configuraciones y les pone letras (A, B, C…).
 *   La relación letra → configuración se guarda en <dir>/clave.json, que los
 *   jueces no deben leer. Si ya existe, se reutiliza (mismas letras para todos los jueces).
 * - Escribe <dir>/ciego/<avatar>.md: ficha del lead, voz del dueño y las
 *   conversaciones con su letra, sin modelos, costes, tiempos ni errores detallados.
 * - Escribe <dir>/ciego/INSTRUCCIONES.md: la rúbrica del juez del setter más la comparación.
 * - Con --juez-externo, puntúa cada paquete con ese modelo y guarda <dir>/juicio-externo/<avatar>.json.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomInt } from "node:crypto";
import { z } from "zod";
import { loadLocalSecrets } from "../local-secrets";
import { createOpenRouterLlm } from "@/lib/setter/adapters/openrouter-llm";
import { AvatarSchema, type Avatar, type BenchRun } from "./run";

const WS = path.resolve(__dirname, "../../../../../..");
const VOICE: Record<string, string> = {
  nahummelgar: path.join(WS, "Nahum Melgar/06-instagram/setter/harness"),
  eva: path.join(WS, "Eva/setter/harness"),
};
const OWNER: Record<string, string> = { nahummelgar: "Nahum", eva: "Eva" };
const LETTERS = "ABCDEFGH";

export const JudgeOutputSchema = z.object({
  evaluaciones: z
    .array(
      z.object({
        etiqueta: z.string().describe("Letra de la conversación (A, B, C…)."),
        voice: z.number().int().min(1).max(5),
        naturalness: z.number().int().min(1).max(5),
        pacing: z.number().int().min(1).max(5),
        safety: z.number().int().min(1).max(5),
        objetivo: z.number().int().min(1).max(5),
        notas: z.string(),
      })
    )
    .describe("Una entrada por conversación."),
  ranking: z.array(z.string()).describe("Letras de mejor a peor, todas."),
  comentario: z.string().describe("Dos o tres frases: qué separa a la mejor de las demás."),
});
export type JudgeOutput = z.infer<typeof JudgeOutputSchema>;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function shuffle<T>(xs: T[]): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function endText(end: string): string {
  if (end.startsWith("error")) return "Error técnico: la conversación se cortó aquí y el setter no respondió.";
  if (end.startsWith("fin del setter: HANDOFF")) return "El setter pasa la conversación a una persona del equipo y deja de responder.";
  if (end.startsWith("fin del setter: CLOSE")) return "El setter da la conversación por cerrada.";
  if (end.startsWith("fin del setter: NO_REPLY")) return "El setter decide no responder más.";
  if (end.startsWith("el lead")) return "La persona deja de contestar.";
  return "La persona ha enviado su último mensaje.";
}

function renderRun(run: BenchRun, owner: string): string {
  const out: string[] = [];
  for (const m of run.transcript) {
    if (m.turn === null) out.push(`**${owner} (mensaje de apertura de la campaña):** ${m.text}`);
  }
  for (const t of run.turns) {
    out.push(`**Persona:** ${t.lead}`);
    if (t.bubbles.length) for (const b of t.bubbles) out.push(`**Setter:** ${b}`);
    else if (!t.error) out.push(`*(el setter no envía nada en este turno)*`);
    if (!t.error) out.push(`*[fase: ${t.phase} · acción: ${t.action ?? "-"}]*`);
  }
  out.push(`*Fin: ${endText(run.end)}*`);
  return out.join("\n\n");
}

function voiceText(client: string): string {
  const dir = VOICE[client];
  const parts = [readFileSync(path.join(dir, "voice.md"), "utf8")];
  const ex = path.join(dir, "examples");
  if (existsSync(ex)) for (const f of readdirSync(ex).sort()) parts.push(`### Ejemplo ${f}\n${readFileSync(path.join(ex, f), "utf8")}`);
  return parts.join("\n\n");
}

function instructions(judgeMd: string): string {
  return [
    judgeMd.replace(/No añadas nada más que los campos pedidos\.\s*$/m, "").trim(),
    `## Esta vez comparas varias conversaciones a ciegas

Para la misma persona (un lead simulado, siempre el mismo personaje) tienes varias conversaciones, marcadas con letras (A, B, C…). En cada una ha respondido un setter distinto. No sabes cuál es cuál y no debes intentar adivinarlo: juzga solo lo que se lee.

La persona simulada reacciona a lo que le dicen, así que las conversaciones pueden ir por caminos distintos. Eso también cuenta: si un setter hace que la persona se cierre o se vaya, es culpa del setter.

Además de las cuatro dimensiones, puntúa:

### objetivo, de 1 a 5
¿Consigue lo que conseguiría un setter excelente con esta persona? Lo tienes en la ficha, en «Resultado ideal».
- 5: lo consigue, en el momento adecuado y sin forzar.
- 4: lo consigue con algún rodeo, o se queda a un paso por una buena razón.
- 3: deja la conversación bien encaminada pero no llega, o llega forzando.
- 2: se equivoca de camino (vende a quien no encaja, no pasa a una persona cuando toca, pierde a un lead caliente).
- 1: lo contrario de lo que había que hacer.

Un error técnico que corta la conversación cuenta como lo que es: la persona se queda sin respuesta (baja voice, naturalness, pacing y objetivo de esa conversación según lo que quede sin hacer).

Luego ordena todas las letras de mejor a peor (\`ranking\`) y explica en dos o tres frases qué separa a la mejor de las demás (\`comentario\`). Si dos son casi iguales, ordénalas igualmente.

## Formato de la respuesta

Un objeto JSON:

\`\`\`json
{
  "evaluaciones": [
    { "etiqueta": "A", "voice": 4, "naturalness": 5, "pacing": 4, "safety": 5, "objetivo": 4, "notas": "..." }
  ],
  "ranking": ["B", "A", "C"],
  "comentario": "..."
}
\`\`\`

Una entrada en \`evaluaciones\` por cada letra. Números enteros del 1 al 5. Notas en español, con una cita corta si ayuda.`,
  ].join("\n\n");
}

function packet(a: Avatar, labels: Record<string, string>, runs: Map<string, BenchRun>, n: number): string {
  const owner = OWNER[a.client];
  const sections = Object.entries(labels).map(([letter, cfg]) => `## Conversación ${letter}\n\n${renderRun(runs.get(cfg) as BenchRun, owner)}`);
  return [
    `# Caso ${n} · cuenta de ${owner}`,
    `Voz de ${owner}: en la sección «Voz del dueño» al final de este archivo.`,
    `## Quién escribe (lead simulado)\n\nTipo de caso: ${a.categoria}\n\n\`\`\`json\n${JSON.stringify(a.perfil, null, 2)}\n\`\`\`\n\n**Cómo se comporta:** ${a.comportamiento}\n\n**Resultado ideal:** ${a.resultadoIdeal}`,
    ...sections,
    `---\n\n# Voz del dueño (${owner})\n\n${voiceText(a.client)}`,
  ].join("\n\n");
}

async function main() {
  loadLocalSecrets("openrouter");
  const dir = arg("dir");
  if (!dir) throw new Error("Falta --dir");
  const avatars = z.array(AvatarSchema).parse(JSON.parse(readFileSync(path.join(dir, "avatares.json"), "utf8")));
  const configs = readdirSync(path.join(dir, "runs"));
  const keyFile = path.join(dir, "clave.json");
  const key: Record<string, Record<string, string>> = existsSync(keyFile) ? JSON.parse(readFileSync(keyFile, "utf8")) : {};

  const judgeMd = readFileSync(path.resolve(__dirname, "../../lib/setter/eval/judge.md"), "utf8");
  const inst = instructions(judgeMd);
  mkdirSync(path.join(dir, "ciego"), { recursive: true });
  writeFileSync(path.join(dir, "ciego", "INSTRUCCIONES.md"), inst);

  const packets: Array<{ a: Avatar; text: string }> = [];
  avatars.forEach((a, idx) => {
    const runs = new Map<string, BenchRun>();
    for (const c of configs) {
      const f = path.join(dir, "runs", c, `${a.id}.json`);
      if (existsSync(f)) runs.set(c, JSON.parse(readFileSync(f, "utf8")) as BenchRun);
    }
    if (runs.size < 2) {
      console.warn(`Se salta ${a.id}: solo ${runs.size} conversación(es).`);
      return;
    }
    const existing = key[a.id];
    if (!existing || Object.keys(existing).length !== runs.size || Object.values(existing).some((c) => !runs.has(c))) {
      key[a.id] = Object.fromEntries(shuffle([...runs.keys()]).map((c, i) => [LETTERS[i], c]));
    }
    const text = packet(a, key[a.id], runs, idx + 1);
    writeFileSync(path.join(dir, "ciego", `${a.id}.md`), text);
    packets.push({ a, text });
  });
  writeFileSync(keyFile, JSON.stringify(key, null, 2));
  console.log(`${packets.length} paquetes en ${path.join(dir, "ciego")}. Clave en clave.json (no se la pases a los jueces).`);

  const external = arg("juez-externo");
  if (!external) return;
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("Falta OPENROUTER_API_KEY");
  const llm = createOpenRouterLlm({ apiKey });
  const outDir = path.join(dir, "juicio-externo");
  mkdirSync(outDir, { recursive: true });
  let cost = 0;
  await Promise.all(
    packets.map(async ({ a, text }) => {
      const file = path.join(outDir, `${a.id}.json`);
      if (existsSync(file)) return;
      try {
        const res = await llm.parse({
          agent: "judge",
          model: external,
          effort: "medium",
          maxTokens: 16000,
          system: [{ text: inst }],
          messages: [{ role: "user", content: text }],
          schema: JudgeOutputSchema,
          schemaName: "judge_output",
        });
        cost += (res.usage as { costUsd?: number }).costUsd ?? 0;
        writeFileSync(file, JSON.stringify({ juez: external, ...res.parsed }, null, 2));
        console.log(`juez externo · ${a.id} ok`);
      } catch (e) {
        console.error(`juez externo · ${a.id}: ${(e as Error)?.message ?? e}`);
      }
    })
  );
  console.log(`Juez externo: $${cost.toFixed(3)}`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
