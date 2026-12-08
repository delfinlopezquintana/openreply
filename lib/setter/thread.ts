import { zernioRequest } from "@/lib/zernio/client";
import type { ZernioContext } from "@/lib/instagram/context";

/** One message of a conversation, oldest first once returned by fetchThread. */
export interface ThreadMessage {
  id: string;
  direction: "incoming" | "outgoing";
  text: string;
  createdAt: Date;
  /** Null for messages typed in the Instagram app; set for API/automation sends. */
  sentVia: string | null;
  hasAttachments: boolean;
  /** Zernio's attachment types ("image", "video", "share", "template"…), when it sends them. */
  attachmentTypes?: string[];
  /** An incoming reply to one of the account's stories (Zernio's storyReply). */
  storyReply?: boolean;
  /** The person mentioned the account in a story (Zernio's isStoryMention). */
  storyMention?: boolean;
}

interface RawZernioMessage {
  id?: string;
  message?: string | null;
  text?: string | null;
  direction?: string;
  createdAt?: string;
  sentAt?: string;
  sentVia?: string | null;
  attachments?: unknown[] | null;
  isDeleted?: boolean;
  storyReply?: { storyId?: string; storyUrl?: string } | null;
  isStoryMention?: boolean | null;
}

function attachmentType(attachment: unknown): string {
  const type = attachment && typeof attachment === "object" ? (attachment as { type?: unknown }).type : undefined;
  return typeof type === "string" ? type : "";
}

export function normalizeThread(raw: RawZernioMessage[]): ThreadMessage[] {
  return raw
    .filter((m) => m.id && !m.isDeleted && (m.direction === "incoming" || m.direction === "outgoing"))
    .map((m) => ({
      id: String(m.id),
      direction: m.direction as ThreadMessage["direction"],
      text: (m.message ?? m.text ?? "").trim(),
      createdAt: new Date(m.createdAt ?? m.sentAt ?? 0),
      sentVia: m.sentVia ?? null,
      hasAttachments: Array.isArray(m.attachments) && m.attachments.length > 0,
      ...(Array.isArray(m.attachments) && m.attachments.length ? { attachmentTypes: m.attachments.map(attachmentType) } : {}),
      ...(m.storyReply ? { storyReply: true } : {}),
      ...(m.isStoryMention ? { storyMention: true } : {}),
    }))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

/** Last `limit` messages of a Zernio conversation, oldest first. */
export async function fetchThread({
  context,
  conversationId,
  limit = 40,
}: {
  context: ZernioContext;
  conversationId: string;
  limit?: number;
}): Promise<ThreadMessage[]> {
  const result = await zernioRequest<{ data?: RawZernioMessage[]; messages?: RawZernioMessage[] }>({
    apiKey: context.apiKey,
    path: `/inbox/conversations/${encodeURIComponent(conversationId)}/messages?accountId=${encodeURIComponent(context.accountId)}&limit=${limit}&sortOrder=desc`,
  });
  return normalizeThread(result.data ?? result.messages ?? []);
}
