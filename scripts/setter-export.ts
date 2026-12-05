/**
 * Download the AI setter's conversations and funnel stages as CSV, for a KPI
 * dashboard or a CRM import. Reads through the public API with a service key
 * (Integrations page of the dashboard), so it needs no database access.
 *
 *   npx tsx scripts/setter-export.ts [--cuenta <usuario>] [--desde 2026-12-01] [--salida etapas.csv]
 *
 * ~/.secrets/openreply.env must hold OPENREPLY_URL (the web address) and
 * OPENREPLY_SERVICE_KEY (orp_…). Nothing is printed but the row count.
 */
import { writeFileSync } from "node:fs";
import { loadLocalSecrets } from "./local-secrets";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index > -1 ? process.argv[index + 1] : undefined;
}

async function main() {
  loadLocalSecrets("openreply");
  const base = process.env.OPENREPLY_URL?.replace(/\/+$/, "");
  const key = process.env.OPENREPLY_SERVICE_KEY;
  if (!base || !key) throw new Error("Faltan OPENREPLY_URL y OPENREPLY_SERVICE_KEY en ~/.secrets/openreply.env");
  const url = new URL(`${base}/api/v1/setter`);
  url.searchParams.set("formato", "csv");
  const account = arg("cuenta");
  const since = arg("desde");
  if (account) url.searchParams.set("cuenta", account);
  if (since) url.searchParams.set("desde", since);
  const res = await fetch(url, { headers: { Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`La API ha contestado ${res.status}`);
  const csv = await res.text();
  const out = arg("salida") ?? `setter-etapas-${new Date().toISOString().slice(0, 10)}.csv`;
  writeFileSync(out, csv, "utf8");
  console.log(`${Math.max(0, csv.trim().split(/\r?\n/).length - 1)} conversaciones guardadas en ${out}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
