import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { globalHarnessDir } from "@/lib/setter/harness/load-global";
import {
  describeDatabaseHost,
  diffLayers,
  estimateTokens,
  isHealthTerm,
  lintLayer,
  loadForCli,
  main,
  parseArgs,
  planPush,
} from "@/scripts/setter-harness";

const tmp = mkdtempSync(path.join(os.tmpdir(), "harness-cli-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function clientDir(name: string, yaml: string, files: Record<string, string> = {}): string {
  const dir = path.join(tmp, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "harness.yaml"), yaml);
  for (const [file, content] of Object.entries(files)) writeFileSync(path.join(dir, file), content);
  return dir;
}

const BASE_YAML = "schemaVersion: 1\nclient:\n  key: demo\n  accounts: [demo.ig]\n  ownerName: Ana\n";

describe("parseArgs", () => {
  it("separates the command, values and flags", () => {
    expect(parseArgs(["push", "--dir", "a b", "--dry", "--notes", "hola"])).toEqual({ command: "push", flags: { dir: "a b", dry: true, notes: "hola" } });
    expect(parseArgs([])).toEqual({ command: "", flags: {} });
  });
});

describe("helpers", () => {
  it("estimateTokens is chars/4 rounded up", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcde")).toBe(2);
  });

  it("describeDatabaseHost never shows credentials", () => {
    expect(describeDatabaseHost("postgresql://user:secret@db.example.com:5432/openreply?sslmode=require")).toBe("db.example.com:5432/openreply");
    expect(describeDatabaseHost(undefined)).toMatch(/no está definida/);
    expect(describeDatabaseHost("no es una url")).toMatch(/no se puede interpretar/);
  });

  it.each([
    ["Síntomas digestivos", true],
    ["sibo", true],
    ["Reflujo", true],
    ["TCA activo", true],
    ["embarazada", true],
    ["integra", false],
    ["no_encaja", false],
    ["activa", false],
  ])("isHealthTerm(%j) -> %s", (value, expected) => {
    expect(isHealthTerm(value)).toBe(expected);
  });

  it("planPush hashes the layer and needs a client key", () => {
    const a = planPush({ schemaVersion: 1, client: { key: "x" } });
    const b = planPush({ client: { key: "x" }, schemaVersion: 1 });
    expect(a.hash).toBe(b.hash);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(() => planPush({ schemaVersion: 1 })).toThrow(/client\.key/);
  });

  it("diffLayers shows added, removed and changed paths and only hashes of texts", () => {
    const lines = diffLayers(
      { runtime: { debounceMs: 1000, dryRun: true }, links: { A: "x" }, texts: { voice: "hola" } },
      { runtime: { debounceMs: 2000, dryRun: true }, links: { B: "y" }, texts: { voice: "adiós" } }
    );
    expect(lines).toContain("~ runtime.debounceMs: 1000 -> 2000");
    expect(lines).toContain('- links.A: "x"');
    expect(lines).toContain('+ links.B: "y"');
    const text = lines.find((l) => l.startsWith("~ texts.voice")) ?? "";
    expect(text).toMatch(/\[4 car\., [0-9a-f]{8}\] -> \[5 car\., [0-9a-f]{8}\]/);
    expect(text).not.toContain("hola");
    expect(diffLayers({ a: 1 }, { a: 1 })).toEqual([]);
  });
});

describe("lintLayer", () => {
  it("flags secrets by file and line without printing them", () => {
    const dir = clientDir("secret", BASE_YAML, { "knowledge.md": "Hola\nmi api_key: abc123\nOtra línea\n", "voice.md": "token = zzz" });
    const findings = lintLayer(dir, { schemaVersion: 1 });
    const where = findings.map((f) => f.where).sort();
    expect(where).toEqual(["knowledge.md:2", "voice.md:1"]);
    expect(JSON.stringify(findings)).not.toContain("abc123");
  });

  it("flags health terms in CRM categories (keys and values)", () => {
    const dir = clientDir("health", BASE_YAML);
    const findings = lintLayer(dir, { crm: { fieldPolicy: { categories: { offerInterest: ["integra", "sibo"], objetivo: ["Reflujo"], sintomas: ["x"] } } } });
    expect(findings.map((f) => f.where).sort()).toEqual(["crm.fieldPolicy.categories.objetivo", "crm.fieldPolicy.categories.offerInterest", "crm.fieldPolicy.categories.sintomas"]);
    expect(findings.every((f) => f.severity === "error")).toBe(true);
  });

  it("warns about URLs in texts", () => {
    const dir = clientDir("urls", BASE_YAML);
    const findings = lintLayer(dir, { texts: { knowledge: "Mira https://x.test", examples: ["ok", "http://y.test"] } });
    expect(findings.map((f) => `${f.severity}:${f.where}`)).toEqual(["warning:texts.knowledge", "warning:texts.examples"]);
  });

  it("a clean client has no findings", () => {
    expect(lintLayer(clientDir("clean", BASE_YAML, { "voice.md": "Escribe corto." }), { schemaVersion: 1 })).toEqual([]);
  });

  it("the shipped global folder is clean", () => {
    const dir = globalHarnessDir();
    expect(lintLayer(dir, loadForCli(dir).layer)).toEqual([]);
  });
});

describe("loadForCli", () => {
  it("validates the global folder and the packs against a dummy client", () => {
    expect(loadForCli(globalHarnessDir()).kind).toBe("global");
    const pack = loadForCli(path.join(globalHarnessDir(), "packs", "health_coaching"));
    expect(pack.kind).toBe("pack");
    expect(pack.effective.packs).toEqual(["health_coaching"]);
  });

  it("resolves a client folder", () => {
    const loaded = loadForCli(clientDir("ok", BASE_YAML, { "voice.md": "Voz" }));
    expect(loaded.kind).toBe("client");
    expect(loaded.effective.texts.voice).toBe("Voz");
  });
});

describe("main", () => {
  it("push refuses without --yes (before touching any database)", async () => {
    const dir = clientDir("push", BASE_YAML);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      expect(await main(["push", "--dir", dir])).toBe(2);
      expect(errors.mock.calls.flat().join(" ")).toMatch(/--yes/);
      expect(await main(["push", "--dir", dir, "--dry"])).toBe(0);
      expect(logs.mock.calls.flat().join(" ")).toMatch(/Base de datos destino/);
    } finally {
      errors.mockRestore();
      logs.mockRestore();
    }
  });

  it("validate exits 0 on the global folder and 1 on a broken client", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await main(["validate", "--dir", globalHarnessDir()])).toBe(0);
      expect(await main(["validate", "--dir", clientDir("nokey", "schemaVersion: 1\n")])).toBe(1);
      expect(errors.mock.calls.flat().join(" ")).toMatch(/client\.key/);
      expect(await main(["validate"])).toBe(1);
    } finally {
      logs.mockRestore();
      errors.mockRestore();
    }
  });

  it("show --json prints the effective harness", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      expect(await main(["show", "--dir", clientDir("show", BASE_YAML), "--json"])).toBe(0);
      const parsed = JSON.parse(String(logs.mock.calls[0][0])) as { client: { key: string }; hash: string };
      expect(parsed.client.key).toBe("demo");
      expect(parsed.hash).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      logs.mockRestore();
    }
  });
});
