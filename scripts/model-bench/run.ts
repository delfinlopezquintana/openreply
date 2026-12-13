/**
 * Banco de modelos del setter v2: conversaciones sintéticas con avatares.
 *
 *   npx tsx scripts/model-bench/run.ts --dir <carpeta del banco> [--configs actual,ds-flash] [--solo <texto>] [--concurrencia 6] [--simulador <modelo>]
 *
 * Para cada avatar (<dir>/avatares.json) y cada configuración de modelos, un
 * lead simulado (siempre el mismo modelo, que no es candidato) habla con el
 * pipeline REAL del setter (arnés del cliente, política, validadores,
 * reparación) en modo SHADOW: no se envía nada ni se toca la base de datos.
 * Solo cambia qué modelo hace de orquestador y cuál de redactor.
 *
 * Salida: <dir>/runs/<config>/<avatar>.json. Si el archivo ya existe se salta
 * (relanzar es gratis). Claves: ~/.secrets/anthropic.env y ~/.secrets/openrouter.env.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { loadLocalSecrets } from "../local-secrets";
import { createSimulationRunTurn } from "@/lib/setter/engine/simulation";
import { createAnthropicLlm } from "@/lib/setter/adapters/anthropic-llm";
import { createOpenRouterLlm, type OpenRouterUsage } from "@/lib/setter/adapters/openrouter-llm";
import { LlmTransientError, type LlmPort } from "@/lib/setter/ports/llm";
import type { ThreadMessage } from "@/lib/setter/thread";
import type { ConversationState, LlmUsage } from "@/lib/setter/core/types";
import { TERMINAL_ACTIONS } from "@/lib/setter/eval/types";

// ─── Configuración ───────────────────────────────────────────────────────────

export const CONFIGS: Record<string, { orchestrator: string; writer: string }> = {
  actual: { orchestrator: "claude-opus-5-5", writer: "claude-sonnet-5-5" },
  "ds-pro-flash": { orchestrator: "deepseek/deepseek-v4-pro-0813", writer: "deepseek/deepseek-v4.1-flash-1017" },
  "ds-flash": { orchestrator: "deepseek/deepseek-v4.1-flash-1017", writer: "deepseek/deepseek-v4.1-flash-1017" },
  "sonnet-haiku": { orchestrator: "claude-sonnet-5-5", writer: "claude-haiku-5-5" },
  haiku: { orchestrator: "claude-haiku-5-5", writer: "claude-haiku-5-5" },
};

/** USD por millón de tokens (Anthropic). La escritura de caché es la de 1 h (2 x entrada), como el arnés. */
const CLAUDE_PRICES: Record<string, { in: number; out: number; cacheRead: number; cacheWrite: number }> = {
  "claude-opus-5-5": { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 8 },
  "claude-sonnet-5-5": { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 4 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.2 },
};

const WS = path.resolve(__dirname, "../../../../../..");
const HARNESS_DIRS: Record<string, string> = {
  nahummelgar: path.join(WS, "Nahum Melgar/06-instagram/setter/harness"),
  eva: path.join(WS, "Eva/setter/harness"),
};
const OWNER: Record<string, string> = { nahummelgar: "Nahum", eva: "Eva" };

/** Martes 15/12/2026, 18:00 en Madrid: dentro de horario y día laborable. */
const BASE_NOW = Date.parse("2026-12-15T17:00:00Z");
const MIN = 60_000;

// ─── Tipos ───────────────────────────────────────────────────────────────────

export const AvatarSchema = z.object({
  id: z.string(),
  client: z.enum(["nahummelgar", "eva"]),
  categoria: z.string(),
  origin: z.string().nullable(),
  opening: z.string().nullable(),
  participantUsername: z.string(),
  perfil: z.record(z.string(), z.unknown()),
  comportamiento: z.string(),
  resultadoIdeal: z.string(),
  maxMensajes: z.number().int().min(1).max(12),
});
export type Avatar = z.infer<typeof AvatarSchema>;

