/**
 * Setter v2 eval — shadow-mode comparison (pure part).
 *
 * In SHADOW mode the legacy engine answers and v2 runs on the side, logging a
 * `SetterTurn` (mode SHADOW). This module pairs each v2 turn with the legacy
 * decision logged for the same conversation at about the same time
 * (`SetterEvent` REPLY_SENT / DRAFT / HANDOFF / CLOSED) and builds the report:
 * agreement matrix of actions, side-by-side bubbles, overrides, validator
 * failures, cost and latency. The IO (read-only Prisma queries) is in
 * scripts/setter-shadow-report.ts.
 */

import { z } from "zod";
import { NEXT_ACTIONS, type NextAction } from "../core/types";
import { cell, formatUsd } from "./report";

// ─── Legacy side ─────────────────────────────────────────────────────────────

export const LEGACY_ACTIONS = ["seguir", "pedir_hueco", "pasar_a_humano", "no_contestar", "cerrar"] as const;
export type LegacyAction = (typeof LEGACY_ACTIONS)[number];

/** Which v2 actions count as "the same decision" as each legacy action. */
const AGREEMENT: Record<LegacyAction, readonly NextAction[]> = {
  seguir: ["REPLY", "OFFER_BOOKING", "SEND_BOOKING_LINK", "PROPOSE_SLOTS", "SCHEDULE_FOLLOWUP"],
  pedir_hueco: ["REQUEST_SLOT"],
  pasar_a_humano: ["HANDOFF"],
  no_contestar: ["NO_REPLY"],
  cerrar: ["CLOSE"],
};

export function actionsAgree(legacy: LegacyAction, v2: NextAction): boolean {
  return AGREEMENT[legacy].includes(v2);
}

export interface LegacyEventRow {
  id: string;
  conversationId: string | null;
  kind: string;
  detail: unknown;
  createdAt: Date;
}

export interface LegacyDecision {
  eventId: string;
  conversationId: string;
  at: Date;
  kind: string;
  action: LegacyAction;
  bubbles: string[];
  phase: string | null;
  program: string | null;
  reason: string | null;
}

const LegacyDetailSchema = z
  .object({
    accion: z.string().optional(),
    mensajes: z.array(z.string()).optional(),
    fase: z.string().optional(),
    programa: z.string().optional(),
    motivo: z.string().optional(),
    reason: z.string().optional(),
  })
  .passthrough();

function isLegacyAction(v: string | undefined): v is LegacyAction {
  return v !== undefined && (LEGACY_ACTIONS as readonly string[]).includes(v);
}

/** The legacy decision a SetterEvent row records, or null for rows that are not decisions (SKIP, ERROR, REMINDER…). */
export function legacyDecisionOf(row: LegacyEventRow): LegacyDecision | null {
  if (!row.conversationId) return null;
  const detail = LegacyDetailSchema.safeParse(row.detail ?? {});
  const d = detail.success ? detail.data : {};
  let action: LegacyAction | null = null;
  if (row.kind === "REPLY_SENT" || row.kind === "DRAFT") action = isLegacyAction(d.accion) ? d.accion : null;
  else if (row.kind === "HANDOFF") action = "pasar_a_humano";
  else if (row.kind === "CLOSED") action = "cerrar";
  if (!action) return null;
  return {
    eventId: row.id,
    conversationId: row.conversationId,
    at: row.createdAt,
    kind: row.kind,
    action,
    bubbles: d.mensajes ?? [],
    phase: d.fase ?? null,
    program: d.programa ?? null,
    reason: d.motivo ?? d.reason ?? null,
  };
}

// ─── v2 side ─────────────────────────────────────────────────────────────────

export interface ShadowTurnRow {
  id: string;
  conversationId: string;
  createdAt: Date;
  phaseBefore: string | null;
  phaseAfter: string | null;
  scoreBefore: number | null;
  scoreAfter: number | null;
  decision: unknown;
  bubbles: string[];
  validation: unknown;
  repaired: boolean;
  outcome: string;
  error: string | null;
  latencyMs: number;
}

export interface UsageRow {
  turnId: string | null;
  agent: string;
  costMicroUsd: number;
  latencyMs: number;
}

