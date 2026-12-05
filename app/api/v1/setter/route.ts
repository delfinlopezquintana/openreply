import { authenticateService } from "@/lib/integrations/auth";
import { listSetterConversations, setterConversationsCsv } from "@/lib/integrations/setter";
import { apiError, ApiError, checkOrigin } from "@/lib/integrations/http";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/setter[?cuenta=usuario][&desde=2026-12-01][&formato=csv]
 * The AI setter's conversations and funnel stages for the key's workspace.
 */
export async function GET(request: Request) {
  try {
    checkOrigin(request);
    const context = await authenticateService(request);
    const url = new URL(request.url);
    const account = url.searchParams.get("cuenta") ?? undefined;
    if (account !== undefined && !/^@?[\w.]{1,30}$/.test(account)) throw new ApiError("Invalid account");
    const sinceParam = url.searchParams.get("desde");
    const since = sinceParam ? new Date(sinceParam) : undefined;
    if (since && Number.isNaN(since.getTime())) throw new ApiError("Invalid date");
    const rows = await listSetterConversations(context, { since, account });
    if (url.searchParams.get("formato") === "csv") {
      return new Response(`﻿${setterConversationsCsv(rows)}`, {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="setter-etapas.csv"',
          "Cache-Control": "no-store",
        },
      });
    }
    return Response.json({ data: rows }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
