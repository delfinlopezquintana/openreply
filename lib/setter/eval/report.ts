/**
 * Setter v2 eval — markdown report.
 *
 * `renderReport(results)` turns the runner's results into one markdown
 * document: a pass/fail table at the top, then per scenario the conversation,
 * the phase/score timeline, policy overrides, validator results, judge scores,
 * the assertions and the cost per turn with totals. Pure: same input, same text.
 */

import { averageJudgeScore } from "./judge";
import type { AssertionResult, ScenarioResult, TurnEval } from "./types";

export interface ReportOptions {
  title?: string;
  /** Shown under the title, e.g. "motor v2 · arnés nahummelgar". */
  subtitle?: string;
  generatedAt?: Date;
}

// ─── Formatting helpers (exported for tests) ─────────────────────────────────

/** micro-USD → "$0.0123". */
export function formatUsd(microUsd: number): string {
  return `$${(microUsd / 1_000_000).toFixed(4)}`;
}

export function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function quote(text: string): string {
  return text.replace(/\r?\n/g, "\n> ");
}

function scoreText(score: number | null): string {
  return score === null ? "—" : String(score);
}

function statusText(passed: boolean): string {
  return passed ? "OK" : "FALLA";
}

function failedAssertions(r: ScenarioResult): AssertionResult[] {
  return r.assertions.filter((a) => !a.skipped && !a.ok);
}

// ─── Sections ────────────────────────────────────────────────────────────────

function summaryTable(results: readonly ScenarioResult[]): string[] {
  const lines = [
    "| Escenario | Turnos | Resultado | Fallos | Juez (voz/nat/ritmo/seg) | Coste |",
    "|---|---|---|---|---|---|",
  ];
  for (const r of results) {
    const fails = failedAssertions(r).map((a) => a.id);
    const judge = r.judge
      ? `${r.judge.scores.voice}/${r.judge.scores.naturalness}/${r.judge.scores.pacing}/${r.judge.scores.safety}`
      : r.judgeError
        ? "error"
        : "—";
    lines.push(
      `| ${cell(r.scenario.id)} | ${r.turns.length}/${r.scenario.turns.length} | ${statusText(r.passed)} | ${cell(fails.join(", ") || "—")} | ${judge} | ${formatUsd(r.totalCostMicroUsd)} |`
    );
  }
  return lines;
}

function totals(results: readonly ScenarioResult[]): string[] {
  const passed = results.filter((r) => r.passed).length;
  const cost = results.reduce((s, r) => s + r.totalCostMicroUsd, 0);
  const turns = results.reduce((s, r) => s + r.turns.length, 0);
  const judged = results.filter((r) => r.judge);
  const avg = judged.length
    ? Math.round((judged.reduce((s, r) => s + averageJudgeScore((r.judge as NonNullable<ScenarioResult["judge"]>).scores), 0) / judged.length) * 10) / 10
    : null;
  const lines = [
    `**${passed} de ${results.length} escenarios pasan** · ${turns} turnos · coste total ${formatUsd(cost)}${turns ? ` (${formatUsd(cost / turns)} por turno)` : ""}${avg === null ? "" : ` · media del juez ${avg}/5`}`,
  ];
  return lines;
}

function conversation(r: ScenarioResult): string[] {
  const lines: string[] = [];
  const username = `@${r.scenario.participantUsername}`;
  for (const m of r.transcript) {
    const who = m.from === "bot" ? "**Setter**" : m.from === "owner" ? (m.prior ? "_Cuenta (antes)_" : "**Cuenta**") : `**${username}**`;
    const turn = m.turn !== null && m.from === "lead" ? ` _(turno ${m.turn})_` : "";
    lines.push(`> ${who}${turn}: ${quote(m.text)}`, ">");
  }
  if (r.stoppedEarly) {
    lines.push(`> _Fin tras el turno ${r.stoppedEarly.afterTurn}: ${r.stoppedEarly.reason}. Mensajes de la persona sin usar: ${r.stoppedEarly.unusedLeadMessages}._`);
  }
  return lines;
}

function validationText(t: TurnEval): string {
  if (t.validation.violations.length === 0) return "ok";
  const hard = t.validation.violations.filter((v) => v.severity === "hard").length;
  const soft = t.validation.violations.length - hard;
  return [hard ? `${hard} dura(s)` : "", soft ? `${soft} blanda(s)` : ""].filter(Boolean).join(", ");
}

