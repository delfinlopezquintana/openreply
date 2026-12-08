/**
 * Try the setter's voice without Instagram: runs invented conversations
 * through Claude and prints what it would answer. Sends nothing to anyone.
 *
 *   npx tsx scripts/setter-simulate.ts --env <config.env> --escenarios <escenarios.json> [--cuenta <usuario>] [--salida <archivo.md>] [--lecciones <lecciones.json>]
 *
 * - config.env: the account's setter settings. With --cuenta, the per-account
 *   variables (SETTER_PROMPT_PATH__<USUARIO>, …) are used, as in production. A
 *   relative prompt or knowledge path (SETTER_KNOWLEDGE_PATH__<USUARIO>) is looked
 *   up next to the env file, then in the repo root.
 * - lecciones.json (optional): learned rules and examples, as the reviewer saves them:
 *   [{ "kind": "RULE", "text": "..." }, { "kind": "EXAMPLE", "text": "situación", "reply": "respuesta" }].
 * - Free slots of the Calendly links: real ones with SETTER_CALENDLY_TOKEN__<USUARIO> (in the env
 *   file or ~/.secrets/calendly.env), or invented ones with --huecos-de-prueba.
 * - escenarios.json, two kinds of entries:
 *   - Single reply (manual mode): "name": [{ "de": "cuenta" | "persona", "texto": "...", "hace_min": 30 }].
 *     An optional "_plantilla" string replaces "{{plantilla}}" in any turn.
 *   - Whole conversation (campaign hand-over): "name": { "persona": ["...", "..."], "usuario"?, "apertura"?, "palabra"? }.
 *     Optional "antes": [{ "de": "cuenta" | "persona", "texto": "...", "hace_dias": 10 }], an older
 *     exchange in the same thread ("cuenta" = typed by hand from the account).
 *     The campaign's opening DM ("_apertura", or the entry's own) starts the thread;
 *     then each message of the person gets the setter's real answer, until it
 *     hands off, closes or the messages run out. "{username}" in the opening
 *     becomes the person's username.
 * - The Anthropic key comes from ANTHROPIC_API_KEY or ~/.secrets/anthropic.env.
 *
 * Each reply costs a few cents.
 *
 * Setter v2 (harness-driven engine): the same script runs scenarios through the v2 engine.
 *
 *   npx tsx scripts/setter-simulate.ts --engine v2 --harness <carpeta del arnés del cliente> [--escenarios <escenarios.json>] [--salida <informe.md>] [--assert] [--judge]
 *
 * - --harness: the client's harness folder (harness.yaml + markdown). Without --escenarios, its scenarios.json.
 * - --escenarios: v2 scenarios (array of {id, turns, expect…}) or the legacy format above.
 * - --solo <texto>: only the scenarios whose id contains the text.
 * - --assert: check each scenario's `expect` block (plus the always-on rules) and exit 1 if any scenario fails.
 * - --judge: also score each conversation with the LLM judge (voice, naturalness, pacing, safety).
 * - Needs lib/setter/engine/wire.ts (createSimulationRunTurn); without it the script prints a message and exits 2.
 * - Without --engine v2, nothing above applies and the legacy simulator runs exactly as before.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadEnvFile, loadLocalSecrets } from "./local-secrets";
import { generateReply, type SetterHandover, type SetterReply } from "@/lib/setter/brain";
import { accountEnvSuffix, getSetterConfig } from "@/lib/setter/config";
import type { ThreadMessage } from "@/lib/setter/thread";
import type { SetterLessonText } from "@/lib/setter/lessons";
import type { SlotLookup } from "@/lib/setter/brain";
import { formatSlots, slotLookupFor, validTimeZone } from "@/lib/setter/calendly";

/** Agenda lookups made during the last reply, to show them in the output. */
const slotCalls: string[] = [];

/** Invented free slots for the next weekdays, Madrid time (winter, UTC+1). */
function inventedSlots(now = new Date()): string[] {
  const out: string[] = [];
  const times = [[10, 0], [10, 30], [11, 30], [12, 0], [17, 30], [18, 0], [18, 30], [19, 30]];
  for (let d = 1; out.length < 60 && d < 20; d++) {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + d));
    if (day.getUTCDay() === 0 || day.getUTCDay() === 6) continue;
    times.forEach(([h, m], i) => {
      if ((d + i) % 3 === 0) return; // some slots taken
      out.push(new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h - 1, m)).toISOString());
    });
  }
  return out;
}

function tracked(slots: SlotLookup | undefined): SlotLookup | undefined {
  if (!slots) return undefined;
  return {
    links: slots.links,
    lookup: async (placeholder, timeZone) => {
      slotCalls.push(`${placeholder} (${timeZone})`);
      return slots.lookup(placeholder, timeZone);
    },
  };
}

