import type { CrmEvent } from "../core/types";

export interface CrmTarget {
  url: string;
  /** The HMAC secret, already read from the env var named in the harness. */
  secret: string;
}

export interface CrmDeliveryResult {
  ok: boolean;
  status?: number;
  error?: string;
}

export interface CrmPort {
  /** Signs and POSTs the event. Never throws for HTTP errors: returns { ok: false, status }. */
  deliver(event: CrmEvent, target: CrmTarget): Promise<CrmDeliveryResult>;
}
