/**
 * Setter v2 — ChannelPort over Zernio (Instagram DMs), wrapping what the legacy worker does:
 * `fetchThread` (thread.ts), `sendDirectMessage` (instagram/send-messages) and the
 * "did the owner type by hand?" check (decide.ts: isOwnerTyped + isAutomatedTemplate).
 *
 * The idempotency key `setterv2:<jobId>:<index>` becomes the Zernio operation id, so a retried
 * job never double-sends a bubble. The Zernio conversation id is not part of the port: it is
 * resolved from the SetterConversation row (or the id the webhook remembered in Redis).
 *
 * `createZernioChannel(deps)` is pure wiring over injected functions (tests pass fakes);
 * `zernioChannelFromRuntime()` builds the real one with lazy imports.
 */

import { isAutomatedTemplate, isOwnerTyped } from "../decide";
import type { ChannelPort } from "../ports/channel";
import type { ThreadMessage } from "../thread";

/** The slice of a Zernio context the channel passes around (see instagram/context.ts). */
export interface ZernioContextLike {
  provider: "ZERNIO";
  apiKey: string;
  accountId: string;
  instagramId: string;
  operationId?: string;
}

export interface ZernioChannelDeps {
  /** Context of the InstagramAccount.id, or null when the account cannot send (not Zernio, no key). */
  loadContext(accountId: string): Promise<ZernioContextLike | null>;
  /** Zernio conversation id of this person. */
  resolveConversationId(accountId: string, participantId: string): Promise<string | null>;
  /** What the setter already sent in this conversation (legacy SetterConversation columns). */
  sentTracking(accountId: string, participantId: string): Promise<{ sentMessageIds: string[]; sentTexts: string[] }>;
  fetchThread(args: { context: ZernioContextLike; conversationId: string; limit?: number }): Promise<ThreadMessage[]>;
  sendDirectMessage(args: { context: ZernioContextLike; instagramAccountId: string; userId: string; message: string }): Promise<unknown>;
  /** How many messages the owner check reads. */
  checkLimit?: number;
  /** Called right before every send (per-account pacing). */
  beforeSend?(accountId: string): Promise<void>;
}

const DEFAULT_CHECK_LIMIT = 10;
const DEFAULT_THREAD_LIMIT = 40;

function messageIdOf(result: unknown): string | null {
  if (typeof result !== "object" || result === null) return null;
  const rec = result as { message_id?: unknown; messageId?: unknown };
  const id = rec.message_id ?? rec.messageId;
  return id === undefined || id === null ? null : String(id);
}

export function createZernioChannel(deps: ZernioChannelDeps): ChannelPort {
  // Bubbles this process sent: never mistaken for the owner's own typing, even before the DB knows them.
  const ownIds = new Set<string>();
  const ownTexts = new Set<string>();

  async function contextAndConversation(accountId: string, participantId: string) {
    const context = await deps.loadContext(accountId);
    if (!context) throw new Error(`setter-v2 channel: account ${accountId} cannot send through Zernio`);
    const conversationId = await deps.resolveConversationId(accountId, participantId);
    if (!conversationId) throw new Error(`setter-v2 channel: no Zernio conversation id for ${participantId}`);
    return { context, conversationId };
  }

  return {
    async fetchThread(accountId, participantId) {
      const { context, conversationId } = await contextAndConversation(accountId, participantId);
      return deps.fetchThread({ context, conversationId, limit: DEFAULT_THREAD_LIMIT });
    },

    async send(accountId, participantId, text, idempotencyKey) {
      const context = await deps.loadContext(accountId);
      if (!context) throw new Error(`setter-v2 channel: account ${accountId} cannot send through Zernio`);
      if (deps.beforeSend) await deps.beforeSend(accountId);
      const result = await deps.sendDirectMessage({
        context: { ...context, operationId: idempotencyKey },
        instagramAccountId: context.instagramId,
        userId: participantId,
        message: text,
      });
      const messageId = messageIdOf(result);
      if (messageId) ownIds.add(messageId);
      ownTexts.add(text);
      return { messageId };
    },

    async ownerWroteSince(accountId, participantId, sinceIso) {
      const { context, conversationId } = await contextAndConversation(accountId, participantId);
      const since = Date.parse(sinceIso);
      const [latest, tracked] = await Promise.all([
        deps.fetchThread({ context, conversationId, limit: deps.checkLimit ?? DEFAULT_CHECK_LIMIT }),
        deps.sentTracking(accountId, participantId),
      ]);
      const own = { sentMessageIds: [...tracked.sentMessageIds, ...ownIds], sentTexts: [...tracked.sentTexts, ...ownTexts] };
      return latest.some((m) => m.createdAt.getTime() > since && isOwnerTyped(m, own) && !isAutomatedTemplate(m));
    },
  };
}

/** The real channel: Prisma for accounts and conversations, Redis for remembered conversation ids. Lazy imports. */
export async function zernioChannelFromRuntime(): Promise<ChannelPort> {
  const [{ prisma }, { createInstagramContext }, { sendDirectMessage }, { fetchThread }, { rememberedConversationId }] = await Promise.all([
    import("@/lib/db/client"),
    import("@/lib/instagram/context"),
    import("@/lib/instagram/send-messages"),
    import("../thread"),
    import("../enqueue"),
  ]);
  return createZernioChannel({
    async loadContext(accountId) {
      const account = await prisma.instagramAccount.findUnique({ where: { id: accountId } });
      if (!account || account.provider !== "ZERNIO") return null;
      const context = await createInstagramContext(account);
      return context.provider === "ZERNIO" ? context : null;
    },
    async resolveConversationId(accountId, participantId) {
      const row = await prisma.setterConversation.findUnique({
        where: { instagramAccountId_participantId: { instagramAccountId: accountId, participantId } },
        select: { zernioConversationId: true },
      });
      return row?.zernioConversationId ?? (await rememberedConversationId(accountId, participantId));
    },
    async sentTracking(accountId, participantId) {
      const row = await prisma.setterConversation.findUnique({
        where: { instagramAccountId_participantId: { instagramAccountId: accountId, participantId } },
        select: { sentMessageIds: true, sentTexts: true },
      });
      return { sentMessageIds: row?.sentMessageIds ?? [], sentTexts: row?.sentTexts ?? [] };
    },
    fetchThread: (args) => fetchThread(args),
    sendDirectMessage: (args) => sendDirectMessage(args),
    async beforeSend(accountId) {
      const account = await prisma.instagramAccount.findUnique({ where: { id: accountId }, select: { username: true } });
      const { getSendPacer } = await import("../pacing");
      await (await getSendPacer()).acquire(accountId, account?.username ?? null);
    },
  });
}
