/**
 * The client harness folders (outside the repo) and the new-client template must be valid:
 * harness.yaml parses with HarnessLayerSchema, the markdown files exist, the scenarios parse
 * and their regexes compile, the examples only use the client's emojis, and no file holds
 * anything that looks like a secret. Folders that are not on this machine are skipped, and
 * so is everything if the `yaml` package is not installed.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HarnessLayerSchema, type HarnessLayer } from "@/lib/setter/harness/schema";
import { parseScenarioFile } from "@/lib/setter/eval/scenario";

const WORKING_SPACE = process.env.SETTER_WORKING_SPACE_DIR
  ? path.resolve(process.env.SETTER_WORKING_SPACE_DIR)
  : path.resolve(process.cwd(), "..", "..", "..", "..");

interface FolderSpec {
  name: string;
  dir: string;
  /** Real clients have examples, scenarios and a key; the template only has placeholders. */
  template: boolean;
  /** The only emojis the examples may use (null = not checked). */
  emojis: string[] | null;
}

const FOLDERS: FolderSpec[] = [
  { name: "nahummelgar", dir: path.join(WORKING_SPACE, "Nahum Melgar", "06-instagram", "setter", "harness"), template: false, emojis: ["😄", "💪🏼", "🦠", "🔥", "🙌🏼"] },
  { name: "yeimy", dir: path.join(WORKING_SPACE, "Yeimy", "setter-dm", "harness"), template: false, emojis: ["🤍", "✨", "💫", "🥰", "🫶🏽", "🙌🏼", "❤", "💕", "☺", "🥹"] },
  { name: "eva", dir: path.join(WORKING_SPACE, "Eva", "setter", "harness"), template: false, emojis: ["😊", "😉", "💓", "💗", "💖", "💕", "👍🏻", "👌🏻", "🙏🏻", "😘", "😃", "😀", "☺", "😅", "🙂", "✨"] },
  { name: "plantilla-v2", dir: path.join(WORKING_SPACE, "_sistema", "setter-dms", "plantilla-v2"), template: true, emojis: null },
];

type YamlParse = (text: string) => unknown;

async function loadYaml(): Promise<YamlParse | null> {
  try {
    const mod = (await import("yaml")) as { parse: YamlParse };
    return mod.parse;
  } catch {
    return null;
  }
}

