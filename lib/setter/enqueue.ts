import { pacingConfig, replyJitterMs } from "./pacing";
import { z } from "zod";
import { getDMQueue, getRedisConnection, SETTER_REPLY_JOB_NAME } from "@/lib/queue/client";
import { getSetterConfig, setterListedFor } from "./config";

const incomingMessageSchema = z.object({
  event: z.literal("message.received"),
  message: z.object({
    direction: z.literal("incoming"),
    conversationId: z.string().min(1).optional(),
    sender: z.object({ id: z.string().min(1), username: z.string().nullish() }),
  }),
  conversation: z.object({ id: z.string().min(1).optional(), participantUsername: z.string().nullish() }).optional(),
  metadata: z.object({ postbackPayload: z.string().optional() }).optional(),
});

const CONVERSATION_KEY_TTL_SECONDS = 30 * 24 * 3600;

export function conversationKey(accountConnectionId: string, participantId: string) {
  return `setter:conv:${accountConnectionId}:${participantId}`;
}

/** Zernio conversation id remembered from the last webhook for this person. */
export async function rememberedConversationId(accountConnectionId: string, participantId: string) {
  return getRedisConnection().get(conversationKey(accountConnectionId, participantId));
}

/**
 * Called from the Zernio webhook for every event. Queues a debounced setter
 * job for incoming DMs on accounts listed for the setter. Never throws:
 * a setter problem must not make Zernio redeliver campaign events.
 */
export async function enqueueSetterFromZernio({
  payload,
  account,
}: {
  payload: unknown;
  account: { id: string; instagramId: string; username: string };
}): Promise<boolean> {
  try {
    // The web only needs the switch and the account list; the worker checks the
    // prompt, the template phrase and the account's own settings.
    const config = getSetterConfig(account.username);
    if (!setterListedFor(account.username, config)) return false;
    const parsed = incomingMessageSchema.safeParse(payload);
    if (!parsed.success || parsed.data.metadata?.postbackPayload) return false;
    const { message, conversation } = parsed.data;
    const conversationId = message.conversationId ?? conversation?.id;
    if (!conversationId) return false;
    const participantId = message.sender.id;
    if (participantId === account.instagramId) return false;

    await getRedisConnection().set(
      conversationKey(account.id, participantId),
      conversationId,
      "EX",
      CONVERSATION_KEY_TTL_SECONDS
    );

    const username = message.sender.username ?? conversation?.participantUsername ?? undefined;
    // Not always at once: a random extra wait on top of the debounce (lib/setter/pacing.ts).
    const delay = config.debounceMs + replyJitterMs(pacingConfig(account.username));
    await getDMQueue().add(
      SETTER_REPLY_JOB_NAME,
      {
        accountConnectionId: account.id,
        instagramAccountId: account.instagramId,
        participantId,
        ...(username ? { participantUsername: username } : {}),
        zernioConversationId: conversationId,
      },
      {
        delay,
        attempts: 2,
        // Debounce: each new bubble pushes the pending job back and replaces it.
        deduplication: {
          id: `setter_${account.id}_${participantId}`,
          ttl: delay,
          extend: true,
          replace: true,
        },
      }
    );
    return true;
  } catch (error) {
    console.error("[Setter] enqueue failed:", error instanceof Error ? error.message : error);
    return false;
  }
}
