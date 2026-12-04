/**
 * Try the setter's voice without Instagram: runs invented conversations
 * through Claude and prints what it would answer. Sends nothing to anyone.
 *
 *   npx tsx scripts/setter-simulate.ts --env <config.env> --escenarios <escenarios.json> [--cuenta <usuario>] [--salida <archivo.md>]
 *
 * - config.env: the account's setter settings. With --cuenta, the per-account
 *   variables (SETTER_PROMPT_PATH__<USUARIO>, …) are used, as in production. A
 *   relative prompt path is looked up next to the env file, then in the repo root.
 * - escenarios.json, two kinds of entries:
 *   - Single reply (manual mode): "name": [{ "de": "cuenta" | "persona", "texto": "...", "hace_min": 30 }].
 *     An optional "_plantilla" string replaces "{{plantilla}}" in any turn.
 *   - Whole conversation (campaign hand-over): "name": { "persona": ["...", "..."], "usuario"?, "apertura"?, "palabra"? }.
 *     The campaign's opening DM ("_apertura", or the entry's own) starts the thread;
 *     then each message of the person gets the setter's real answer, until it
 *     hands off, closes or the messages run out. "{username}" in the opening
 *     becomes the person's username.
 * - The Anthropic key comes from ANTHROPIC_API_KEY or ~/.secrets/anthropic.env.
 *
 * Each reply costs a few cents.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadEnvFile, loadLocalSecrets } from "./local-secrets";
import { generateReply, type SetterHandover, type SetterReply } from "@/lib/setter/brain";
import { accountEnvSuffix, getSetterConfig } from "@/lib/setter/config";
import type { ThreadMessage } from "@/lib/setter/thread";

type Turn = { de: "cuenta" | "persona"; texto: string; hace_min?: number };
type Conversation = { persona: string[]; usuario?: string; apertura?: string; palabra?: string };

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
  for (const bubble of reply.mensajes) print(`> **Setter:** ${quoted(bubble)}`);
  print(`>`);
  print(`> _${reply.accion} · ${reply.fase} · ${reply.motivo}_`);
}

async function runConversation(
  name: string,
  conv: Conversation,
  defaults: { apertura: string; palabra: string },
  config: ReturnType<typeof getSetterConfig>
) {
  const username = conv.usuario ?? "prueba";
  const opening = (conv.apertura ?? defaults.apertura).replace(/\{username\}/g, username);
  if (!opening) throw new Error(`${name}: falta "_apertura" o "apertura"`);
  const keyword = conv.palabra ?? defaults.palabra;
  let clock = Date.now() - (conv.persona.length * 4 + 5) * 60_000;
  const at = (minutes: number) => new Date((clock += minutes * 60_000));
  let seq = 0;
  const thread: ThreadMessage[] = [
    { id: `sim${seq++}`, direction: "outgoing", text: opening, createdAt: at(0), sentVia: "campaign", hasAttachments: false },
  ];
  const handover: SetterHandover = { keywords: keyword ? [keyword] : [], state: { sentMessageIds: [], sentTexts: [opening] } };

  print(`\n## ${name}\n`);
  print(`> **Campaña** (comentó ${keyword || "la palabra"}): ${opening}`);
  print(`>`);
  for (const text of conv.persona) {
    thread.push({ id: `sim${seq++}`, direction: "incoming", text, createdAt: at(2), sentVia: null, hasAttachments: false });
    print(`> **@${username}:** ${quoted(text)}`);
    print(`>`);
    const reply = await generateReply({ config, thread, now: at(1), participantName: username, handover });
    printReply(reply);
    print(">");
    for (const bubble of reply.mensajes) {
      thread.push({ id: `sim${seq++}`, direction: "outgoing", text: bubble, createdAt: at(0), sentVia: "setter", hasAttachments: false });
      handover.state.sentTexts.push(bubble);
    }
    if (reply.accion !== "seguir") break;
  }
}

async function main() {
  const envFile = arg("env");
  const scenariosFile = arg("escenarios");
  const account = arg("cuenta");
  const outFile = arg("salida");
  if (!envFile || !scenariosFile) {
    throw new Error("Uso: --env <config.env> --escenarios <escenarios.json> [--cuenta <usuario>] [--salida <archivo.md>]");
  }
  if (!loadEnvFile(envFile)) throw new Error(`No encuentro ${envFile}`);
  loadLocalSecrets("anthropic");
  const envDir = path.dirname(path.resolve(envFile));
  resolvePromptPath("SETTER_PROMPT_PATH", envDir);
  if (account) resolvePromptPath(`SETTER_PROMPT_PATH__${accountEnvSuffix(account)}`, envDir);

  const config = getSetterConfig(account);
  if (account && config.account === null) throw new Error(`No hay variables SETTER_*__${accountEnvSuffix(account)} en ${envFile}`);
  const all = JSON.parse(readFileSync(scenariosFile, "utf8")) as Record<string, Turn[] | Conversation | string>;
  const template = typeof all._plantilla === "string" ? all._plantilla : "";
  const defaults = {
    apertura: typeof all._apertura === "string" ? all._apertura : "",
    palabra: typeof all._palabra === "string" ? all._palabra : "",
  };
  print(`# Simulación del setter${account ? ` · @${account}` : ""}\n`);
  print(`_${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC · ${config.model} · esfuerzo ${config.effort}. No se ha enviado nada a nadie._`);

  for (const [name, entry] of Object.entries(all)) {
    if (name.startsWith("_") || typeof entry === "string") continue;
    if (Array.isArray(entry)) {
      const reply = await generateReply({ config, thread: toThread(entry, template), participantName: "prueba" });
      print(`\n## ${name}\n`);
      printReply(reply);
    } else {
      await runConversation(name, entry, defaults, config);
    }
  }
  if (outFile) {
    writeFileSync(outFile, `${out.join("\n")}\n`, "utf8");
    console.log(`\nGuardado en ${outFile}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
