/**
 * Setter v2 — notifications to the owner and the reviewer, reusing the legacy alert path
 * (alert.ts: email, Telegram or CallMeBot, chosen by the account's SETTER_* env settings).
 *
 * Legacy `reviewDraft` in worker.ts is not exported (and must not be refactored), so the
 * dry-run path is rebuilt from the same pieces it uses: a `SetterEvent` of kind DRAFT whose
 * detail has the legacy reply shape (that is what the reviewer's page reads), signed links
 * (links.ts) and `sendAlert` to the reviewer. `createDraftRecorder` writes the event;
 * the engine's effects build the email and call `notifyReviewer`.
 *
 * Everything is injected; `alertsFromRuntime()` wires the real modules with lazy imports.
 */

import type { DraftRecorder, LegacyReplyLike, SetterLinks } from "../engine/deps";
import type { AlertLink, AlertMessage, AlertResult, AlertsPort } from "../ports/alerts";

// ─── AlertsPort ──────────────────────────────────────────────────────────────

export interface AlertsAdapterDeps<C> {
  /** The account's alert settings (legacy SetterConfig), or null when the account is unknown. */
  configFor(accountId: string): Promise<C | null>;
  /** Same contract as sendAlert in alert.ts. */
  sendAlert(args: {
    config: C;
    target: "owner" | "reviewer";
    text: string;
    subject?: string;
    details?: string[];
    links?: AlertLink[];
  }): Promise<AlertResult>;
}

export function createAlertsPort<C>(deps: AlertsAdapterDeps<C>): AlertsPort {
  const notify = (target: "owner" | "reviewer") => async (accountId: string, message: AlertMessage): Promise<AlertResult> => {
    const config = await deps.configFor(accountId);
    if (!config) {
      console.error(`[setter-v2] alert for unknown account ${accountId}: ${message.text.slice(0, 120)}`);
      return "logged";
    }
    return deps.sendAlert({ config, target, text: message.text, subject: message.subject, details: message.details, links: message.links });
  };
  return { notifyOwner: notify("owner"), notifyReviewer: notify("reviewer") };
}

// ─── Draft recorder (legacy DRAFT event) ─────────────────────────────────────

export interface DraftEventSink {
  create(data: {
    conversationId: string;
    instagramAccountId: string;
    participantId: string;
    kind: "DRAFT";
    detail: Record<string, unknown>;
  }): Promise<{ id: string } | null | undefined>;
}

export function createDraftRecorder(sink: DraftEventSink): DraftRecorder {
  return {
    async record(input) {
      const reply: LegacyReplyLike = input.reply;
      try {
        const row = await sink.create({
          conversationId: input.conversationId,
          instagramAccountId: input.instagramAccountId,
          participantId: input.participantId,
          kind: "DRAFT",
          detail: { ...reply, contexto: input.context },
        });
        return row?.id ?? null;
      } catch (error) {
        console.error("[setter-v2] could not record the draft:", error instanceof Error ? error.message : error);
        return null;
      }
    },
  };
}

// ─── Links ───────────────────────────────────────────────────────────────────

export function createSetterLinks(deps: {
  /** Signed link to the reviewer/owner page, or null without a public address (links.ts setterLink). */
  signedLink(action: "review" | "call" | "lessons", id: string): string | null;
  dmLink(username?: string | null): string;
}): SetterLinks {
  return {
    dm: (username) => deps.dmLink(username),
    call: (conversationId) => deps.signedLink("call", conversationId),
    review: (eventId) => deps.signedLink("review", eventId),
    lessons: (accountId) => deps.signedLink("lessons", accountId),
  };
}

// ─── Real wiring ─────────────────────────────────────────────────────────────

export interface RuntimeNotifiers {
  alerts: AlertsPort;
  drafts: DraftRecorder;
  links: SetterLinks;
}

/** Alerts, draft recorder and links over the real modules (Prisma, alert.ts, links.ts). Lazy imports. */
export async function alertsFromRuntime(): Promise<RuntimeNotifiers> {
  const [{ prisma }, { getSetterConfig }, { sendAlert, dmLink }, { setterLink }] = await Promise.all([
    import("@/lib/db/client"),
    import("../config"),
    import("../alert"),
    import("../links"),
  ]);
  const alerts = createAlertsPort({
    async configFor(accountId) {
      const account = await prisma.instagramAccount.findUnique({ where: { id: accountId }, select: { username: true } });
      return account ? getSetterConfig(account.username) : null;
    },
    sendAlert: (args) => sendAlert(args),
  });
  const drafts = createDraftRecorder({
    create: (data) =>
      prisma.setterEvent.create({
        data: {
          conversationId: data.conversationId,
          instagramAccountId: data.instagramAccountId,
          participantId: data.participantId,
          kind: data.kind,
          detail: JSON.parse(JSON.stringify(data.detail)),
        },
        select: { id: true },
      }),
  });
  const links = createSetterLinks({
    signedLink: (action, id) => setterLink(getSetterConfig().publicUrl, action, id),
    dmLink,
  });
  return { alerts, drafts, links };
}
