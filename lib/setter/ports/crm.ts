import type { CrmEvent } from "../core/types";
import type { AirtableCrmConfig } from "../harness/schema";

/** Signed JSON webhook (OpenReply -> n8n -> Twenty). */
export interface CrmWebhookTarget {
  kind: "webhook";
  url: string;
  /** The HMAC secret, already read from the env var named in the harness. */
  secret: string;
}

/** An Airtable base used as CRM. */
export interface CrmAirtableTarget {
  kind: "airtable";
  /** The Airtable token, already read from the env var named in the harness (`crm.secretEnv`). */
  token: string;
  config: AirtableCrmConfig;
}

export type CrmTarget = CrmWebhookTarget | CrmAirtableTarget;

export interface CrmDeliveryResult {
  ok: boolean;
  status?: number;
  error?: string;
}

export interface CrmPort {
  /** Signs and POSTs the event. Never throws for HTTP errors: returns { ok: false, status }. */
  deliver(event: CrmEvent, target: CrmTarget): Promise<CrmDeliveryResult>;
}
