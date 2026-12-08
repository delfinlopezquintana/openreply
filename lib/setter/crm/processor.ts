/**
 * Setter v2 — CRM outbox processor (the body of the `setter-crm` BullMQ job).
 *
 * Loads one outbox row, resolves where it goes, delivers it and records the result.
 * Everything is injected (the prisma store belongs to another workstream), so it is
 * tested with fakes.
 *
 * Outcomes:
 *  - SENT      delivered (2xx).
 *  - DISABLED  the row is already DISABLED, or the account has no usable target
 *              (CRM off, no url, secret env missing): the row is marked DISABLED and
 *              nothing is sent. Set it back to PENDING by hand to retry later.
 *  - SKIPPED   row missing or already in a final state (SENT / FAILED): idempotent.
 *  - FAILED    invalid payload, or the last allowed attempt failed (`maxAttempts`, default 8).
 *  - A failed attempt that still has attempts left is recorded and THROWN
 *    (`CrmDeliveryError`) so BullMQ retries with its own backoff.
 */

import { CrmEventSchema, type CrmEvent } from "../core/types";
import type { CrmPort, CrmTarget } from "../ports/crm";

export type CrmOutboxStatus = "PENDING" | "SENT" | "FAILED" | "DISABLED";

export interface CrmOutboxRow {
  id: string;
  instagramAccountId: string;
  /** JSON as stored; validated again before it is sent. */
  event: unknown;
  status: CrmOutboxStatus;
  /** Delivery attempts made so far. */
  attempts: number;
}

/** The minimal slice of the store the processor needs. */
export interface CrmOutboxStore {
  load(outboxId: string): Promise<CrmOutboxRow | null>;
  markSent(outboxId: string, at: Date, attempts: number): Promise<void>;
  /** Attempt failed, still PENDING (BullMQ will retry). */
  markRetry(outboxId: string, attempts: number, error: string): Promise<void>;
  markFailed(outboxId: string, attempts: number, error: string): Promise<void>;
  markDisabled(outboxId: string, reason: string): Promise<void>;
}

export interface CrmProcessorDeps {
  outbox: CrmOutboxStore;
  crm: CrmPort;
  /** null = CRM not usable for this account (disabled, no url, secret missing). */
  resolveTarget: (instagramAccountId: string) => Promise<CrmTarget | null>;
  now: () => Date;
  /** Default 8. */
  maxAttempts?: number;
}

export type CrmProcessStatus = "SENT" | "FAILED" | "DISABLED" | "SKIPPED";

export const DEFAULT_CRM_MAX_ATTEMPTS = 8;

/** Thrown for a failed attempt that will be retried; BullMQ treats it as a job failure. */
export class CrmDeliveryError extends Error {
  constructor(
    readonly outboxId: string,
    readonly attempt: number,
    message: string
  ) {
    super(`CRM delivery failed (outbox ${outboxId}, attempt ${attempt}): ${message}`);
    this.name = "CrmDeliveryError";
  }
}

function describeFailure(result: { status?: number; error?: string }): string {
  if (result.error) return result.error;
  return result.status !== undefined ? `HTTP ${result.status}` : "unknown error";
}

export async function processCrmOutbox(job: { outboxId: string }, deps: CrmProcessorDeps): Promise<{ status: CrmProcessStatus }> {
  const { outbox } = deps;
  const maxAttempts = deps.maxAttempts ?? DEFAULT_CRM_MAX_ATTEMPTS;

  const row = await outbox.load(job.outboxId);
  if (!row) return { status: "SKIPPED" };
  if (row.status === "SENT" || row.status === "FAILED") return { status: "SKIPPED" };
  if (row.status === "DISABLED") return { status: "DISABLED" };

  const parsed = CrmEventSchema.safeParse(row.event);
  if (!parsed.success) {
    await outbox.markFailed(row.id, row.attempts, "invalid event payload");
    return { status: "FAILED" };
  }
  const event: CrmEvent = parsed.data;

  const target = await deps.resolveTarget(row.instagramAccountId);
  if (!target) {
    await outbox.markDisabled(row.id, "no CRM target for this account (disabled, url or secret missing)");
    return { status: "DISABLED" };
  }

  const attempt = row.attempts + 1;
  let failure: string;
  try {
    const result = await deps.crm.deliver(event, target);
    if (result.ok) {
      await outbox.markSent(row.id, deps.now(), attempt);
      return { status: "SENT" };
    }
    failure = describeFailure(result);
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  }

  if (attempt >= maxAttempts) {
    await outbox.markFailed(row.id, attempt, failure);
    return { status: "FAILED" };
  }
  await outbox.markRetry(row.id, attempt, failure);
  throw new CrmDeliveryError(row.id, attempt, failure);
}
