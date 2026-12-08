/**
 * Setter v2 harness — layer loaders.
 *
 * A layer directory holds `harness.yaml` (a HarnessLayer without `texts`) plus
 * optional markdown: `orchestrator.md`, `writer.md`, `safety.md`, `playbook.md`,
 * `voice.md`, `knowledge.md` and `examples/*.md` (one example per file, sorted by
 * name). The loader inlines the markdown into `texts.*` and validates the result
 * with `HarnessLayerSchema`. Line endings are normalised to "\n" and the ends
 * trimmed so the hash does not depend on the OS or the editor.
 *
 * The global layer lives in `lib/setter/harness/global/` (resolved from the
 * working directory, or `SETTER_HARNESS_GLOBAL_DIR`); packs in `global/packs/<name>/`.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { HarnessLayerSchema, type HarnessLayer } from "./schema";

const TEXT_FILES = ["orchestrator", "writer", "safety", "playbook", "voice", "knowledge"] as const;
const PACK_NAME = /^[a-z0-9][a-z0-9_-]*$/i;

export class HarnessLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarnessLoadError";
  }
}

/** Directory of the global layer. */
export function globalHarnessDir(): string {
  return process.env.SETTER_HARNESS_GLOBAL_DIR
    ? path.resolve(process.env.SETTER_HARNESS_GLOBAL_DIR)
    : path.resolve(process.cwd(), "lib", "setter", "harness", "global");
}

export function packDir(name: string): string {
  if (!PACK_NAME.test(name)) throw new HarnessLoadError(`Nombre de pack no válido: "${name}"`);
  return path.join(globalHarnessDir(), "packs", name);
}

function readText(file: string): string {
  return readFileSync(file, "utf8").replace(/^﻿/, "").replace(/\r\n?/g, "\n").trim();
}

function formatZodIssues(issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>): string {
  return issues.map((i) => `  - ${i.path.map(String).join(".") || "(raíz)"}: ${i.message}`).join("\n");
}

/** Loads and validates the layer in `dir` (YAML + markdown). Throws HarnessLoadError with every problem. */
export function loadLayerFromDir(dir: string): HarnessLayer {
  const root = path.resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new HarnessLoadError(`No existe la carpeta del arnés: ${root}`);

  let raw: Record<string, unknown> = {};
  const yamlFile = path.join(root, "harness.yaml");
  if (existsSync(yamlFile)) {
    let parsed: unknown;
    try {
      parsed = parseYaml(readFileSync(yamlFile, "utf8"));
    } catch (error) {
      throw new HarnessLoadError(`YAML no válido en ${yamlFile}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (parsed !== null && parsed !== undefined) {
      if (typeof parsed !== "object" || Array.isArray(parsed)) throw new HarnessLoadError(`${yamlFile} debe ser un objeto YAML.`);
      raw = parsed as Record<string, unknown>;
    }
  }

  const texts: Record<string, unknown> =
    raw.texts && typeof raw.texts === "object" && !Array.isArray(raw.texts) ? { ...(raw.texts as Record<string, unknown>) } : {};
  for (const name of TEXT_FILES) {
    const file = path.join(root, `${name}.md`);
    if (existsSync(file)) texts[name] = readText(file);
  }
  const examplesDir = path.join(root, "examples");
  if (existsSync(examplesDir) && statSync(examplesDir).isDirectory()) {
    const files = readdirSync(examplesDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
      .map((entry) => entry.name)
      .sort();
    const examples = files.map((name) => readText(path.join(examplesDir, name))).filter((text) => text !== "");
    if (examples.length > 0) texts.examples = examples;
  }
  const withTexts = Object.keys(texts).length > 0 ? { ...raw, texts } : raw;

  const result = HarnessLayerSchema.safeParse(withTexts);
  if (!result.success) {
    throw new HarnessLoadError(`El arnés de ${root} no es válido:\n${formatZodIssues(result.error.issues)}`);
  }
  return result.data;
}

const cache = new Map<string, HarnessLayer>();

function cached(dir: string): HarnessLayer {
  const key = path.resolve(dir);
  let layer = cache.get(key);
  if (!layer) {
    layer = loadLayerFromDir(key);
    cache.set(key, layer);
  }
  return structuredClone(layer);
}

/** The global layer (cached per process; a copy each call). */
export function loadGlobalLayer(): HarnessLayer {
  return cached(globalHarnessDir());
}

/** A pack by name, e.g. "health_coaching". */
export function loadPack(name: string): HarnessLayer {
  const dir = packDir(name);
  if (!existsSync(dir)) throw new HarnessLoadError(`No existe el pack "${name}" (${dir}).`);
  return cached(dir);
}

/** Forgets the cached global layer and packs (tests, or after editing files in a long-lived process). */
export function clearLayerCache(): void {
  cache.clear();
}
