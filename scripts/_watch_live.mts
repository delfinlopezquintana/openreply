async function main() {
  const { prisma } = await import("../lib/db/client");
  const acc = await prisma.instagramAccount.findFirst({ where: { username: { equals: "nahummelgar", mode: "insensitive" } }, select: { id: true } });
  const turns = await prisma.setterTurn.findMany({ where: { instagramAccountId: acc!.id, mode: "LIVE" }, orderBy: { createdAt: "asc" }, select: { createdAt: true, outcome: true, phaseAfter: true, scoreAfter: true, bubbles: true, error: true, decision: true } });
  console.log("LIVE_TURNS", turns.length);
  for (const t of turns.slice(-5)) {
    const d = (t.decision ?? {}) as { nextAction?: string };
    console.log("TURN", t.createdAt.toISOString().slice(11, 16), t.outcome, d.nextAction, t.phaseAfter, t.scoreAfter, JSON.stringify(t.bubbles).slice(0, 220), t.error ?? "");
  }
  process.exit(0);
}
main();
