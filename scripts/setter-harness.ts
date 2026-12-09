/**
 * Setter v2 harness CLI.
 *
 *   npx tsx scripts/setter-harness.ts validate --dir <clientDir>
 *   npx tsx scripts/setter-harness.ts show     --dir <clientDir> [--agent orchestrator|writer] [--json]
 *   npx tsx scripts/setter-harness.ts lint     --dir <clientDir>
 *   npx tsx scripts/setter-harness.ts diff     --dir <clientDir> --client <clientKey>      (reads the DB)
 *   npx tsx scripts/setter-harness.ts push     --dir <clientDir> [--dry] [--yes] [--notes "..."]
 *   npx tsx scripts/setter-harness.ts engine   --account <usuario> [--client <clave>] [--engine LEGACY|SHADOW|V2] [--canary true|false] [--crm true|false] [--pin <n>|none] [--dry] [--yes]
 *   npx tsx scripts/setter-harness.ts lessons-export --account <instagramUsername>          (reads the DB)
 *
 * <clientDir> holds harness.yaml + markdown (see lib/setter/harness/load-global.ts). Pointing
 * --dir at the global folder, or at a pack, validates it against a dummy client.
 *
 * `push` writes to the DATABASE in DATABASE_URL (a new SetterHarnessVersion, active) and
 * refuses to run without --yes; it always prints the database host first. `--dry` never
 * touches the database. `diff` and `lessons-export` only read.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, sha256Hex } from "../lib/setter/harness/hash";
import { globalHarnessDir, loadLayerFromDir } from "../lib/setter/harness/load-global";
import { normalizeItem } from "../lib/setter/harness/merge";
import { resolveHarness } from "../lib/setter/harness/resolve";
import type { EffectiveHarness, HarnessLayer } from "../lib/setter/harness/schema";
import { loadLocalSecrets } from "./local-secrets";

// ─── Pure helpers (exported for tests) ───────────────────────────────────────

export interface ParsedArgs {
  command: string;
  flags: Record<string, string | true>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const [command = "", ...rest] = argv;
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith("--")) continue;
    const name = token.slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[name] = next;
      i++;
    } else flags[name] = true;
  }
  return { command, flags };
}

/** ~chars/4, the usual rough token estimate. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface LintFinding {
  severity: "error" | "warning";
  where: string;
  message: string;
}

const SECRET_PATTERN = /sk-ant|api[_-]?key|token\s*[:=]/i;
const HEALTH_TERMS = [
  "sintoma", "medicacion", "medicamento", "sibo", "reflujo", "diagnostico", "enfermedad", "tca", "embarazo", "embarazada",
  "celiaquia", "diabetes", "tiroides", "colitis", "gastritis", "depresion", "anorexia", "bulimia", "cancer", "ansiedad",
];
const LINTED_EXTENSIONS = new Set([".yaml", ".yml", ".md", ".json", ".txt"]);
const SKIPPED_DIRS = new Set(["node_modules", ".git", ".hallmark"]);

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) out.push(...listFiles(path.join(dir, entry.name)));
    } else if (LINTED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) out.push(path.join(dir, entry.name));
  }
  return out;
}

export function isHealthTerm(value: string): boolean {
  const normalized = normalizeItem(value);
  return HEALTH_TERMS.some((term) => new RegExp(`(^|[^a-z])${term}`).test(normalized));
}

/** Secrets in any file, health terms in CRM categories, URLs in the model-facing texts. */
export function lintLayer(dir: string, layer: HarnessLayer): LintFinding[] {
  const findings: LintFinding[] = [];
  const root = path.resolve(dir);
  for (const file of listFiles(root)) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      if (SECRET_PATTERN.test(line)) {
        findings.push({ severity: "error", where: `${path.relative(root, file) || file}:${index + 1}`, message: "parece un secreto (sk-ant / api key / token). Los secretos van en variables de entorno." });
      }
    });
  }
  const categories = layer.crm?.fieldPolicy?.categories ?? {};
  for (const [category, values] of Object.entries(categories)) {
    for (const value of [category, ...values]) {
      if (isHealthTerm(value)) {
        findings.push({ severity: "error", where: `crm.fieldPolicy.categories.${category}`, message: `«${value}» parece un dato de salud: no puede salir hacia el CRM.` });
      }
    }
  }
  const texts = layer.texts ?? {};
  for (const [name, value] of Object.entries(texts)) {
    const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
    if (list.some((t) => typeof t === "string" && /https?:\/\//i.test(t))) {
      findings.push({ severity: "warning", where: `texts.${name}`, message: "contiene una URL: el modelo solo debe ver marcadores (ENLACE_X) definidos en `links`." });
    }
  }
  return findings;
}