type Turn = { de: "cuenta" | "persona"; texto: string; hace_min?: number };
/** A message from before the campaign: hand-typed by the account ("cuenta") or written by the person. */
type Earlier = { de: "cuenta" | "persona"; texto: string; hace_dias?: number };
type Conversation = { persona: string[]; usuario?: string; apertura?: string; palabra?: string; antes?: Earlier[] };

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index > -1 ? process.argv[index + 1] : undefined;
}

function resolvePromptPath(name: string, envDir: string) {
  const value = process.env[name];
  if (!value || path.isAbsolute(value)) return;
  const nextToEnv = path.resolve(envDir, value);
  process.env[name] = existsSync(nextToEnv) ? nextToEnv : path.resolve(process.cwd(), value);
}

function toThread(turns: Turn[], template: string): ThreadMessage[] {
  const now = Date.now();
  return turns.map((t, i) => ({
    id: `sim${i}`,
    direction: t.de === "cuenta" ? "outgoing" : "incoming",
    text: t.texto.replace("{{plantilla}}", template),
    createdAt: new Date(now - (t.hace_min ?? turns.length - i) * 60_000),
    sentVia: null,
    hasAttachments: false,
  }));
}

const out: string[] = [];
function print(line = "") {
  console.log(line);
  out.push(line);
}

/** Keep multi-line bubbles inside the Markdown quote. */
function quoted(text: string) {
  return text.replace(/\n/g, "\n> ");
}

function printReply(reply: SetterReply) {
  if (slotCalls.length) print(`> _Consulta la agenda: ${slotCalls.splice(0).join(", ")}_`);
  for (const bubble of reply.mensajes) print(`> **Setter:** ${quoted(bubble)}`);
  print(`>`);
  const program = reply.programa && reply.programa !== "sin_decidir" ? ` · programa: ${reply.programa}` : "";
  print(`> _${reply.accion} · ${reply.fase}${program} · ${reply.motivo}_`);
  if (reply.hueco) {
    const h = reply.hueco;
    print(`> _Para agendar: ${h.disponibilidad || "sin disponibilidad"} · ${h.zona_horaria || "sin zona horaria"} · ${h.correo || "sin correo"}_`);
  }
  if (reply.avisar) print(`> _Aviso para la cuenta: ${reply.avisar}_`);
  if (reply.llamada_reservada) print(`> _Llamada reservada_`);
}

async function runConversation(
  name: string,
  conv: Conversation,
  defaults: { apertura: string; palabra: string },
  config: ReturnType<typeof getSetterConfig>,
  lessons: SetterLessonText[],
  slots: SlotLookup | undefined
) {
  const username = conv.usuario ?? "prueba";
  const opening = (conv.apertura ?? defaults.apertura).replace(/\{username\}/g, username);
  if (!opening) throw new Error(`${name}: falta "_apertura" o "apertura"`);
  const keyword = conv.palabra ?? defaults.palabra;
  let clock = Date.now() - (conv.persona.length * 4 + 5) * 60_000;
  const at = (minutes: number) => new Date((clock += minutes * 60_000));
  let seq = 0;
  // "antes": an older exchange in the same thread (hand-typed by the account, or by the person).
  const earlier: ThreadMessage[] = (conv.antes ?? []).map((m) => ({
    id: `sim${seq++}`,
    direction: m.de === "cuenta" ? "outgoing" : "incoming",
    text: m.texto,
    createdAt: new Date(clock - (m.hace_dias ?? 10) * 86_400_000),
    sentVia: null,
    hasAttachments: false,
  }));
  const thread: ThreadMessage[] = [
    ...earlier,
    { id: `sim${seq++}`, direction: "outgoing", text: opening, createdAt: at(0), sentVia: "campaign", hasAttachments: false },
  ];
  const handover: SetterHandover = { keywords: keyword ? [keyword] : [], state: { sentMessageIds: [], sentTexts: [opening] } };

  print(`\n## ${name}\n`);
  for (const [i, m] of (conv.antes ?? []).entries()) {
    print(`> _Antes (hace ${m.hace_dias ?? 10} días)_ **${m.de === "cuenta" ? `${config.ownerName} (a mano)` : `@${username}`}:** ${quoted(earlier[i].text)}`);
    print(`>`);
  }
  print(`> **Campaña** (comentó ${keyword || "la palabra"}): ${opening}`);
  print(`>`);
  for (const text of conv.persona) {
    thread.push({ id: `sim${seq++}`, direction: "incoming", text, createdAt: at(2), sentVia: null, hasAttachments: false });
    print(`> **@${username}:** ${quoted(text)}`);
    print(`>`);
    const reply = await generateReply({ config, thread, now: at(1), participantName: username, handover, lessons, slots });
    printReply(reply);
    print(">");
    for (const bubble of reply.mensajes) {
      thread.push({ id: `sim${seq++}`, direction: "outgoing", text: bubble, createdAt: at(0), sentVia: "setter", hasAttachments: false });
      handover.state.sentTexts.push(bubble);
    }
    if (reply.accion !== "seguir" && reply.accion !== "pedir_hueco") break;
  }
}