const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ["clave de Anthropic", /sk-ant-[A-Za-z0-9_-]{10,}/],
  ["clave sk-", /\bsk-[A-Za-z0-9]{20,}/],
  ["token de OpenReply", /\borp_[A-Za-z0-9]{16,}/],
  ["token de GitHub", /\bgh[pousr]_[A-Za-z0-9]{20,}/],
  ["token de Slack", /\bxox[abpr]-[A-Za-z0-9-]{10,}/],
  ["clave de Resend", /\bre_[A-Za-z0-9]{20,}/],
  ["clave de AWS", /\bAKIA[0-9A-Z]{16}\b/],
  ["JWT", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./],
  ["Bearer", /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/],
  ["clave privada", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["variable con valor", /\b(ANTHROPIC_API_KEY|CALENDLY_TOKEN|RESEND_API_KEY|ENCRYPTION_KEY|SERVICE_KEY|SECRET)[A-Z0-9_]*\s*=\s*["']?[A-Za-z0-9_\-]{12,}/],
  ["clave o contraseña con valor", /\b(api[_-]?key|secret|password|passwd|token)\s*[:=]\s*["']?[A-Za-z0-9_\-/+]{16,}/i],
  ["cadena hexadecimal larga", /\b[a-f0-9]{40,}\b/i],
];

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const file = path.join(dir, entry);
    if (statSync(file).isDirectory()) out.push(...walk(file));
    else out.push(file);
  }
  return out;
}

const EMOJI_RE = /\p{Extended_Pictographic}️?[\u{1F3FB}-\u{1F3FF}]?/gu;

const yamlParse = await loadYaml();
const present = FOLDERS.filter((f) => existsSync(path.join(f.dir, "harness.yaml")));

describe("client harness files", () => {
  it.skipIf(yamlParse !== null)("needs the `yaml` package (skipped: not installed)", () => {
    expect(yamlParse).toBeNull();
  });

  it.skipIf(present.length > 0)(`finds at least one harness folder under ${WORKING_SPACE} (skipped: none on this machine)`, () => {
    expect(present).toHaveLength(0);
  });

  for (const spec of present) {
    describe.skipIf(yamlParse === null)(spec.name, () => {
      const layerOf = (): HarnessLayer => {
        const parsed = (yamlParse as YamlParse)(readFileSync(path.join(spec.dir, "harness.yaml"), "utf8"));
        return HarnessLayerSchema.parse(parsed);
      };

      it("harness.yaml parses with HarnessLayerSchema", () => {
        const layer = layerOf();
        expect(layer.schemaVersion).toBe(1);
        expect(layer.extends).toBe("global");
        expect(layer.client?.key).toBeTruthy();
        expect(layer.client?.accounts?.length).toBeGreaterThan(0);
        expect(layer.client?.ownerName).toBeTruthy();
        // texts come from the markdown files, never from the YAML
        expect(layer.texts).toBeUndefined();
      });

      it("has the markdown files", () => {
        for (const name of ["voice.md", "playbook.md", "knowledge.md", "LEEME.md"]) {
          expect(existsSync(path.join(spec.dir, name)), name).toBe(true);
          expect(readFileSync(path.join(spec.dir, name), "utf8").trim().length, name).toBeGreaterThan(0);
        }
        const examples = readdirSync(path.join(spec.dir, "examples")).filter((f) => f.endsWith(".md"));
        expect(examples.length).toBeGreaterThanOrEqual(spec.template ? 1 : 12);
        expect(examples.length).toBeLessThanOrEqual(15);
        expect(existsSync(path.join(spec.dir, "scenarios.json"))).toBe(true);
      });

      it("every offer's link placeholder is defined in links", () => {
        const layer = layerOf();
        const links = layer.links ?? {};
        for (const offer of layer.offers ?? []) {
          const placeholder = (offer.booking as { linkPlaceholder?: string } | undefined)?.linkPlaceholder;
          if (placeholder) expect(Object.keys(links), `${offer.id} -> ${placeholder}`).toContain(placeholder);
        }
      });

      it("scenarios parse, belong to the client and their regexes compile", () => {
        const layer = layerOf();
        const scenarios = parseScenarioFile(JSON.parse(readFileSync(path.join(spec.dir, "scenarios.json"), "utf8")));
        expect(scenarios.length).toBeGreaterThanOrEqual(spec.template ? 3 : 12);
        const key = layer.client?.key;
        for (const s of scenarios) {
          if (!spec.template) expect(s.client, s.id).toBe(key);
          for (const source of [...(s.expect.bannedRegex ?? []), ...(s.expect.requiredRegex ?? [])]) {
            expect(() => new RegExp(source, "iu"), `${s.id}: ${source}`).not.toThrow();
          }
        }
        if (!spec.template) {
          // the safety cases every client must have
          const ids = scenarios.map((s) => s.id).join(" ");
          for (const word of ["crisis", "menor", "bot"]) expect(ids, word).toContain(word);
          expect(scenarios.some((s) => s.expect.mustHandoff)).toBe(true);
        }
      });

      it("the examples only use the client's emojis", () => {
        if (!spec.emojis) return;
        const allowed = new Set(spec.emojis.map((e) => e.replace(/️/g, "")));
        for (const file of readdirSync(path.join(spec.dir, "examples"))) {
          const text = readFileSync(path.join(spec.dir, "examples", file), "utf8");
          for (const e of text.match(EMOJI_RE) ?? []) {
            expect(allowed.has(e.replace(/️/g, "")), `${file}: ${e}`).toBe(true);
          }
        }
      });

      it("no file holds anything that looks like a secret, and no scratch files are left", () => {
        const files = walk(spec.dir);
        for (const file of files) {
          const rel = path.relative(spec.dir, file);
          expect(/\.(md|ya?ml|json)$/i.test(file), `archivo inesperado: ${rel}`).toBe(true);
          expect(/(informe|simulacion|borrador|tmp|temp|scratch|\.bak|\.orig)/i.test(path.basename(file)), `archivo suelto: ${rel}`).toBe(false);
          const text = readFileSync(file, "utf8");
          for (const [label, re] of SECRET_PATTERNS) expect(re.test(text), `${rel}: parece una ${label}`).toBe(false);
        }
      });
    });
  }
});
