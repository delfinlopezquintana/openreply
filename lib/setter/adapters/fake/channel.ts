/**
 * Setter v2 — fake ChannelPort. Holds a thread; `send` appends an outgoing message tagged
 * sentVia "api" (as Zernio does for API sends). `ownerWroteSince` answers from a flag, or
 * flips to true after N bubbles went out (`ownerTypesAfter`), to test the take-over path.
 */

import type { ChannelPort } from "../../ports/channel";
import type { ThreadMessage } from "../../thread";

export interface SentRecord {
  accountId: string;
  participantId: string;
  text: string;
  idempotencyKey: string;
}

export interface FakeChannel extends ChannelPort {
  thread: ThreadMessage[];
  sent: SentRecord[];
  /** Set to true to make the owner "have written". */
  ownerWrote: boolean;
  /** The owner starts writing once this many bubbles have been sent. */
  ownerTypesAfter: number | null;
  /** Make the next send throw this. */
  failNextSendWith: Error | null;
  fetchCount: number;
}

export function createFakeChannel(thread: ThreadMessage[] = [], now: () => Date = () => new Date()): FakeChannel {
  const channel: FakeChannel = {
    thread,
    sent: [],
    ownerWrote: false,
    ownerTypesAfter: null,
    failNextSendWith: null,
    fetchCount: 0,
    async fetchThread() {
      channel.fetchCount++;
      return [...channel.thread];
    },
    async send(accountId, participantId, text, idempotencyKey) {
      if (channel.failNextSendWith) {
        const error = channel.failNextSendWith;
        channel.failNextSendWith = null;
        throw error;
      }
      const duplicate = channel.sent.find((s) => s.idempotencyKey === idempotencyKey);
      if (duplicate) return { messageId: `sent-${channel.sent.indexOf(duplicate)}` };
      channel.sent.push({ accountId, participantId, text, idempotencyKey });
      const messageId = `sent-${channel.sent.length - 1}`;
      channel.thread.push({ id: messageId, direction: "outgoing", text, createdAt: now(), sentVia: "api", hasAttachments: false });
      return { messageId };
    },
    async ownerWroteSince() {
      if (channel.ownerTypesAfter !== null && channel.sent.length >= channel.ownerTypesAfter) return true;
      return channel.ownerWrote;
    },
  };
  return channel;
}
