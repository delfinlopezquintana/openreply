/**
 * Setter v2 — CRM adapter that dispatches on the target: webhook or Airtable.
 * The target says where the event goes (`kind`), so one port serves every client.
 */

import type { CrmDeliveryResult, CrmPort } from "../ports/crm";
import { createCrmAirtable, type CrmAirtableOptions } from "./crm-airtable";
import { createCrmWebhook, type CrmWebhookOptions } from "./crm-webhook";

export interface CrmPortOptions {
  webhook?: CrmWebhookOptions;
  airtable?: CrmAirtableOptions;
}

export function createCrmPort(opts: CrmPortOptions = {}): CrmPort {
  const webhook = createCrmWebhook(opts.webhook);
  const airtable = createCrmAirtable(opts.airtable);
  return {
    async deliver(event, target): Promise<CrmDeliveryResult> {
      if (target.kind === "airtable") return airtable.deliver(event, target);
      if (target.kind === "webhook") return webhook.deliver(event, target);
      return { ok: false, error: "unknown CRM target" };
    },
  };
}