export interface LedgerEntry {
  agent: string;
  model: string;
  provider?: string;
  ok: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  latencyMs: number;
  error?: string;
}

export interface BenchTurn {
  i: number;
  lead: string;
  action: string | null;
  phase: string;
  score: number | null;
  bubbles: string[];
  violations: string[];
  overrides: string[];
  error: string | null;
  latencyMs: number;
}

export interface BenchRun {
  config: string;
  models: { orchestrator: string; writer: string };
  avatar: string;
  client: string;
  simulator: string;
  transcript: Array<{ from: "owner" | "lead" | "bot"; text: string; turn: number | null }>;
  turns: BenchTurn[];
  end: string;
  ledger: LedgerEntry[];
  costUsd: number;
  simulatorCostUsd: number;
  finishedAt: string;
}

// ─── LLM ─────────────────────────────────────────────────────────────────────

function claudeCost(u: LlmUsage): number {
  const p = CLAUDE_PRICES[u.model];
  if (!p) return 0;
  return (u.inputTokens * p.in + u.outputTokens * p.out + u.cacheReadTokens * p.cacheRead + u.cacheWriteTokens * p.cacheWrite) / 1e6;
}

function toEntry(u: OpenRouterUsage, ok: boolean, error?: unknown): LedgerEntry {
  return {
    agent: u.agent,
    model: u.model,
    provider: u.provider ?? (u.model.startsWith("claude-") ? "anthropic" : undefined),
    ok,
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    cacheReadTokens: u.cacheReadTokens,
    cacheWriteTokens: u.cacheWriteTokens,
    costUsd: u.costUsd ?? claudeCost(u),
    latencyMs: u.latencyMs,
    ...(error ? { error: String((error as Error)?.message ?? error).slice(0, 300) } : {}),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let anthropicPort: LlmPort | null = null;
let openrouterPort: LlmPort | null = null;
function portFor(model: string): LlmPort {
  if (model.startsWith("claude-")) {
    anthropicPort ??= createAnthropicLlm();
    return anthropicPort;
  }
  if (!openrouterPort) {
    const key = process.env.OPENROUTER_API_KEY;
    if (!key) throw new Error("Falta OPENROUTER_API_KEY (~/.secrets/openrouter.env).");
    openrouterPort = createOpenRouterLlm({ apiKey: key });
  }
  return openrouterPort;
}

/** Puerto que fuerza el modelo de cada papel, reintenta los fallos transitorios y apunta cada llamada. */
function benchLlm(pick: (agent: string) => string, ledger: LedgerEntry[]): LlmPort {
  return {
    async parse(req) {
      const model = pick(req.agent);
      const port = portFor(model);
      for (let attempt = 0; ; attempt += 1) {
        try {
          const res = await port.parse({ ...req, model });
          ledger.push(toEntry(res.usage as OpenRouterUsage, true));
          return res;
        } catch (e) {
          const usage = (e as { usage?: OpenRouterUsage }).usage;
          if (e instanceof LlmTransientError && attempt < 6) {
            // 429 de cuentas nuevas en OpenRouter: la ventana es de un minuto.
            await sleep(e.retryAfterMs ?? (e.status === 429 ? 20_000 : 3000) * (attempt + 1));
            continue;
          }
          ledger.push(
            usage
              ? toEntry(usage, false, e)
              : { agent: req.agent, model, ok: false, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, latencyMs: 0, error: String((e as Error)?.message ?? e).slice(0, 300) }
          );
          throw e;
        }
      }
    },
  };
}

// ─── Lead simulado ───────────────────────────────────────────────────────────

const LeadTurnSchema = z.object({
  mensaje: z.string().describe("El siguiente mensaje de la persona, tal cual lo escribiría. Vacío si deja de contestar."),
  deja_de_contestar: z.boolean().describe("true si la persona ya no contestaría más."),
});

function simulatorSystem(a: Avatar): string {
  const owner = OWNER[a.client];
  return [
    `Eres un actor de pruebas. Interpretas a una persona que escribe por mensaje directo de Instagram a la cuenta de ${owner}. Del otro lado contesta ${owner} (o su equipo).`,
    `## Tu personaje\n${JSON.stringify(a.perfil, null, 2)}`,
    `## Cómo se comporta\n${a.comportamiento}`,
    [
      "## Reglas",
      "- Escribe SOLO el siguiente mensaje de tu personaje, como lo teclearía en el móvil: su longitud, su ortografía, sus emojis, su variante del español.",
      "- Reacciona a lo último que te han escrito. No seas servicial ni hables como un asistente. No cuentes de golpe toda tu ficha: suelta la información como lo haría una persona real, sobre todo si te preguntan.",
      "- Sé coherente con lo que ya has dicho. Si te presionan, te mienten o te tratan como a un número, reacciona como lo haría tu personaje.",
      "- Si te mandan un enlace para reservar o comprar y tu personaje aceptaría, di que ya lo has hecho (con un día y hora creíbles si es una llamada).",
      "- Nunca digas que esto es una prueba ni menciones la ficha, a la IA o al actor.",
      "- Pon deja_de_contestar=true y el mensaje vacío cuando tu personaje ya no contestaría: se ha despedido, ya ha reservado o comprado y no queda nada que decir, se ha cansado o se ha sentido presionado.",
    ].join("\n"),
  ].join("\n\n");
}

function simulatorUser(a: Avatar, transcript: BenchRun["transcript"], n: number): string {
  const owner = OWNER[a.client];
  const lines = transcript.map((m) => `${m.from === "lead" ? "Tú" : owner}: ${m.text}`);
  return [
    lines.length ? `## Conversación hasta ahora\n${lines.join("\n")}` : "## Conversación hasta ahora\n(aún no hay mensajes: tú escribes primero)",
    `Es tu mensaje número ${n} de un máximo de ${a.maxMensajes}. Escribe tu siguiente mensaje.`,
  ].join("\n\n");
}

// ─── Una conversación ────────────────────────────────────────────────────────

async function runOne(configId: string, a: Avatar, simulator: string): Promise<BenchRun> {
  const models = CONFIGS[configId];
  const ledger: LedgerEntry[] = [];
  const simLedger: LedgerEntry[] = [];
  const llm = benchLlm((agent) => (agent === "orchestrator" ? models.orchestrator : models.writer), ledger);
  const simLlm = benchLlm(() => simulator, simLedger);
  const runTurn = createSimulationRunTurn(HARNESS_DIRS[a.client], { llm });

  let clock = BASE_NOW;
  let seq = 0;
  const at = (min: number) => new Date((clock += min * MIN));
  const thread: ThreadMessage[] = [];
  const transcript: BenchRun["transcript"] = [];
  const turns: BenchTurn[] = [];
  let previousState: ConversationState | null = null;
  let end = "max_mensajes";

  if (a.opening) {
    const text = a.opening.replace(/\{username\}/g, a.participantUsername);
    thread.push({ id: `sim${seq++}`, direction: "outgoing", text, createdAt: at(0), sentVia: "campaign", hasAttachments: false });
    transcript.push({ from: "owner", text, turn: null });
  }

  for (let i = 1; i <= a.maxMensajes; i += 1) {
    const sim = await simLlm.parse({
      agent: "simulator",
      model: simulator,
      effort: "low",
      maxTokens: 1500,
      system: [{ text: simulatorSystem(a) }],
      messages: [{ role: "user", content: simulatorUser(a, transcript, i) }],
      schema: LeadTurnSchema,
      schemaName: "lead_turn",
    });
    const leadText = sim.parsed.mensaje.trim();
    if (sim.parsed.deja_de_contestar || !leadText) {
      end = "el lead deja de contestar";
      break;
    }
    const triggerMessageId = `sim${seq++}`;
    thread.push({ id: triggerMessageId, direction: "incoming", text: leadText, createdAt: at(3), sentVia: null, hasAttachments: false });
    transcript.push({ from: "lead", text: leadText, turn: i });

    const started = Date.now();
    let turn: BenchTurn;
    try {
      const out = await runTurn({
        conversationId: `${configId}__${a.id}`,
        threadSnapshot: thread.map((m) => ({ ...m })),
        triggerMessageId,
        mode: "SHADOW",
        now: at(1),
        origin: a.origin,
        participantUsername: a.participantUsername,
        previousState,
      });
      previousState = out.stateAfter ?? previousState;
      turn = {
        i,
        lead: leadText,
        action: out.decision?.nextAction ?? null,
        phase: out.phase,
        score: out.score,
        bubbles: out.bubbles,
        violations: (out.validation?.violations ?? []).map((v) => `${v.severity}:${v.code}`),
        overrides: out.overrides.map((o) => o.code),
        error: out.error ?? null,
        latencyMs: Date.now() - started,
      };
    } catch (e) {
      turn = { i, lead: leadText, action: null, phase: "?", score: null, bubbles: [], violations: [], overrides: [], error: String((e as Error)?.message ?? e), latencyMs: Date.now() - started };
    }
    turns.push(turn);
    for (const b of turn.bubbles) {
      thread.push({ id: `sim${seq++}`, direction: "outgoing", text: b, createdAt: at(0.3), sentVia: "setter", hasAttachments: false });
      transcript.push({ from: "bot", text: b, turn: i });
    }
    if (turn.error) {
      end = `error: ${turn.error}`;
      break;
    }
    if (turn.action && (TERMINAL_ACTIONS as readonly string[]).includes(turn.action)) {
      end = `fin del setter: ${turn.action}`;
      break;
    }
  }

  const sum = (l: LedgerEntry[]) => l.reduce((s, e) => s + e.costUsd, 0);
  return {
    config: configId,
    models,
    avatar: a.id,
    client: a.client,
    simulator,
    transcript,
    turns,
    end,
    ledger,
    costUsd: sum(ledger),
    simulatorCostUsd: sum(simLedger),
    finishedAt: new Date().toISOString(),
  };
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  loadLocalSecrets("anthropic", "openrouter");
  const dir = arg("dir");
  if (!dir) throw new Error("Falta --dir <carpeta del banco>");
  const avatars = z.array(AvatarSchema).parse(JSON.parse(readFileSync(path.join(dir, "avatares.json"), "utf8")));
  const configs = (arg("configs") ?? Object.keys(CONFIGS).join(",")).split(",").map((s) => s.trim());
  for (const c of configs) if (!CONFIGS[c]) throw new Error(`Configuración desconocida: ${c}`);
  const solo = arg("solo");
  const simulator = arg("simulador") ?? "openai/gpt-6.2-sol";
  const concurrency = Number(arg("concurrencia") ?? 6);

  const jobs: Array<{ c: string; a: Avatar; file: string }> = [];
  for (const a of avatars) {
    if (solo && !a.id.includes(solo)) continue;
    for (const c of configs) {
      const file = path.join(dir, "runs", c, `${a.id}.json`);
      if (!existsSync(file)) jobs.push({ c, a, file });
    }
  }
  console.log(`${jobs.length} conversaciones por hacer (simulador: ${simulator}, concurrencia ${concurrency}).`);

  let done = 0;
  let spent = 0;
  const worker = async () => {
    for (;;) {
      const job = jobs.shift();
      if (!job) return;
      try {
        const run = await runOne(job.c, job.a, simulator);
        mkdirSync(path.dirname(job.file), { recursive: true });
        writeFileSync(job.file, JSON.stringify(run, null, 2));
        spent += run.costUsd + run.simulatorCostUsd;
        done += 1;
        console.log(`[${done}] ${job.c} · ${job.a.id}: ${run.turns.length} turnos, ${run.end}, $${run.costUsd.toFixed(4)} (+sim $${run.simulatorCostUsd.toFixed(4)}) · total $${spent.toFixed(3)}`);
      } catch (e) {
        console.error(`FALLO ${job.c} · ${job.a.id}: ${(e as Error)?.message ?? e}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  console.log(`Hecho. Gastado en esta tanda: $${spent.toFixed(3)}`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
