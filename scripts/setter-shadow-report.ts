/**
 * Shadow report: compares what the legacy setter answered with what setter v2
 * would have answered, for one Instagram account and a date range.
 *
 *   npx tsx scripts/setter-shadow-report.ts --cuenta <usuario> [--desde 2026-12-01] [--hasta 2026-12-15] [--salida informe.md] [--maximo 30]
 *
 * READ-ONLY: it only runs `findFirst`, `findMany` and `groupBy`. It needs
 * DATABASE_URL (from the environment or ~/.secrets/openreply-db.env) and writes
 * nothing to the database. Prints a markdown report: agreement matrix of
 * actions (legacy accion vs v2 nextAction), side-by-side bubbles, policy
 * overrides, validator failures, cost and latency.
 */
import { writeFileSync } from "node:fs";
import { getPrisma } from "@/lib/db/client";
import {
  legacyDecisionOf,
  parseShadowTurn,
  renderShadowReport,
  type LegacyDecision,
  type ShadowTurnRow,
  type UsageRow,
} from "@/lib/setter/eval/shadow";
import { loadLocalSecrets } from "./local-secrets";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index > -1 ? process.argv[index + 1] : undefined;
}

function parseDay(value: string | undefined, fallback: Date): Date {
  if (!value) return fallback;
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
  if (Number.isNaN(d.getTime())) throw new Error(`Fecha no válida: ${value} (usa AAAA-MM-DD)`);
  return d;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const WINDOW_MS = 20 * 60_000;
const DECISION_KINDS = ["REPLY_SENT", "DRAFT", "HANDOFF", "CLOSED"];

async function main() {
  const username = arg("cuenta");
  if (!username) throw new Error("Uso: --cuenta <usuario> [--desde AAAA-MM-DD] [--hasta AAAA-MM-DD] [--salida archivo.md] [--maximo N]");
  loadLocalSecrets("openreply-db");
  const now = new Date();
  const from = parseDay(arg("desde"), new Date(now.getTime() - 7 * 24 * 3600_000));
  const to = parseDay(arg("hasta"), now);
  const prisma = getPrisma();

  const account = await prisma.instagramAccount.findFirst({
    where: { username: { equals: username.replace(/^@/, ""), mode: "insensitive" } },
    select: { id: true, instagramId: true, username: true },
  });
  if (!account) throw new Error(`No hay ninguna cuenta de Instagram «${username}» en la base de datos`);
  // SetterEvent logs the Instagram user id, SetterTurn the account row id: accept both for both.
  const accountIds = [account.id, account.instagramId];

  const turnRows = await prisma.setterTurn.findMany({
    where: { instagramAccountId: { in: accountIds }, mode: "SHADOW", createdAt: { gte: from, lt: to } },
    orderBy: { createdAt: "asc" },
    take: 5000,
  });

  const usages: UsageRow[] = [];
  for (const ids of chunk(turnRows.map((t) => t.id), 1000)) {
    const rows = await prisma.setterLlmUsage.findMany({
      where: { turnId: { in: ids } },
      select: { turnId: true, agent: true, costMicroUsd: true, latencyMs: true },
    });
    usages.push(...rows);
  }
  const costByTurn = new Map<string, number>();
  for (const u of usages) if (u.turnId) costByTurn.set(u.turnId, (costByTurn.get(u.turnId) ?? 0) + u.costMicroUsd);

  const turns = turnRows.map((t) => {
    const row: ShadowTurnRow = {
      id: t.id,
      conversationId: t.conversationId,
      createdAt: t.createdAt,
      phaseBefore: t.phaseBefore,
      phaseAfter: t.phaseAfter,
      scoreBefore: t.scoreBefore,
      scoreAfter: t.scoreAfter,
      decision: t.decision,
      bubbles: t.bubbles,
      validation: t.validation,
      repaired: t.repaired,
      outcome: t.outcome,
      error: t.error,
      latencyMs: t.latencyMs,
    };
    return parseShadowTurn(row, costByTurn.get(t.id) ?? 0);
  });

  const conversationIds = [...new Set(turnRows.map((t) => t.conversationId))];
  const legacy: LegacyDecision[] = [];
  for (const ids of chunk(conversationIds, 500)) {
    const events = await prisma.setterEvent.findMany({
      where: {
        conversationId: { in: ids },
        instagramAccountId: { in: accountIds },
        kind: { in: DECISION_KINDS },
        createdAt: { gte: new Date(from.getTime() - WINDOW_MS), lt: new Date(to.getTime() + WINDOW_MS) },
      },
      orderBy: { createdAt: "asc" },
      select: { id: true, conversationId: true, kind: true, detail: true, createdAt: true },
    });
    for (const e of events) {
      const decision = legacyDecisionOf(e);
      if (decision) legacy.push(decision);
    }
  }

  const dmLogGroups = await prisma.dmLog.groupBy({
    by: ["status"],
    where: { instagramAccountId: account.id, createdAt: { gte: from, lt: to } },
    _count: { _all: true },
  });
  const dmLogByStatus = Object.fromEntries(dmLogGroups.map((g) => [String(g.status), g._count._all]));

  const maxArg = arg("maximo");
  const report = renderShadowReport({
    account: account.username,
    from,
    to,
    turns,
    legacy,
    usages,
    dmLogByStatus,
    maxComparisons: maxArg ? Number(maxArg) : undefined,
    windowMs: WINDOW_MS,
  });
  console.log(report);
  const out = arg("salida");
  if (out) {
    writeFileSync(out, report, "utf8");
    console.error(`Guardado en ${out}`);
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    // The pool keeps the process alive; end it explicitly (it may never have been opened).
    try {
      await getPrisma().$disconnect();
    } catch {
      /* no connection to close */
    }
  });