async function main() {
  if (arg("engine") === "v2") return mainV2();
  const envFile = arg("env");
  const scenariosFile = arg("escenarios");
  const account = arg("cuenta");
  const outFile = arg("salida");
  if (!envFile || !scenariosFile) {
    throw new Error("Uso: --env <config.env> --escenarios <escenarios.json> [--cuenta <usuario>] [--salida <archivo.md>] [--lecciones <lecciones.json>]");
  }
  if (!loadEnvFile(envFile)) throw new Error(`No encuentro ${envFile}`);
  loadLocalSecrets("anthropic", "calendly");
  const envDir = path.dirname(path.resolve(envFile));
  resolvePromptPath("SETTER_PROMPT_PATH", envDir);
  resolvePromptPath("SETTER_KNOWLEDGE_PATH", envDir);
  if (account) {
    resolvePromptPath(`SETTER_PROMPT_PATH__${accountEnvSuffix(account)}`, envDir);
    resolvePromptPath(`SETTER_KNOWLEDGE_PATH__${accountEnvSuffix(account)}`, envDir);
  }
  const lessonsFile = arg("lecciones");
  const lessons: SetterLessonText[] = lessonsFile ? JSON.parse(readFileSync(lessonsFile, "utf8")) : [];

  const config = getSetterConfig(account);
  if (account && config.account === null) throw new Error(`No hay variables SETTER_*__${accountEnvSuffix(account)} en ${envFile}`);
  const all = JSON.parse(readFileSync(scenariosFile, "utf8")) as Record<string, Turn[] | Conversation | string>;
  const template = typeof all._plantilla === "string" ? all._plantilla : "";
  const defaults = {
    apertura: typeof all._apertura === "string" ? all._apertura : "",
    palabra: typeof all._palabra === "string" ? all._palabra : "",
  };
  const invented = process.argv.includes("--huecos-de-prueba");
  const slots = tracked(
    invented
      ? slotLookupFor({ ...config, calendlyToken: "prueba" }, async (_link, timeZone) => {
          const zone = validTimeZone(timeZone);
          return `Huecos libres de la llamada (30 min), en hora de ${zone}:\n${formatSlots(inventedSlots(), zone)}`;
        })
      : slotLookupFor(config)
  );
  const agenda = slots ? (invented ? " Huecos de la agenda inventados para la prueba." : " Huecos reales de Calendly.") : "";
  print(`# Simulación del setter${account ? ` · @${account}` : ""}\n`);
  print(`_${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC · ${config.model} · esfuerzo ${config.effort}. No se ha enviado nada a nadie.${agenda}_`);

  for (const [name, entry] of Object.entries(all)) {
    if (name.startsWith("_") || typeof entry === "string") continue;
    if (Array.isArray(entry)) {
      const reply = await generateReply({ config, thread: toThread(entry, template), participantName: "prueba", lessons, slots });
      print(`\n## ${name}\n`);
      printReply(reply);
    } else {
      await runConversation(name, entry, defaults, config, lessons, slots);
    }
  }
  if (outFile) {
    writeFileSync(outFile, `${out.join("\n")}\n`, "utf8");
    console.log(`\nGuardado en ${outFile}`);
  }
}

// ─── Setter v2 ───────────────────────────────────────────────────────────────

/** What lib/setter/engine/wire.ts must export (written by the integrator). */
interface SimulationWire {
  createSimulationRunTurn: (harnessDir: string) => unknown;
}

const WIRE_MISSING_EXIT = 2;

