import type { ThreadMessage } from "../thread";

/** The messaging channel (Instagram DMs through Zernio). `accountId` is InstagramAccount.id. */
export interface ChannelPort {
  /** Last messages of the thread, oldest first. */
  fetchThread(accountId: string, participantId: string): Promise<ThreadMessage[]>;
  /**
   * Sends one bubble. `idempotencyKey` must be stable per (turn, bubble) so a
   * retry never double-sends. messageId is null when the provider returns none.
   */
  send(accountId: string, participantId: string, text: string, idempotencyKey: string): Promise<{ messageId: string | null }>;
  /** True when the account owner wrote by hand in this thread after `sinceIso`. */
  ownerWroteSince(accountId: string, participantId: string, sinceIso: string): Promise<boolean>;
}
