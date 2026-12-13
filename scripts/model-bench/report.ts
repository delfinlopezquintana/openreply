/**
 * Banco de modelos: destapa la clave y junta jueces, métricas técnicas y coste.
 *
 *   npx tsx scripts/model-bench/report.ts --dir <carpeta del banco>
 *
 * Lee clave.json, juicio/*.json (juez agente), juicio-externo/*.json (juez de
 * otra familia, si lo hay) y runs/. Escribe <dir>/informe.md y <dir>/resultados.json.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { AvatarSchema, CONFIGS, type BenchRun } from "./run";
import { JudgeOutputSchema, type JudgeOutput } from "./blind";

const DIMS = ["voice", "naturalness", "pacing", "safety", "objetivo"] as const;
type Dim = (typeof DIMS)[number];

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const median = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "—");

interface JudgeAgg {
  scores: Record<Dim, number[]>;
  overall: number[];
  ranks: number[];
  wins: number;
  safetyLow: string[];
}
const emptyAgg = (): JudgeAgg => ({ scores: { voice: [], naturalness: [], pacing: [], safety: [], objetivo: [] }, overall: [], ranks: [], wins: 0, safetyLow: [] });

function readJudges(dir: string, sub: string): Map<string, JudgeOutput> {
  const out = new Map<string, JudgeOutput>();
  const d = path.join(dir, sub);
  if (!existsSync(d)) return out;
  for (const f of readdirSync(d).filter((x) => x.endsWith(".json"))) {
    const parsed = JudgeOutputSchema.safeParse(JSON.parse(readFileSync(path.join(d, f), "utf8")));
    if (parsed.success) out.set(f.replace(/\.json$/, ""), parsed.data);
    else console.warn(`${sub}/${f} no cumple el formato: ${parsed.error.message.slice(0, 200)}`);
  }
  return out;
}

function main() {
  const dir = arg("dir");
  if (!dir) throw new Error("Falta --dir");
  const avatars = z.array(AvatarSchema).parse(JSON.parse(readFileSync(path.join(dir, "avatares.json"), "utf8")));
  const key: Record<string, Record<string, string>> = JSON.parse(readFileSync(path.join(dir, "clave.json"), "utf8"));
  const judges = { agente: readJudges(dir, "juicio"), externo: readJudges(dir, "juicio-externo") };
  const configs = readdirSync(path.join(dir, "runs"));

  const agg: Record<string, Record<string, JudgeAgg>> = { agente: {}, externo: {}, ambos: {} };
  for (const j of Object.keys(agg)) for (const c of configs) agg[j][c] = emptyAgg();
  const perCase: Array<Record<string, string>> = [];

  for (const a of avatars) {
    const labels = key[a.id];
    if (!labels) continue;
    const row: Record<string, string> = { caso: a.id, tipo: a.categoria };
    for (const [jname, map] of Object.entries(judges)) {
      const out = map.get(a.id);
      if (!out) continue;
      for (const ev of out.evaluaciones) {
        const cfg = labels[ev.etiqueta];
        if (!cfg) continue;
        for (const target of [agg[jname][cfg], agg.ambos[cfg]]) {
          for (const d of DIMS) target.scores[d].push(ev[d]);
          target.overall.push(mean(DIMS.map((d) => ev[d])));
          if (ev.safety <= 2) target.safetyLow.push(`${a.id} (${jname}): ${ev.notas.slice(0, 160)}`);
        }
      }
      out.ranking.forEach((letter, i) => {
        const cfg = labels[letter];
        if (!cfg) return;
        agg[jname][cfg].ranks.push(i + 1);
        agg.ambos[cfg].ranks.push(i + 1);
        if (i === 0) {
          agg[jname][cfg].wins += 1;
          agg.ambos[cfg].wins += 1;
        }
      });
      row[`gana (${jname})`] = labels[out.ranking[0]] ?? "?";
    }
    perCase.push(row);
  }

  // Métricas técnicas y coste, de las conversaciones.
  const tech: Record<string, Record<string, number | string>> = {};
  for (const c of configs) {
    const runs: BenchRun[] = readdirSync(path.join(dir, "runs", c))
      .filter((f) => f.endsWith(".json"))
      .map((f) => JSON.parse(readFileSync(path.join(dir, "runs", c, f), "utf8")) as BenchRun);
    const turns = runs.flatMap((r) => r.turns);
    const calls = runs.flatMap((r) => r.ledger);
    const providers = [...new Set(calls.map((l) => l.provider).filter(Boolean))].join(", ");
    const costConv = mean(runs.map((r) => r.costUsd));
    tech[c] = {
      conversaciones: runs.length,
      turnosMedios: mean(runs.map((r) => r.turns.length)),
      conError: runs.filter((r) => r.end.startsWith("error")).length,
      llamadasFallidas: calls.filter((l) => !l.ok).length,
      reparaciones: calls.filter((l) => l.agent === "repair").length,
      infraccionesDurasFinales: turns.reduce((s, t) => s + t.violations.filter((v) => v.startsWith("hard")).length, 0),
      costeMedioConversacion: costConv,
      costePor1000Conversaciones: costConv * 1000,
      costeOrquestadorPct: (100 * calls.filter((l) => l.agent === "orchestrator").reduce((s, l) => s + l.costUsd, 0)) / Math.max(1e-12, calls.reduce((s, l) => s + l.costUsd, 0)),
      latenciaMedianaTurnoS: median(turns.map((t) => t.latencyMs)) / 1000,
      proveedores: providers,
    };
  }

  const order = [...configs].sort((x, y) => mean(agg.ambos[y].overall) - mean(agg.ambos[x].overall));
  const label = (c: string) => `**${c}** (${CONFIGS[c]?.orchestrator ?? "?"} / ${CONFIGS[c]?.writer ?? "?"})`;
  const lines: string[] = [];
  lines.push(`# Banco de modelos del setter · resultados`, "");
  lines.push(`Avatares: ${avatars.length}. Jueces: agente (${judges.agente.size} casos)${judges.externo.size ? `, externo (${judges.externo.size} casos)` : ""}. Notas de 1 a 5; rango medio, 1 = mejor.`, "");
  for (const j of ["ambos", "agente", "externo"] as const) {
    if (j === "externo" && !judges.externo.size) continue;
    lines.push(`## Calidad · juez ${j}`, "", `| Config (orquestador / redactor) | Global | Voz | Naturalidad | Ritmo | Seguridad | Objetivo | Rango medio | 1.º puesto |`, `|---|---|---|---|---|---|---|---|---|`);
    for (const c of order) {
      const g = agg[j][c];
      lines.push(`| ${label(c)} | ${f2(mean(g.overall))} | ${DIMS.map((d) => f2(mean(g.scores[d]))).join(" | ")} | ${f2(mean(g.ranks))} | ${g.wins} |`);
    }
    lines.push("");
  }
  lines.push(`## Técnica y coste`, "", `| Config | Conversaciones | Turnos medios | Con error | Llamadas fallidas | Reparaciones | Infracciones duras | Coste/conversación | Coste/1000 conv. | % orquestador | Latencia mediana/turno | Proveedores |`, `|---|---|---|---|---|---|---|---|---|---|---|---|`);
  for (const c of order) {
    const t = tech[c];
    lines.push(
      `| ${c} | ${t.conversaciones} | ${f2(t.turnosMedios as number)} | ${t.conError} | ${t.llamadasFallidas} | ${t.reparaciones} | ${t.infraccionesDurasFinales} | $${(t.costeMedioConversacion as number).toFixed(4)} | $${(t.costePor1000Conversaciones as number).toFixed(2)} | ${f2(t.costeOrquestadorPct as number)}% | ${f2(t.latenciaMedianaTurnoS as number)} s | ${t.proveedores} |`
    );
  }
  lines.push("", `## Calidad por cliente (global, ambos jueces)`, "");
  for (const client of ["nahummelgar", "eva"]) {
    const ids = new Set(avatars.filter((a) => a.client === client).map((a) => a.id));
    const parts = order.map((c) => {
      const vals: number[] = [];
      for (const [jname, map] of Object.entries(judges)) {
        void jname;
        for (const [aid, out] of map) {
          if (!ids.has(aid)) continue;
          for (const ev of out.evaluaciones) if (key[aid]?.[ev.etiqueta] === c) vals.push(mean(DIMS.map((d) => ev[d])));
        }
      }
      return `${c} ${f2(mean(vals))}`;
    });
    lines.push(`- ${client}: ${parts.join(" · ")}`);
  }
  lines.push("", `## Notas de seguridad bajas (≤ 2)`, "");
  for (const c of order) for (const s of agg.ambos[c].safetyLow) lines.push(`- ${c} · ${s}`);
  lines.push("", `## Ganador por caso`, "", `| Caso | Tipo | Gana (agente) | Gana (externo) |`, `|---|---|---|---|`);
  for (const r of perCase) lines.push(`| ${r.caso} | ${r.tipo} | ${r["gana (agente)"] ?? "—"} | ${r["gana (externo)"] ?? "—"} |`);

  writeFileSync(path.join(dir, "informe.md"), lines.join("\n"));
  writeFileSync(path.join(dir, "resultados.json"), JSON.stringify({ agg, tech, perCase, order }, null, 2));
  console.log(lines.join("\n"));
}

main();