const LooseDecisionSchema = z
  .object({
    nextAction: z.string().optional(),
    reason: z.string().optional(),
    overrides: z.array(z.object({ code: z.string(), detail: z.string().optional() }).passthrough()).optional(),
    policyOverrides: z.array(z.object({ code: z.string(), detail: z.string().optional() }).passthrough()).optional(),
  })
  .passthrough();

const LooseValidationSchema = z
  .object({
    ok: z.boolean().optional(),
    violations: z.array(z.object({ code: z.string(), severity: z.string().optional(), message: z.string().optional() }).passthrough()).optional(),
  })
  .passthrough();

export interface ShadowTurn {
  row: ShadowTurnRow;
  nextAction: NextAction | null;
  reason: string | null;
  overrides: Array<{ code: string; detail: string }>;
  violations: Array<{ code: string; severity: string; message: string }>;
  validationOk: boolean;
  costMicroUsd: number;
}

function isNextAction(v: string | undefined): v is NextAction {
  return v !== undefined && (NEXT_ACTIONS as readonly string[]).includes(v);
}

export function parseShadowTurn(row: ShadowTurnRow, costMicroUsd: number): ShadowTurn {
  const decision = LooseDecisionSchema.safeParse(row.decision ?? {});
  const d = decision.success ? decision.data : {};
  const validation = LooseValidationSchema.safeParse(row.validation ?? {});
  const v = validation.success ? validation.data : {};
  const violations = (v.violations ?? []).map((x) => ({ code: x.code, severity: x.severity ?? "hard", message: x.message ?? "" }));
  return {
    row,
    nextAction: isNextAction(d.nextAction) ? d.nextAction : null,
    reason: d.reason ?? null,
    overrides: (d.overrides ?? d.policyOverrides ?? []).map((o) => ({ code: o.code, detail: o.detail ?? "" })),
    violations,
    validationOk: v.ok ?? !violations.some((x) => x.severity === "hard"),
    costMicroUsd,
  };
}

// ─── Pairing and matrix ──────────────────────────────────────────────────────

export interface ShadowPair {
  turn: ShadowTurn;
  legacy: LegacyDecision | null;
}

export interface Pairing {
  pairs: ShadowPair[];
  /** Legacy decisions that no v2 turn matched (v2 did not run, or ran later than the window). */
  unmatchedLegacy: LegacyDecision[];
}

/**
 * Pairs every v2 turn with the closest unused legacy decision of the same
 * conversation within `windowMs`. Greedy by time; a turn may stay unpaired.
 */
export function pairTurns(turns: readonly ShadowTurn[], decisions: readonly LegacyDecision[], windowMs = 20 * 60_000): Pairing {
  const used = new Set<string>();
  const byConversation = new Map<string, LegacyDecision[]>();
  for (const d of decisions) {
    const list = byConversation.get(d.conversationId) ?? [];
    list.push(d);
    byConversation.set(d.conversationId, list);
  }
  const pairs: ShadowPair[] = [];
  const ordered = [...turns].sort((a, b) => a.row.createdAt.getTime() - b.row.createdAt.getTime());
  for (const turn of ordered) {
    let best: LegacyDecision | null = null;
    let bestGap = Number.POSITIVE_INFINITY;
    for (const d of byConversation.get(turn.row.conversationId) ?? []) {
      if (used.has(d.eventId)) continue;
      const gap = Math.abs(d.at.getTime() - turn.row.createdAt.getTime());
      if (gap <= windowMs && gap < bestGap) {
        best = d;
        bestGap = gap;
      }
    }
    if (best) used.add(best.eventId);
    pairs.push({ turn, legacy: best });
  }
  return { pairs, unmatchedLegacy: decisions.filter((d) => !used.has(d.eventId)) };
}

export interface AgreementMatrix {
  rows: readonly LegacyAction[];
  cols: readonly NextAction[];
  /** counts[row][col] */
  counts: number[][];
  total: number;
  agree: number;
}

export function buildMatrix(pairs: readonly ShadowPair[]): AgreementMatrix {
  const counts = LEGACY_ACTIONS.map(() => NEXT_ACTIONS.map(() => 0));
  let total = 0;
  let agree = 0;
  for (const p of pairs) {
    if (!p.legacy || !p.turn.nextAction) continue;
    counts[LEGACY_ACTIONS.indexOf(p.legacy.action)][NEXT_ACTIONS.indexOf(p.turn.nextAction)] += 1;
    total += 1;
    if (actionsAgree(p.legacy.action, p.turn.nextAction)) agree += 1;
  }
  return { rows: LEGACY_ACTIONS, cols: NEXT_ACTIONS, counts, total, agree };
}

