import { prisma } from "@/lib/db/client";
import { requireScope, type ServiceContext } from "./auth";

/**
 * The AI setter's conversations with their funnel stage and the first time
 * each stage was reached, for a KPI dashboard or a CRM import. Read-only and
 * limited to the key's workspace. What people wrote is never included.
 */

const STAGES = ["OPEN", "LINK_SENT", "SLOT_REQUESTED", "CALL_BOOKED", "HANDED_OFF", "CLOSED"] as const;
type Stage = (typeof STAGES)[number];

export interface SetterConversationRow {
  id: string;
  account: string;
  username: string | null;
  campaignKeywords: string[];
  program: string | null;
  stage: string;
  status: string;
  statusReason: string | null;
  turns: number;
  startedAt: string;
  lastIncomingAt: string | null;
  lastReplyAt: string | null;
  reachedAt: Partial<Record<Stage, string>>;
}

export async function listSetterConversations(
  context: ServiceContext,
  { since, account }: { since?: Date; account?: string } = {}
): Promise<SetterConversationRow[]> {
  requireScope(context, "campaigns:read");
  const accounts = await prisma.instagramAccount.findMany({
    where: { workspaceId: context.workspaceId, ...(account ? { username: account.replace(/^@/, "").toLowerCase() } : {}) },
    select: { id: true, username: true },
  });
  if (!accounts.length) return [];
  const usernames = new Map(accounts.map((a) => [a.id, a.username]));
  const conversations = await prisma.setterConversation.findMany({
    where: { instagramAccountId: { in: [...usernames.keys()] }, ...(since ? { updatedAt: { gte: since } } : {}) },
    orderBy: { createdAt: "desc" },
    take: 5000,
  });
  if (!conversations.length) return [];
  const ids = conversations.map((c) => c.id);
  const [changes, automations] = await Promise.all([
    prisma.setterStageChange.findMany({
      where: { conversationId: { in: ids }, dryRun: false },
      orderBy: { createdAt: "asc" },
      select: { conversationId: true, toStage: true, createdAt: true },
    }),
    prisma.automation.findMany({
      where: { id: { in: [...new Set(conversations.map((c) => c.sourceAutomationId).filter((x): x is string => Boolean(x)))] } },
      select: { id: true, keywords: true },
    }),
  ]);
  const keywords = new Map(automations.map((a) => [a.id, a.keywords]));
  const reached = new Map<string, Partial<Record<Stage, string>>>();
  for (const change of changes) {
    const entry = reached.get(change.conversationId) ?? {};
    const stage = change.toStage as Stage;
    entry[stage] ??= change.createdAt.toISOString();
    reached.set(change.conversationId, entry);
  }
  return conversations.map((c) => ({
    id: c.id,
    account: usernames.get(c.instagramAccountId) ?? "",
    username: c.participantUsername,
    campaignKeywords: c.sourceAutomationId ? keywords.get(c.sourceAutomationId) ?? [] : [],
    program: c.program,
    stage: c.stage,
    status: c.status,
    statusReason: c.statusReason,
    turns: c.turns,
    startedAt: c.createdAt.toISOString(),
    lastIncomingAt: c.lastIncomingAt?.toISOString() ?? null,
    lastReplyAt: c.lastReplyAt?.toISOString() ?? null,
    reachedAt: reached.get(c.id) ?? {},
  }));
}

function csvCell(value: string | number | null | undefined): string {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\n\r;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One row per conversation; a date column per stage (when it first got there). */
export function setterConversationsCsv(rows: SetterConversationRow[]): string {
  const header = [
    "id", "cuenta", "usuario", "palabras_campana", "programa", "etapa", "estado", "motivo", "turnos",
    "empezada", "ultimo_mensaje_persona", "ultima_respuesta",
    ...STAGES.map((s) => `fecha_${s.toLowerCase()}`),
  ];
  const lines = rows.map((r) =>
    [
      r.id, r.account, r.username, r.campaignKeywords.join(" "), r.program, r.stage, r.status, r.statusReason, r.turns,
      r.startedAt, r.lastIncomingAt, r.lastReplyAt,
      ...STAGES.map((s) => r.reachedAt[s] ?? ""),
    ]
      .map(csvCell)
      .join(",")
  );
  return [header.join(","), ...lines].join("\r\n") + "\r\n";
}