/** Dynamic import with a variable path: the target may not exist yet, so the type checker must not resolve it. */
async function importOptional(relative: string): Promise<Record<string, unknown> | null> {
  try {
    return (await import(relative)) as Record<string, unknown>;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = (error as { code?: string } | null)?.code;
    const notFound = code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND" || /Cannot find module|Failed to load url|Could not resolve/i.test(message);
    if (notFound && message.replaceAll("\\", "/").includes(relative.replace(/^\.\.\//, ""))) return null;
    throw error;
  }
}

async function mainV2() {
  const harnessArg = arg("harness");
  if (!harnessArg) throw new Error("Uso: --engine v2 --harness <carpeta del arnés> [--escenarios <escenarios.json>] [--salida <informe.md>] [--assert] [--judge]");
  const harnessDir = path.resolve(harnessArg);
  if (!existsSync(path.join(harnessDir, "harness.yaml"))) throw new Error(`No encuentro harness.yaml en ${harnessDir}`);
  const scenariosFile = arg("escenarios") ?? path.join(harnessDir, "scenarios.json");
  if (!existsSync(scenariosFile)) throw new Error(`No encuentro los escenarios: ${scenariosFile}`);
  loadLocalSecrets("anthropic");

  const wire = (await importOptional("../lib/setter/engine/wire")) as SimulationWire | null;
  if (!wire || typeof wire.createSimulationRunTurn !== "function") {
    const why = wire
      ? "lib/setter/engine/wire.ts existe pero no exporta createSimulationRunTurn(harnessDir)"
      : "falta lib/setter/engine/wire.ts (debe exportar createSimulationRunTurn(harnessDir))";
    console.error(
      `El motor v2 todavía no está conectado al simulador: ${why}.
` +
        "Lo añade quien integra el motor. Mientras tanto, el simulador antiguo sigue funcionando sin --engine v2."
    );
    process.exit(WIRE_MISSING_EXIT);
  }

  const { parseScenarioFile } = await import("@/lib/setter/eval/scenario");
  const { runScenarios } = await import("@/lib/setter/eval/runner");
  const { renderReport } = await import("@/lib/setter/eval/report");
  type RunTurnFn = import("@/lib/setter/eval/types").RunTurnFn;
  type JudgeFn = import("@/lib/setter/eval/judge").JudgeFn;

  const clientKey = path.basename(path.dirname(path.dirname(harnessDir)));
  const scenarios = parseScenarioFile(JSON.parse(readFileSync(scenariosFile, "utf8")), { client: clientKey });
  const only = arg("solo");
  const selected = only ? scenarios.filter((s) => s.id.includes(only)) : scenarios;
  if (selected.length === 0) throw new Error(`Ningún escenario${only ? ` con «${only}» en el id` : ""}`);

  const runTurn = (await wire.createSimulationRunTurn(harnessDir)) as RunTurnFn;
  const wantAssert = process.argv.includes("--assert");
  const wantJudge = process.argv.includes("--judge");

  let judge: JudgeFn | undefined;
  let assertionContext: Parameters<typeof runScenarios>[1]["assertionContext"];
  let costOf: Parameters<typeof runScenarios>[1]["costOf"];
  const loadGlobal = await importOptional("../lib/setter/harness/load-global");
  const resolver = await importOptional("../lib/setter/harness/resolve");
  if (loadGlobal && resolver) {
    // Effective harness: the thresholds for the assertions, the prices for the cost and the voice for the judge.
    const layer = (loadGlobal.loadLayerFromDir as (dir: string) => unknown)(harnessDir);
    const harness = (resolver.resolveHarness as (i: { client: unknown }) => import("@/lib/setter/harness/schema").EffectiveHarness)({ client: layer });
    assertionContext = { bookingThreshold: harness.scoring.bookingThreshold, inboundBookingRequest: harness.scoring.inboundBookingRequest };
    const usage = await importOptional("../lib/setter/engine/usage");
    if (usage) costOf = (u) => (usage.estimateCostMicroUsd as (u: unknown, h: unknown) => number)(u, harness);
    if (wantJudge) {
      const adapter = await importOptional("../lib/setter/adapters/anthropic-llm");
      if (!adapter) throw new Error("--judge necesita lib/setter/adapters/anthropic-llm.ts");
      const { createJudge } = await import("@/lib/setter/eval/judge");
      judge = createJudge({ llm: (adapter.createAnthropicLlm as () => import("@/lib/setter/ports/llm").LlmPort)(), harness, costOf });
    }
  } else if (wantJudge) {
    throw new Error("--judge necesita el cargador y el resolutor del arnés (lib/setter/harness/load-global.ts y resolve.ts)");
  }

  console.error(`Simulación v2 · ${selected.length} escenario(s) · arnés ${harnessDir}${wantJudge ? " · con juez" : ""}`);
  const results = await runScenarios(selected, { runTurn, judge, assertionContext, costOf, mode: "SHADOW" }, (r, i) => {
    console.error(`  ${i + 1}/${selected.length} ${r.scenario.id}: ${r.passed ? "OK" : "FALLA"}`);
  });
  const report = renderReport(results, { subtitle: `motor v2 · ${clientKey}`, generatedAt: new Date() });
  console.log(report);
  const outFile = arg("salida");
  if (outFile) {
    writeFileSync(outFile, report, "utf8");
    console.error(`Guardado en ${outFile}`);
  }
  if (wantAssert && results.some((r) => !r.passed)) {
    console.error(`${results.filter((r) => !r.passed).length} escenario(s) fallan.`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