// ─── Stats ───────────────────────────────────────────────────────────────────

/** Nearest-rank percentile (p in 0-100) of a list of numbers; 0 for an empty list. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1];
}

function countBy<T>(items: readonly T[], key: (t: T) => string): Array<[string, number]> {
  const m = new Map<string, number>();
  for (const i of items) m.set(key(i), (m.get(key(i)) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

// ─── Report ──────────────────────────────────────────────────────────────────

export interface ShadowReportInput {
  account: string;
  from: Date;
  to: Date;
  turns: ShadowTurn[];
  legacy: LegacyDecision[];
  usages: UsageRow[];
  /** Campaign DMs (DmLog) in the range by status, as context. */
  dmLogByStatus?: Record<string, number>;
  /** How many side-by-side comparisons to print (disagreements first). Default 30. */
  maxComparisons?: number;
  windowMs?: number;
}

function bubblesCell(bubbles: readonly string[]): string {
  return bubbles.length ? cell(bubbles.join(" / ")) : "_(sin mensaje)_";
}

function matrixTable(m: AgreementMatrix): string[] {
  const usedCols = m.cols.filter((_, c) => m.counts.some((row) => row[c] > 0));
  if (m.total === 0) return ["_Sin pares comparables todavía._"];
  const head = `| legacy \\ v2 | ${usedCols.join(" | ")} | total |`;
  const sep = `|---|${usedCols.map(() => "---").join("|")}|---|`;
  const lines = [head, sep];
  m.rows.forEach((rowName, r) => {
    const total = m.counts[r].reduce((a, b) => a + b, 0);
    if (total === 0) return;
    const cells = usedCols.map((col) => {
      const n = m.counts[r][m.cols.indexOf(col)];
      return n === 0 ? "·" : actionsAgree(rowName, col) ? `**${n}**` : String(n);
    });
    lines.push(`| ${rowName} | ${cells.join(" | ")} | ${total} |`);
  });
  return lines;
}

