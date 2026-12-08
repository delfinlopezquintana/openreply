/**
 * BullMQ Queue Client
 *
 * Provides the DM processing queue and Redis connection for BullMQ.
 */

import { Queue } from "bullmq";
import Redis from "ioredis";

let connection: Redis | null = null;

export function getRedisConnection(): Redis {
  if (!connection) {
    connection = new Redis(process.env.REDIS_URL!, {
      maxRetriesPerRequest: null, // Required by BullMQ
    });
  }
  return connection;
}

// ─── DM Queue ───────────────────────────────────────────────────────────────────

export type CommentSource = "WEBHOOK" | "POLLING";

export interface ProcessCommentJob {
  accountConnectionId?: string;
  instagramAccountId: string;
  commentId: string;
  commentText: string;
  commenterId: string;
  commenterName?: string;
  mediaId: string;
  // Set when the comment came from an ad: the organic post the ad was made
  // from. Campaigns are bound to that post, so both ids have to be matched.
  originalMediaId?: string;
  requeueAttempt?: number;
  // Which path enqueued this comment. It is not copied to ProcessedComment or
  // used for reconciliation dedup.
  source?: CommentSource;
}

// Delivered when a user taps an opening DM's button — carries the reveal target.
export interface ProcessPostbackJob {
  accountConnectionId?: string;
  instagramAccountId: string;
  userId: string;
  // The tapper's handle when the webhook carried it (Zernio does).
  userName?: string;
  payload: string;
  mid?: string;
  fallback?: boolean;
  // Set on the delayed second pass of a follow-gate check. Instagram does not
  // report a brand-new follow immediately, so the first `false` is re-checked
  // later instead of rejecting the tap outright.
  followRecheck?: boolean;
  // How many delayed re-checks have run, counting this one. Absent on jobs
  // queued before re-checks were counted, where `followRecheck` meant one.
  followRecheckAttempt?: number;
}

// Scheduled after the link is delivered, to send the appreciation follow-up.
// Enqueued with a delay (followUpDelayMinutes) so it can fire later, not just
// immediately.
export interface ProcessFollowUpJob {
  accountConnectionId?: string;
  instagramAccountId: string;
  userId: string;
  automationId: string;
  commenterName?: string | null;
}

// An inbound DM from a user. Campaigns with `dmTriggerEnabled` whose keywords
// match the text reply to the sender.
export interface ProcessMessageJob {
  accountConnectionId?: string;
  instagramAccountId: string;
  messageId: string;
  messageText: string;
  senderId: string;
  // The sender's handle when the webhook carried it (Zernio does).
  senderName?: string;
}

// AI setter: answer a conversation the owner opened with the follower template.
// Debounced per conversation, so a burst of bubbles gets one answer.
export interface SetterReplyJob {
  accountConnectionId: string;
  instagramAccountId: string;
  participantId: string;
  participantUsername?: string;
  zernioConversationId: string;
}

// AI setter: the single reminder 20-22 h after the person's last message.
export interface SetterReminderJob {
  accountConnectionId: string;
  instagramAccountId: string;
  participantId: string;
  setterConversationId: string;
}

// AI setter v2 (shadow mode): run the orchestrator + writer beside the legacy
// engine on the same thread and log the result; nothing is sent. The thread is
// snapshotted when the job is queued so the shadow sees what legacy saw.
export interface SetterShadowJob {
  /** Optional only so the dm-worker helpers that read it from every job keep type-checking. */
  accountConnectionId?: string;
  instagramAccountId: string;
  participantId: string;
  /** Message id of the incoming message that triggered the legacy reply. */
  triggerMessageId: string;
  /** Messages of the thread, oldest first, with createdAt as an ISO string (it is JSON in Redis). */
  threadSnapshot: Array<{
    id: string;
    direction: "incoming" | "outgoing";
    text: string;
    createdAt: string;
    sentVia: string | null;
    hasAttachments: boolean;
    attachmentTypes?: string[];
    storyReply?: boolean;
    storyMention?: boolean;
  }>;
}

// AI setter v2: the follow-up the orchestrator scheduled (state.followUp) is due.
export interface SetterFollowupJob {
  accountConnectionId?: string;
  conversationId: string;
  instagramAccountId: string;
  participantId: string;
}

// AI setter v2: deliver one row of the CRM outbox (SetterCrmOutbox.id).
export interface SetterCrmJob {
  outboxId: string;
  /** Optional: the outbox row knows its account; present only so dm-worker's failure logging can use it. */
  accountConnectionId?: string;
  instagramAccountId?: string;
}

export type DmQueueJob =
  | ProcessCommentJob
  | ProcessPostbackJob
  | ProcessFollowUpJob
  | ProcessMessageJob
  | SetterReplyJob
  | SetterReminderJob
  | SetterShadowJob
  | SetterFollowupJob
  | SetterCrmJob;

export const POSTBACK_JOB_NAME = "process-postback";
export const FOLLOWUP_JOB_NAME = "process-followup";
export const MESSAGE_JOB_NAME = "process-message";
export const SETTER_REPLY_JOB_NAME = "setter-reply";
export const SETTER_REMINDER_JOB_NAME = "setter-reminder";
export const SETTER_SHADOW_JOB_NAME = "setter-shadow";
export const SETTER_FOLLOWUP_JOB_NAME = "setter-followup";
export const SETTER_CRM_JOB_NAME = "setter-crm";

let dmQueue: Queue<DmQueueJob> | null = null;

export function getDMQueue(): Queue<DmQueueJob> {
  if (!dmQueue) {
    dmQueue = new Queue<DmQueueJob>("dm-processing", {
      connection: getRedisConnection(),
      defaultJobOptions: {
        removeOnComplete: { count: 1000 }, // Keep last 1000 completed jobs
        // Clear failed jobs shortly after they exhaust retries. Job ids are
        // deterministic (comment_<acct>_<id>), so a retained failed job would
        // block the polling reconciler from ever retrying that comment. Clearing
        // them lets a later sweep re-enqueue and try again once a transient
        // failure (e.g. an Instagram rate-limit window) has passed. Failure
        // detail is still preserved in DmLog.
        removeOnFail: { age: 300, count: 2000 },
        attempts: 3,
        backoff: {
          type: "custom",
        },
      },
    });
  }
  return dmQueue;
}
