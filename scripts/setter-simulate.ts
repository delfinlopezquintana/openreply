/**
 * Try the setter's voice without Instagram: runs invented conversations
 * through Claude and prints what it would answer. Sends nothing to anyone.
 *
 *   npx tsx scripts/setter-simulate.ts --env <config.env> --escenarios <escenarios.json>
 *
 * - config.env: the account's setter settings (SETTER_PROMPT_PATH, SETTER_TEMPLATE_PHRASE,
 *   SETTER_OWNER_NAME…). A relative SETTER_PROMPT_PATH is resolved from the repo root.
 * - escenarios.json: { "name": [{ "de": "cuenta" | "persona", "texto": "...", "hace_min": 30 }] }.
 *   An optional "_plantilla" string is substituted for "{{plantilla}}" in any turn.
 * - The Anthropic key comes from ANTHROPIC_API_KEY or ~/.secrets/anthropic.env.
 *
 * Each conversation costs a few cents.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { loadEnvFile, loadLocalSecrets } from "./local-secrets";
import { generateReply } from "@/lib/setter/brain";
import { getSetterConfig } from "@/lib/setter/config";
import type { ThreadMessage } from "@/lib/setter/thread";

type Turn = { de: "cuenta" | "persona"; texto: string; hace_min?: number };

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index > -1 ? process.argv[index + 1] : undefined;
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

async function main() {
  const envFile = arg("env");
  const scenariosFile = arg("escenarios");
  if (!envFile || !scenariosFile) throw new Error("Uso: --env <config.env> --escenarios <escenarios.json>");
  if (!loadEnvFile(envFile)) throw new Error(`No encuentro ${envFile}`);
  loadLocalSecrets("anthropic");
  if (process.env.SETTER_PROMPT_PATH && !path.isAbsolute(process.env.SETTER_PROMPT_PATH)) {
    process.env.SETTER_PROMPT_PATH = path.resolve(process.cwd(), process.env.SETTER_PROMPT_PATH);
  }
  const config = getSetterConfig();
  const all = JSON.parse(readFileSync(scenariosFile, "utf8")) as Record<string, Turn[] | string>;
  const template = typeof all._plantilla === "string" ? all._plantilla : "";
  for (const [name, turns] of Object.entries(all)) {
    if (name.startsWith("_") || typeof turns === "string") continue;
    const reply = await generateReply({ config, thread: toThread(turns, template), participantName: "prueba" });
    console.log(`\n── ${name}  (${reply.accion}, ${reply.fase}: ${reply.motivo})`);
    for (const bubble of reply.mensajes) console.log(`   «${bubble}»`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
