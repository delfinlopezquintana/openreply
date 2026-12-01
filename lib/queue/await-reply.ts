import type { Redis } from "ioredis";

/**
 * "Wait for a reply" campaigns: the opening DM goes out as plain text (usually
 * a question) and the reveal is delivered when the person writes back, not on
 * a button tap. The pending state lives in Redis, one key per person and
 * Instagram account, holding the campaign id.
 */

// A reply opens a fresh 24 h messaging window, so the reveal can still go out
// days later; after a week the question is stale and the key just expires.
export const AWAIT_REPLY_TTL_SECONDS = 7 * 24 * 3600;

// Short pause before the reveal, so a burst of bubbles gets one answer and
// the reply doesn't feel instant.
export const AWAIT_REPLY_REVEAL_DELAY_MS = 20_000;

export function awaitReplyKey(instagramAccountId: string, userId: string) {
  return `await-reply:${instagramAccountId}:${userId}`;
}

export function usesAwaitReply(automation: {
  openingDmEnabled: boolean;
  openingDmMessage: string | null;
  openingDmAwaitReply: boolean;
}): boolean {
  return (
    automation.openingDmEnabled &&
    automation.openingDmAwaitReply &&
    Boolean(automation.openingDmMessage?.trim())
  );
}

export async function markAwaitingReply(
  redis: Pick<Redis, "set">,
  { instagramAccountId, userId, automationId }: { instagramAccountId: string; userId: string; automationId: string }
) {
  await redis.set(awaitReplyKey(instagramAccountId, userId), automationId, "EX", AWAIT_REPLY_TTL_SECONDS);
}

/** Returns the waiting campaign id and clears it, so only one reply triggers the reveal. */
export async function takeAwaitingReply(
  redis: Pick<Redis, "getdel">,
  { instagramAccountId, userId }: { instagramAccountId: string; userId: string }
): Promise<string | null> {
  return redis.getdel(awaitReplyKey(instagramAccountId, userId));
}
