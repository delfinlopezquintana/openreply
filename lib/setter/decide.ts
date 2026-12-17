import type { ThreadMessage } from "./thread";

/** Lowercase, strip accents and collapse whitespace, so small edits still match. */
export function normalizeText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function containsTemplate(text: string, phrase: string): boolean {
  return normalizeText(text).includes(normalizeText(phrase));
}

export interface SetterState {
  status: "ACTIVE" | "HANDED_OFF" | "OWNER_TOOK_OVER" | "CLOSED";
  createdAt: Date;
  sentMessageIds: string[];
  sentTexts: string[];
  /** Campaign that handed the conversation over; null when the owner opened it by hand. */
  sourceAutomationId?: string | null;
}

export type SetterDecision =
  | { action: "ignore"; reason: string }
  | { action: "wait"; reason: string }
  | { action: "handoff"; reason: string }
  | { action: "takeover"; reason: string }
  /**
   * origin "contact": a new conversation the person started on their own (takeNewConversations).
   * screen: the account typed in this thread long ago (reopenOwnerThreadsAfterDays); answer only
   * if her new messages show interest in what the account offers (the caller checks).
   */
  | { action: "reply"; start: boolean; origin?: "contact"; screen?: true };

/** Whether an outgoing message was sent by the setter (as opposed to typed by the owner). */
export function isSetterMessage(message: ThreadMessage, state: Pick<SetterState, "sentMessageIds" | "sentTexts">): boolean {
  if (state.sentMessageIds.includes(message.id)) return true;
  const text = normalizeText(message.text);
  return text.length > 0 && state.sentTexts.some((t) => normalizeText(t) === text);
}

/** Outgoing messages typed by a person in the app (no automation tag). */
export function isOwnerTyped(message: ThreadMessage, state: Pick<SetterState, "sentMessageIds" | "sentTexts"> | null): boolean {
  if (message.direction !== "outgoing" || message.sentVia) return false;
  return !state || !isSetterMessage(message, state);
}

/**
 * An outgoing message with no text whose attachments are all "template":
 * buttons or cards another automation sent (ManyChat, before OpenReply). Zernio
 * leaves sentVia empty for those because it did not send them, but nobody
 * typed them by hand.
 */
export function isAutomatedTemplate(message: ThreadMessage): boolean {
  const types = message.attachmentTypes ?? [];
  return message.direction === "outgoing" && !message.text && types.length > 0 && types.every((t) => t === "template");
}

/**
 * Whether a message carries words: at least one letter or digit once emojis
 * are gone. Emojis, punctuation and spaces alone ("👍", "❤️🔥", "!!") do not.
 */
/** An incoming voice note (Zernio's attachment type "audio"). */
export function isVoiceNote(m: ThreadMessage): boolean {
  return m.direction === "incoming" && (m.attachmentTypes ?? []).some((t) => t === "audio" || t === "voice");
}

