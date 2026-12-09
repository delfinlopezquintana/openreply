/**
 * Setter v2 — CRM adapter: signed JSON webhook (OpenReply -> n8n -> Twenty).
 *
 * POSTs the event as JSON with
 *   X-Setter-Signature: t=<ts>,v1=<hex>   (see crm/sign.ts)
 *   X-Setter-Event:     the event type
 *   X-Setter-Delivery:  the event id (stable across retries: use it to dedupe)
 * 10 s timeout, never follows redirects (the signature must not travel to another host),
 * https only (plain http just for localhost). Never throws: failures come back as
 * `{ ok: false, ... }` so the processor decides about retries. `fetch` is injectable.
 */

import type { CrmEvent } from "../core/types";
import type { CrmDeliveryResult, CrmPort, CrmTarget } from "../ports/crm";
import { SIGNATURE_HEADER, signatureHeader } from "../crm/sign";

export interface CrmWebhookOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Unix seconds; injectable for tests. */
  nowSec?: () => number;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function urlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "invalid CRM url";
  }
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname)) return null;
  return "CRM url must be https";
}

export function createCrmWebhook(opts: CrmWebhookOptions = {}): CrmPort {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const nowSec = opts.nowSec ?? (() => Math.floor(Date.now() / 1000));

  return {
    async deliver(event: CrmEvent, target: CrmTarget): Promise<CrmDeliveryResult> {
      if (target.kind !== "webhook") return { ok: false, error: "target is not a webhook target" };
      const problem = urlProblem(target.url);
      if (problem) return { ok: false, error: problem };

      const body = JSON.stringify(event);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await doFetch(target.url, {
          method: "POST",
          redirect: "error",
          signal: controller.signal,
          headers: {
            "Content-Type": "application/json",
            "User-Agent": "openreply-setter/2",
            [SIGNATURE_HEADER]: signatureHeader(body, target.secret, nowSec()),
            "X-Setter-Event": event.type,
            "X-Setter-Delivery": event.id,
          },
          body,
        });
        return res.status >= 200 && res.status < 300 ? { ok: true, status: res.status } : { ok: false, status: res.status };
      } catch (err) {
        const aborted = controller.signal.aborted;
        return { ok: false, error: aborted ? `timeout after ${timeoutMs} ms` : err instanceof Error ? err.message : String(err) };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