function flatten(value: unknown, prefix: string, out: Map<string, string>): void {
  if (Array.isArray(value)) {
    if (value.every((v) => v === null || typeof v !== "object")) out.set(prefix, canonicalJson(value));
    else value.forEach((v, i) => flatten(v, `${prefix}[${i}]`, out));
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else out.set(prefix, canonicalJson(value));
}

function summarize(value: string): string {
  return value.length > 80 ? `${value.slice(0, 77)}...` : value;
}

/** Path-by-path differences between two layers: "+ path", "- path", "~ path: a -> b". Texts show only a hash. */
export function diffLayers(before: unknown, after: unknown): string[] {
  const a = new Map<string, string>();
  const b = new Map<string, string>();
  flatten(before, "", a);
  flatten(after, "", b);
  const view = (path: string, value: string): string => {
    if (!path.startsWith("texts.")) return summarize(value);
    const parsed: unknown = JSON.parse(value);
    const text = typeof parsed === "string" ? parsed : value;
    return `[${text.length} car., ${sha256Hex(text).slice(0, 8)}]`;
  };
  const lines: string[] = [];
  for (const key of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const x = a.get(key);
    const y = b.get(key);
    if (x === y) continue;
    if (x === undefined) lines.push(`+ ${key}: ${view(key, y as string)}`);
    else if (y === undefined) lines.push(`- ${key}: ${view(key, x)}`);
    else lines.push(`~ ${key}: ${view(key, x)} -> ${view(key, y)}`);
  }
  return lines;
}

/** Host (and database name) of a connection string; never the credentials. */
export function describeDatabaseHost(url: string | undefined): string {
  if (!url) return "(DATABASE_URL no está definida)";
  try {
    const u = new URL(url);
    return `${u.hostname}${u.port ? `:${u.port}` : ""}${u.pathname}`;
  } catch {
    return "(DATABASE_URL no se puede interpretar)";
  }
}

export interface PushPlan {
  clientKey: string;
  hash: string;
  content: HarnessLayer;
}

export function planPush(layer: HarnessLayer): PushPlan {
  const clientKey = layer.client?.key;
  if (!clientKey) throw new Error("El arnés no tiene client.key: no se puede publicar.");
  return { clientKey, hash: sha256Hex(canonicalJson(layer)), content: layer };
}

const DUMMY_CLIENT: HarnessLayer = { schemaVersion: 1, client: { key: "dummy", accounts: ["dummy"], ownerName: "Dummy" } };

export interface LoadedDir {
  layer: HarnessLayer;
  effective: EffectiveHarness;
  kind: "global" | "pack" | "client";
}

/** Loads a directory and resolves it; global folders and packs are resolved against a dummy client. */
export function loadForCli(dir: string): LoadedDir {
  const abs = path.resolve(dir);
  const layer = loadLayerFromDir(abs);
  if (abs.toLowerCase() === path.resolve(globalHarnessDir()).toLowerCase()) {
    return { layer, kind: "global", effective: resolveHarness({ client: DUMMY_CLIENT }) };
  }
  if (path.basename(path.dirname(abs)) === "packs") {
    return { layer, kind: "pack", effective: resolveHarness({ client: { ...DUMMY_CLIENT, packs: [path.basename(abs)] } }) };
  }
  return { layer, kind: "client", effective: resolveHarness({ client: layer }) };
}

// ─── Commands ────────────────────────────────────────────────────────────────

function requireFlag(flags: Record<string, string | true>, name: string): string {
  const value = flags[name];
  if (typeof value !== "string" || !value) throw new Error(`Falta --${name}.`);
  return value;
}

function textBlockSizes(h: EffectiveHarness): Array<[string, number]> {
  const t = h.texts;
  return [
    ["texts.orchestrator", estimateTokens(t.orchestrator)],
    ["texts.writer", estimateTokens(t.writer)],
    ["texts.safety", estimateTokens(t.safety)],
    ["texts.playbook", estimateTokens(t.playbook)],
    ["texts.voice", estimateTokens(t.voice)],
    ["texts.knowledge", estimateTokens(t.knowledge)],
    [`texts.examples (${t.examples.length})`, estimateTokens(t.examples.join("\n\n"))],
  ];
}

function cmdValidate(flags: Record<string, string | true>): number {
  const dir = requireFlag(flags, "dir");
  const { effective, kind } = loadForCli(dir);
  const total = textBlockSizes(effective).reduce((sum, [, n]) => sum + n, 0);
  console.log(`OK (${kind}): ${effective.client.key} · ${effective.phases.length} fases · ${effective.scoring.criteria.length} criterios · ${effective.offers.length} ofertas · packs [${effective.packs.join(", ")}]`);
  console.log(`hash ${effective.hash.slice(0, 12)} · ~${total} tokens de texto`);
  return 0;
}

interface PromptModule {
  buildOrchestratorSystem?: (h: EffectiveHarness, lessons: string | null) => Array<{ text: string; cache?: string | null }>;
  buildWriterSystem?: (h: EffectiveHarness, lessons: string | null) => Array<{ text: string; cache?: string | null }>;
}

async function renderBlocks(agent: "orchestrator" | "writer", h: EffectiveHarness): Promise<Array<{ text: string; cache?: string | null }> | null> {
  // Variable specifier: the agents are another workstream and may not exist yet.
  const specifier = `../lib/setter/agents/${agent}/prompt`;
  try {
    const mod = (await import(specifier)) as PromptModule;
    const build = agent === "orchestrator" ? mod.buildOrchestratorSystem : mod.buildWriterSystem;
    return build ? build(h, null) : null;
  } catch {
    return null;
  }
}

async function cmdShow(flags: Record<string, string | true>): Promise<number> {
  const { effective: h, kind } = loadForCli(requireFlag(flags, "dir"));
  const agent = flags.agent;
  if (agent !== undefined && agent !== "orchestrator" && agent !== "writer") throw new Error("--agent debe ser orchestrator o writer.");
  const blocks = agent ? await renderBlocks(agent, h) : null;

  if (flags.json) {
    console.log(JSON.stringify(agent ? { agent, blocks } : h, null, 2));
    return 0;
  }
  console.log(`Arnés ${h.client.key} (${kind}) · hash ${h.hash.slice(0, 12)} · locale ${h.client.locale} · ${h.client.timeZone}`);
  console.log(`Dueño: ${h.client.ownerName} (${h.client.contactLabel}) · cuentas: ${h.client.accounts.join(", ")} · packs: ${h.packs.join(", ") || "-"}`);
  console.log(`Motor ${h.runtime.engine} · dryRun ${h.runtime.dryRun} · nuevas ${h.runtime.takeNewConversations} · debounce ${h.runtime.debounceMs} ms`);
  console.log(`Modelos: orquestador ${h.models.orchestrator.model}/${h.models.orchestrator.effort} · redactor ${h.models.writer.model}/${h.models.writer.effort} · caché ${h.cache.ttl}`);
  console.log(`Fases activas: ${h.phases.filter((p) => p.enabled).map((p) => p.id).join(" > ")}`);
  console.log(`Scoring: ${h.scoring.criteria.map((c) => `${c.id}×${c.weight}`).join(", ")} · umbral ${h.scoring.bookingThreshold}`);
  console.log(`Ofertas: ${h.offers.map((o) => o.id).join(", ") || "-"} · enlaces: ${Object.keys(h.links).join(", ") || "-"}`);
  console.log(`Reglas: ${h.rules.never.length} nunca · traspasos ${h.rules.handoff.map((r) => r.id).join(", ")} · ${h.rules.close.length} cierres · ${h.rules.objections.length} objeciones`);
  console.log(`Candados: ${h.locks.join(", ")}`);
  console.log("\nTokens estimados (~caracteres/4):");
  for (const [name, tokens] of textBlockSizes(h)) console.log(`  ${name.padEnd(26)} ${String(tokens).padStart(6)}`);
  if (agent) {
    if (!blocks) {
      console.log(`\n(no se puede renderizar el prompt de ${agent}: lib/setter/agents/${agent}/prompt aún no existe o falla al cargar)`);
    } else {
      console.log(`\nBloques del system de ${agent}:`);
      blocks.forEach((block, i) => {
        console.log(`\n── bloque ${i + 1} · ~${estimateTokens(block.text)} tokens · caché ${block.cache ?? "no"} ──\n${block.text}`);
      });
    }
  }
  return 0;
}

function cmdLint(flags: Record<string, string | true>): number {
  const dir = requireFlag(flags, "dir");
  const findings = lintLayer(dir, loadLayerFromDir(dir));
  try {
    loadForCli(dir);
  } catch (error) {
    findings.push({ severity: "error", where: "resolve", message: error instanceof Error ? error.message : String(error) });
  }
  for (const f of findings) console.log(`${f.severity === "error" ? "ERROR" : "AVISO"} ${f.where}: ${f.message}`);
  const errors = findings.filter((f) => f.severity === "error").length;
  console.log(errors === 0 ? `Lint OK (${findings.length} avisos)` : `Lint con ${errors} errores`);
  return errors === 0 ? 0 : 1;
}

// Minimal structural view of the Prisma client: the generated types may predate the v2 tables.
interface HarnessVersionDb {
  setterHarnessVersion: {
    findFirst(args: { where: Record<string, unknown>; orderBy?: Record<string, "asc" | "desc"> }): Promise<{ version: number; hash: string; content: unknown } | null>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<unknown>;
    create(args: { data: Record<string, unknown> }): Promise<{ version: number }>;
  };
  instagramAccount: { findFirst(args: { where: Record<string, unknown> }): Promise<{ id: string; username: string } | null> };
  setterLesson: {
    findMany(args: { where: Record<string, unknown>; orderBy: Array<Record<string, "asc" | "desc">> }): Promise<
      Array<{ kind: string; text: string; reply: string | null; target: string | null; priority: number; createdAt: Date }>
    >;
  };
  setterAccountSettings: {
    findUnique(args: { where: { instagramAccountId: string } }): Promise<AccountSettingsView | null>;
    upsert(args: { where: { instagramAccountId: string }; create: Record<string, unknown>; update: Record<string, unknown> }): Promise<AccountSettingsView>;
  };
  $transaction<T>(fn: (tx: HarnessVersionDb) => Promise<T>): Promise<T>;
}

interface AccountSettingsView {
  instagramAccountId: string;
  clientKey: string;
  engine: string;
  pinnedHarnessVersion: number | null;
  crmEnabled: boolean;
  canaryNewConversations: boolean;
}

async function openDb(): Promise<HarnessVersionDb> {
  loadLocalSecrets("openreply");
  if (!process.env.DATABASE_URL) throw new Error("Falta DATABASE_URL (en el entorno o en ~/.secrets/openreply.env).");
  const mod = await import("../lib/db/client");
  return mod.prisma as unknown as HarnessVersionDb;
}

async function cmdDiff(flags: Record<string, string | true>): Promise<number> {
  const { layer } = loadForCli(requireFlag(flags, "dir"));
  const clientKey = requireFlag(flags, "client");
  loadLocalSecrets("openreply");
  console.log(`Base de datos (solo lectura): ${describeDatabaseHost(process.env.DATABASE_URL)}`);
  const db = await openDb();
  const active = await db.setterHarnessVersion.findFirst({ where: { clientKey, active: true } });
  if (!active) {
    console.log(`No hay versión activa de "${clientKey}": sería la versión 1.`);
    return 0;
  }
  const lines = diffLayers(active.content, layer);
  console.log(lines.length === 0 ? `Sin cambios respecto a la versión ${active.version}.` : `Cambios respecto a la versión ${active.version}:\n${lines.join("\n")}`);
  return 0;
}

async function cmdPush(flags: Record<string, string | true>): Promise<number> {
  const dir = requireFlag(flags, "dir");
  const { layer, effective } = loadForCli(dir);
  const plan = planPush(layer);
  loadLocalSecrets("openreply");
  console.log(`Cliente: ${plan.clientKey} · hash ${plan.hash.slice(0, 12)} · resolución OK (hash efectivo ${effective.hash.slice(0, 12)})`);
  console.log(`Base de datos destino: ${describeDatabaseHost(process.env.DATABASE_URL)}`);
  if (flags.dry) {
    console.log("--dry: no se escribe nada. Se insertaría una nueva SetterHarnessVersion (versión siguiente) activa y se desactivaría la anterior.");
    return 0;
  }
  if (!flags.yes) {
    console.error("Me niego a publicar sin --yes (escribe en la base de datos de arriba). Usa --dry para ver el plan.");
    return 2;
  }
  const db = await openDb();
  const notes = typeof flags.notes === "string" ? flags.notes : null;
  const result = await db.$transaction(async (tx) => {
    const latest = await tx.setterHarnessVersion.findFirst({ where: { clientKey: plan.clientKey }, orderBy: { version: "desc" } });
    const active = await tx.setterHarnessVersion.findFirst({ where: { clientKey: plan.clientKey, active: true } });
    if (active && active.hash === plan.hash) return { unchanged: true as const, version: active.version };
    await tx.setterHarnessVersion.updateMany({ where: { clientKey: plan.clientKey, active: true }, data: { active: false } });
    const created = await tx.setterHarnessVersion.create({
      data: { clientKey: plan.clientKey, version: (latest?.version ?? 0) + 1, hash: plan.hash, content: plan.content, sourcePath: path.resolve(dir), notes, active: true },
    });
    return { unchanged: false as const, version: created.version };
  });
  console.log(result.unchanged ? `Sin cambios: la versión activa (${result.version}) ya tiene este contenido.` : `Publicada la versión ${result.version} de "${plan.clientKey}" (activa).`);
  return 0;
}

async function cmdLessons(flags: Record<string, string | true>): Promise<number> {
  const username = requireFlag(flags, "account").replace(/^@/, "");
  const db = await openDb();
  const account = await db.instagramAccount.findFirst({ where: { username: { equals: username, mode: "insensitive" } } });
  if (!account) throw new Error(`No hay ninguna cuenta de Instagram @${username}.`);
  const lessons = await db.setterLesson.findMany({ where: { instagramAccountId: account.id, active: true }, orderBy: [{ priority: "desc" }, { createdAt: "asc" }] });
  console.log(`# Lecciones activas de @${account.username} (${lessons.length})\n`);
  for (const l of lessons) {
    const target = l.target ?? "ambos";
    console.log(`## ${l.kind} · para ${target} · prioridad ${l.priority} · ${l.createdAt.toISOString().slice(0, 10)}\n`);
    console.log(`${l.text}\n`);
    if (l.reply) console.log(`Respuesta esperada:\n\n> ${l.reply.replace(/\n/g, "\n> ")}\n`);
  }
  return 0;
}

/**
 * `engine`: shows or changes which engine answers an account (SetterAccountSettings).
 * Rollout: LEGACY → SHADOW (v2 runs beside legacy, sends nothing) → V2 (+ --canary true:
 * only new conversations). Needs SETTER_V2_ENABLED=true in the worker to have any effect.
 * Writes only with --yes; --dry (or no change flags) just prints.
 */
async function cmdEngine(flags: Record<string, string | true>): Promise<number> {
  const username = requireFlag(flags, "account").replace(/^@/, "");
  loadLocalSecrets("openreply");
  console.log(`Base de datos: ${describeDatabaseHost(process.env.DATABASE_URL)}`);
  const db = await openDb();
  const account = await db.instagramAccount.findFirst({ where: { username: { equals: username, mode: "insensitive" } } });
  if (!account) throw new Error(`No hay ninguna cuenta de Instagram @${username}.`);
  const current = await db.setterAccountSettings.findUnique({ where: { instagramAccountId: account.id } });
  console.log(`Ahora @${account.username}: ${current ? JSON.stringify({ ...current, instagramAccountId: undefined }) : "sin fila (LEGACY)"}`);

  const bool = (v: string | true | undefined) => (v === undefined ? undefined : v === true || v === "true");
  const engine = typeof flags.engine === "string" ? flags.engine.toUpperCase() : undefined;
  if (engine && !["LEGACY", "SHADOW", "V2"].includes(engine)) throw new Error("--engine debe ser LEGACY, SHADOW o V2.");
  const pin = flags.pin === "none" ? null : typeof flags.pin === "string" ? Number(flags.pin) : undefined;
  if (pin !== undefined && pin !== null && !Number.isInteger(pin)) throw new Error("--pin debe ser un número de versión o none.");
  const change: Record<string, unknown> = {};
  if (engine) change.engine = engine;
  if (typeof flags.client === "string") change.clientKey = flags.client;
  if (pin !== undefined) change.pinnedHarnessVersion = pin;
  const crm = bool(flags.crm);
  if (crm !== undefined) change.crmEnabled = crm;
  const canary = bool(flags.canary);
  if (canary !== undefined) {
    change.canaryNewConversations = canary;
    change.canarySince = canary ? new Date() : null;
  }
  if (Object.keys(change).length === 0) return 0;

  const clientKey = (change.clientKey as string | undefined) ?? current?.clientKey;
  if (!clientKey) throw new Error("La cuenta aún no tiene fila: indica --client <clave del arnés>.");
  console.log(`Cambio: ${JSON.stringify(change)}`);
  if (flags.dry) return 0;
  if (!flags.yes) {
    console.error("Me niego a escribir sin --yes. Usa --dry para ver el plan.");
    return 2;
  }
  const saved = await db.setterAccountSettings.upsert({
    where: { instagramAccountId: account.id },
    create: { instagramAccountId: account.id, clientKey, ...change },
    update: change,
  });
  console.log(`Guardado: ${JSON.stringify({ ...saved, instagramAccountId: undefined })}`);
  return 0;
}

const USAGE = "Uso: setter-harness <validate|show|lint|diff|push|lessons-export|engine> --dir <carpeta> | --account <usuario> [opciones]";

export async function main(argv: string[]): Promise<number> {
  const { command, flags } = parseArgs(argv);
  try {
    switch (command) {
      case "validate": return cmdValidate(flags);
      case "show": return await cmdShow(flags);
      case "lint": return cmdLint(flags);
      case "diff": return await cmdDiff(flags);
      case "push": return await cmdPush(flags);
      case "lessons-export": return await cmdLessons(flags);
      case "engine": return await cmdEngine(flags);
      default:
        console.error(USAGE);
        return command ? 2 : 0;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const here = path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
  return path.resolve(entry).toLowerCase() === here || path.resolve(entry).toLowerCase() === here.replace(/\.ts$/, "");
}

if (isEntryPoint()) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
