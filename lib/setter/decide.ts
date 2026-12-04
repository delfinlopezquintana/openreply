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
  | { action: "reply"; start: boolean };

/** Whether an outgoing message was sent by the setter (as opposed to typed by the owner). */
export function isSetterMessage(message: ThreadMessage, state: Pick<SetterState, "sentMessageIds" | "sentTexts">): boolean {
  if (state.sentMessageIds.includes(message.id)) return true;
  const text = normalizeText(message.text);
  return text.length > 0 && state.sentTexts.some((t) => normalizeText(t) === text);
}

/** Outgoing messages typed by a person in the app (no automation tag). */
function isOwnerTyped(message: ThreadMessage, state: SetterState | null): boolean {
  if (message.direction !== "outgoing" || message.sentVia) return false;
  return !state || !isSetterMessage(message, state);
}

/**
 * Decide what the setter does after the person wrote.
 *
 * - Not taken on yet: only start when the owner's last message is the template
 *   (never without a template phrase: campaigns register their conversations
 *   when they send the opening DM, so those arrive here already taken on).
 * - Taken on: stop for good if the owner typed something after the setter took
 *   the conversation (the owner is talking now).
 * - Never answer when the newest message is already outgoing.
 */
export function decide({
  state,
  thread,
  templatePhrase,
  now,
  debounceMs,
}: {
  state: SetterState | null;
  thread: ThreadMessage[];
  templatePhrase: string;
  now: Date;
  debounceMs: number;
}): SetterDecision {
  const last = thread.at(-1);
  if (!last) return { action: "ignore", reason: "empty_thread" };
  if (last.direction === "outgoing") return { action: "ignore", reason: "already_answered" };

  if (state && state.status !== "ACTIVE") return { action: "ignore", reason: `status_${state.status.toLowerCase()}` };

  if (!state) {
    if (!templatePhrase.trim()) return { action: "ignore", reason: "no_template" };
    const lastOutgoing = [...thread].reverse().find((m) => m.direction === "outgoing");
    if (!lastOutgoing || !isOwnerTyped(lastOutgoing, null) || !containsTemplate(lastOutgoing.text, templatePhrase)) {
      return { action: "ignore", reason: "no_template" };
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
  if (pending.length && pending.every((m) => !m.text) && pending.some((m) => m.hasAttachments)) {
    return { action: "handoff", reason: "attachment_only" };
  }

  return { action: "reply", start: !state };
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