export function renderShadowReport(input: ShadowReportInput): string {
  const { account, from, to, turns, legacy } = input;
  const { pairs, unmatchedLegacy } = pairTurns(turns, legacy, input.windowMs);
  const matrix = buildMatrix(pairs);
  const day = (d: Date) => d.toISOString().slice(0, 10);
  const lines: string[] = [
    `# Informe de shadow · @${account}`,
    "",
    `_${day(from)} a ${day(to)} · ${turns.length} turnos v2 (SHADOW) · ${legacy.length} decisiones del motor antiguo_`,
    "",
    "## Acuerdo de acciones",
    "",
    matrix.total
      ? `Coinciden **${matrix.agree} de ${matrix.total}** (${Math.round((matrix.agree / matrix.total) * 100)} %). En negrita, las casillas que cuentan como acuerdo; «seguir» del motor antiguo equivale a REPLY, OFFER_BOOKING, SEND_BOOKING_LINK, PROPOSE_SLOTS y SCHEDULE_FOLLOWUP.`
      : "Aún no hay pares comparables.",
    "",
    ...matrixTable(matrix),
    "",
    `Turnos v2 sin decisión antigua cercana: ${pairs.filter((p) => !p.legacy).length}. Decisiones antiguas sin turno v2: ${unmatchedLegacy.length}.`,
  ];

  // Cost and latency
  const costs = turns.map((t) => t.costMicroUsd);
  const totalCost = costs.reduce((a, b) => a + b, 0);
  const latencies = turns.map((t) => t.row.latencyMs);
  lines.push("", "## Coste y latencia", "");
  lines.push(
    `- Coste de v2: ${formatUsd(totalCost)} en ${turns.length} turnos (${turns.length ? formatUsd(totalCost / turns.length) : "—"} por turno).`,
    `- Latencia de un turno: mediana ${percentile(latencies, 50)} ms, p95 ${percentile(latencies, 95)} ms, máxima ${latencies.length ? Math.max(...latencies) : 0} ms.`
  );
  const byAgent = new Map<string, { cost: number; calls: number }>();
  for (const u of input.usages) {
    const e = byAgent.get(u.agent) ?? { cost: 0, calls: 0 };
    e.cost += u.costMicroUsd;
    e.calls += 1;
    byAgent.set(u.agent, e);
  }
  for (const [agent, e] of [...byAgent.entries()].sort((a, b) => b[1].cost - a[1].cost)) {
    lines.push(`- ${agent}: ${formatUsd(e.cost)} en ${e.calls} llamadas.`);
  }
  if (input.dmLogByStatus && Object.keys(input.dmLogByStatus).length) {
    lines.push(`- DMs de campaña en el periodo (DmLog): ${Object.entries(input.dmLogByStatus).map(([s, n]) => `${s} ${n}`).join(", ")}.`);
  }

  // Overrides, validation, errors
  const withOverrides = turns.filter((t) => t.overrides.length);
  const failed = turns.filter((t) => !t.validationOk);
  const errored = turns.filter((t) => t.row.error);
  lines.push("", "## Política y validador", "");
  lines.push(
    `- Turnos con override de la política: ${withOverrides.length} de ${turns.length}${withOverrides.length ? ` (${countBy(withOverrides.flatMap((t) => t.overrides), (o) => o.code).map(([c, n]) => `${c} ${n}`).join(", ")})` : ""}.`,
    `- Turnos con infracción dura tras el validador: ${failed.length}${failed.length ? ` (${countBy(failed.flatMap((t) => t.violations.filter((v) => v.severity === "hard")), (v) => v.code).map(([c, n]) => `${c} ${n}`).join(", ")})` : ""}.`,
    `- Turnos reparados por el redactor: ${turns.filter((t) => t.row.repaired).length}.`,
    `- Turnos con error: ${errored.length}${errored.length ? ` (${countBy(errored, (t) => (t.row.error ?? "").slice(0, 60)).map(([c, n]) => `${c} ×${n}`).join("; ")})` : ""}.`
  );

  // Side by side
  const max = input.maxComparisons ?? 30;
  const comparable = pairs.filter((p) => p.legacy);
  const disagreements = comparable.filter((p) => p.turn.nextAction === null || !actionsAgree((p.legacy as LegacyDecision).action, p.turn.nextAction));
  const agreements = comparable.filter((p) => !disagreements.includes(p));
  const shown = [...disagreements, ...agreements].slice(0, max);
  lines.push("", "## Mensajes lado a lado", "");
  if (shown.length === 0) lines.push("_Nada que comparar._");
  else {
    lines.push(
      `Primero los desacuerdos (${disagreements.length}), después los acuerdos. Se muestran ${shown.length} de ${comparable.length}.`,
      "",
      "| Conversación | Antiguo | v2 |",
      "|---|---|---|"
    );
    for (const p of shown) {
      const l = p.legacy as LegacyDecision;
      const t = p.turn;
      const legacyCell = `**${l.action}**${l.phase ? ` · ${cell(l.phase)}` : ""}<br>${bubblesCell(l.bubbles)}${l.reason ? `<br>_${cell(l.reason)}_` : ""}`;
      const extras = [
        t.overrides.length ? `overrides: ${t.overrides.map((o) => o.code).join(", ")}` : "",
        t.violations.length ? `validador: ${t.violations.map((v) => `${v.code}${v.severity === "hard" ? "!" : ""}`).join(", ")}` : "",
        t.row.repaired ? "reparado" : "",
      ].filter(Boolean);
      const v2Cell = `**${t.nextAction ?? "?"}** · ${t.row.phaseBefore ?? "—"} → ${t.row.phaseAfter ?? "—"} · puntuación ${t.row.scoreAfter ?? "—"}<br>${bubblesCell(t.row.bubbles)}${extras.length ? `<br>_${cell(extras.join(" · "))}_` : ""}<br>_${formatUsd(t.costMicroUsd)} · ${t.row.latencyMs} ms_`;
      lines.push(`| ${cell(p.turn.row.conversationId)}<br>${p.turn.row.createdAt.toISOString().slice(5, 16).replace("T", " ")} | ${legacyCell} | ${v2Cell} |`);
    }
  }
  return `${lines.join("\n")}\n`;
}