export function hasRealText(text: string): boolean {
  // Keycap emojis ("1️⃣") are built on a digit; drop them before looking for one.
  return /[\p{L}\p{N}]/u.test(text.replace(/[0-9#*]️?⃣/gu, ""));
}

/** Hand-typed follow-ups («Hola, todo bien?») the account may send after the template, unanswered, and still let the setter start. */
export const MAX_TEMPLATE_FOLLOW_UPS = 2;

/** Bubbles closer than this to the previous one are the same send (an opening pasted in several bubbles). */
const SAME_SEND_MS = 30 * 60_000;

/**
 * Whether the account's latest messages, with no answer in between, are the
 * template typed by hand plus at most MAX_TEMPLATE_FOLLOW_UPS hand-typed sends.
 */
function openedByTemplate(thread: ThreadMessage[], phrase: string, includeAutomated = false): boolean {
  const lastOutgoing = thread.map((m) => m.direction).lastIndexOf("outgoing");
  if (lastOutgoing < 0) return false;
  let first = lastOutgoing;
  while (first > 0 && thread[first - 1].direction === "outgoing") first--;
  const unanswered = thread.slice(first, lastOutgoing + 1);

  const fromAccount = (m: ThreadMessage) => includeAutomated || isOwnerTyped(m, null);
  const templateAt = unanswered.findLastIndex((m) => fromAccount(m) && containsTemplate(m.text, phrase));
  if (templateAt < 0) return false;
  const after = unanswered.slice(templateAt + 1);
  if (!after.every(fromAccount)) return false;

  let followUps = 0;
  let previous = unanswered[templateAt].createdAt.getTime();
  for (const m of after) {
    if (m.createdAt.getTime() - previous >= SAME_SEND_MS) followUps++;
    previous = m.createdAt.getTime();
  }
  return followUps <= MAX_TEMPLATE_FOLLOW_UPS;
}

/**
 * Decide what the setter does after the person wrote.
 *
 * - Not taken on yet: only start when the account's last messages are the
 *   template, or the template plus up to two hand-typed follow-ups the person
 *   never answered (never without a template phrase: campaigns register their
 *   conversations when they send the opening DM, so those arrive here already
 *   taken on).
 * - Not taken on, no template, and `takeNewConversations` on: start a
 *   conversation the person began on their own (a DM, a story reply) when
 *   nobody typed in it from the account (a campaign's automated sends are
 *   fine) and her newest messages carry words. Emoji-only or media-only: leave
 *   it alone (`no_text`); someone typed by hand: `owner_typed_before`, unless
 *   that was over `reopenOwnerThreadsAfterDays` ago, or (with that setting on)
 *   her new messages include a story reply with words: then reply flagged `screen`.
 * - Taken on: stop for good if the owner typed something after the setter took
 *   the conversation (the owner is talking now).
 * - Never answer when the newest message is already outgoing.
 */
export function decide({
  state,
  thread,
  templatePhrase,
  templateIncludesAutomated = false,
  takeNewConversations = false,
  reopenOwnerThreadsAfterDays = null,
  now,
  debounceMs,
}: {
  state: SetterState | null;
  thread: ThreadMessage[];
  templatePhrase: string;
  /** The template phrase also counts in automated sends (a campaign's link DM). */
  templateIncludesAutomated?: boolean;
  /** Also start conversations the person began on their own (off: only the template and campaigns). */
  takeNewConversations?: boolean;
  /**
   * With takeNewConversations: a thread the account typed in, but not for this many days, is
   * taken too, flagged `screen` (the person writes again after a long time). Null/absent: never.
   */
  reopenOwnerThreadsAfterDays?: number | null;
  now: Date;
  debounceMs: number;
}): SetterDecision {
  const last = thread.at(-1);
  if (!last) return { action: "ignore", reason: "empty_thread" };
  if (last.direction === "outgoing") return { action: "ignore", reason: "already_answered" };

  if (state && state.status !== "ACTIVE") return { action: "ignore", reason: `status_${state.status.toLowerCase()}` };

  let origin: "contact" | undefined;
  let screen = false;
  if (!state) {
    if (!templatePhrase.trim() || !openedByTemplate(thread, templatePhrase, templateIncludesAutomated)) {
      if (!takeNewConversations) return { action: "ignore", reason: "no_template" };
      // Someone already talks to this person by hand: not a new conversation.
      // Old automation templates (ManyChat buttons) are not someone typing.
      const typedAt = thread.filter((m) => isOwnerTyped(m, null) && !isAutomatedTemplate(m)).map((m) => m.createdAt.getTime());
      if (typedAt.length) {
        // Long silent from the account: she writes again, maybe as a lead. Screened by the caller.
        const quietMs = now.getTime() - Math.max(...typedAt);
        const reopens = Boolean(reopenOwnerThreadsAfterDays && reopenOwnerThreadsAfterDays > 0);
        const longQuiet = reopens && quietMs >= reopenOwnerThreadsAfterDays! * 86_400_000;
        // She answers one of the account's stories with words («GUIA» to a call to
        // action): screened like a long-quiet thread, however recent the owner's
        // chat. The screener keeps a friend's comment with the owner (Delfín,
        // 17/12/2026: bankis_m got nothing for «Guia», 13 days after Eva's last reply).
        const outIndex = thread.map((m) => m.direction).lastIndexOf("outgoing");
        const storyReplyWithText = reopens && thread.slice(outIndex + 1).some((m) => m.storyReply && hasRealText(m.text));
        if (!longQuiet && !storyReplyWithText) return { action: "ignore", reason: "owner_typed_before" };
        screen = true;
      }
      origin = "contact";
    }
  } else {
    const takenOnAt = state.createdAt.getTime();
    const ownerWrote = thread.some((m) => m.createdAt.getTime() > takenOnAt && isOwnerTyped(m, state));
    if (ownerWrote) return { action: "takeover", reason: "owner_typed" };
  }

  // More bubbles may still be coming; a later job will answer all of them.
  if (now.getTime() - last.createdAt.getTime() < debounceMs - 5_000) {
    return { action: "wait", reason: "debounce" };
  }

  // The newest messages since our last outgoing one carry no text (audio,
  // photo, sticker): the model cannot read them, so the owner answers.
  const lastOutgoingIndex = thread.map((m) => m.direction).lastIndexOf("outgoing");
  const pending = thread.slice(lastOutgoingIndex + 1);
  // A voice note with nothing typed: the owner listens and answers, also when it
  // is the first thing a stranger sends (Delfín, 16/12/2026: "cuando la gente
  // envía audios, avisa a Nahum por mail").
  if (!pending.some((m) => hasRealText(m.text)) && pending.some(isVoiceNote)) {
    return { action: "handoff", reason: "audio" };
  }
  // A stranger's emoji, sticker or photo: nothing to answer, and nobody to hand
  // it to yet. Left as it is.
  if (origin === "contact" && !pending.some((m) => hasRealText(m.text))) {
    return { action: "ignore", reason: "no_text" };
  }
  if (pending.length && pending.every((m) => !m.text) && pending.some((m) => m.hasAttachments)) {
    return { action: "handoff", reason: "attachment_only" };
  }

  if (!origin) return { action: "reply", start: !state };
  return screen ? { action: "reply", start: true, origin, screen: true } : { action: "reply", start: true, origin };
}

/**
 * The thread without the automated messages at its end. In dry run a campaign
 * still sends its fixed follow-up, which would otherwise look like an answer
 * already given; the draft is what the setter would have said instead.
 */
export function withoutTrailingAutomated(thread: ThreadMessage[]): ThreadMessage[] {
  let end = thread.length;
  while (end > 0 && thread[end - 1].direction === "outgoing" && thread[end - 1].sentVia) end--;
  return thread.slice(0, end);
}

/** Last incoming message time, used for the 24 h window and the reminder. */
export function lastIncomingAt(thread: ThreadMessage[]): Date | null {
  const last = [...thread].reverse().find((m) => m.direction === "incoming");
  return last ? last.createdAt : null;
}

const HOUR = 3_600_000;

/** Reminder time: random point between min and max hours after the person's last message. */
export function reminderAt(lastIncoming: Date, minHours: number, maxHours: number, random = Math.random): Date {
  const span = Math.max(0, maxHours - minHours);
  return new Date(lastIncoming.getTime() + (minHours + span * random()) * HOUR);
}

/** Meta forbids automated sends 24 h after the person's last message; keep a margin. */
export function insideMessagingWindow(lastIncoming: Date | null, now: Date, marginMinutes = 30): boolean {
  if (!lastIncoming) return false;
  return now.getTime() - lastIncoming.getTime() < 24 * HOUR - marginMinutes * 60_000;
}