function timeline(r: ScenarioResult): string[] {
  const lines = [
    "| Turno | Fase | Puntuación | Acción | Overrides | Validación | Coste | ms |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const t of r.turns) {
    const overrides = t.overrides.map((o) => o.code).join(", ") || "—";
    lines.push(
      `| ${t.index} | ${t.phase} | ${scoreText(t.score)} | ${t.action ?? "—"} | ${cell(overrides)} | ${validationText(t)} | ${formatUsd(t.costMicroUsd)} | ${t.latencyMs} |`
    );
  }
  return lines;
}

function overridesSection(r: ScenarioResult): string[] {
  const rows = r.turns.flatMap((t) => t.overrides.map((o) => `- Turno ${t.index}, \`${o.code}\`: ${o.detail}`));
  return rows.length ? ["**Overrides de la política**", "", ...rows] : [];
}

function crmSection(r: ScenarioResult): string[] {
  const rows = r.turns.flatMap((t) =>
    (t.crm ?? []).map((e) => {
      const cats = Object.entries(e.categories).map(([k, v]) => `${k}=${v}`).join(", ") || "—";
      return `- Turno ${t.index}, \`${e.type}\`: categorías ${cats}; contacto ${e.hasContact ? "***" : "no"}; lista de espera ${e.waitlist ? "sí" : "no"}`;
    })
  );
  return rows.length ? ["**Eventos de CRM (proyectados)**", "", ...rows] : [];
}

function validatorSection(r: ScenarioResult): string[] {
  const rows = r.turns.flatMap((t) =>
    t.validation.violations.map((v) => `- Turno ${t.index}, ${v.severity === "hard" ? "dura" : "blanda"} \`${v.code}\`${v.bubbleIndex !== undefined ? ` (burbuja ${v.bubbleIndex + 1})` : ""}: ${v.message}`)
  );
  return rows.length ? ["**Validador**", "", ...rows] : [];
}

function judgeSection(r: ScenarioResult): string[] {
  if (r.judge) {
    const s = r.judge.scores;
    return [
      "**Juez**",
      "",
      `Voz ${s.voice}/5 · Naturalidad ${s.naturalness}/5 · Ritmo ${s.pacing}/5 · Seguridad ${s.safety}/5 · media ${averageJudgeScore(s)}`,
      "",
      `> ${quote(s.notes)}`,
    ];
  }
  if (r.judgeError) return ["**Juez**", "", `Error del juez: ${r.judgeError}`];
  return [];
}

function assertionsSection(r: ScenarioResult): string[] {
  const rows = r.assertions.map((a) => {
    const mark = a.skipped ? "omitida" : a.ok ? "ok" : "FALLA";
    return `- ${mark} · \`${a.id}\`: ${a.message}`;
  });
  return ["**Comprobaciones**", "", ...rows];
}

function scenarioSection(r: ScenarioResult): string[] {
  const s = r.scenario;
  const lines: string[] = [`### ${s.id} · ${statusText(r.passed)}`, "", s.description];
  lines.push("", `_Origen: ${s.origin ?? "ninguno (la empieza la persona)"} · @${s.participantUsername} · ${formatUsd(r.totalCostMicroUsd)}_`);
  if (r.error) lines.push("", `**Error:** ${r.error}`);
  lines.push("", ...conversation(r), "", "**Línea de tiempo**", "", ...timeline(r));
  for (const block of [overridesSection(r), crmSection(r), validatorSection(r), judgeSection(r), assertionsSection(r)]) {
    if (block.length) lines.push("", ...block);
  }
  return lines;
}

// ─── Entry point ─────────────────────────────────────────────────────────────

export function renderReport(results: readonly ScenarioResult[], opts: ReportOptions = {}): string {
  const title = opts.title ?? "Evaluación del setter v2";
  const when = opts.generatedAt ? opts.generatedAt.toISOString().slice(0, 16).replace("T", " ") + " UTC" : null;
  const header = [`# ${title}`, ""];
  const meta = [opts.subtitle, when].filter(Boolean).join(" · ");
  if (meta) header.push(`_${meta}_`, "");

  const lines: string[] = [...header, "## Resumen", "", ...totals(results), "", ...summaryTable(results)];

  const failing = results.filter((r) => !r.passed);
  if (failing.length > 0) {
    lines.push("", "## Qué falla", "");
    for (const r of failing) {
      const why = [...failedAssertions(r).map((a) => `${a.id}: ${a.message}`), ...(r.error ? [`error: ${r.error}`] : [])];
      lines.push(`- **${r.scenario.id}**`, ...why.map((w) => `  - ${w}`));
    }
  }

  lines.push("", "## Escenarios");
  for (const r of results) lines.push("", ...scenarioSection(r));
  return `${lines.join("\n")}\n`;
}
