/**
 * Setter v2 — CRM adapter: an Airtable base used as CRM.
 *
 * Takes the already PROJECTED event (crm/field-policy.ts is the only door: this adapter
 * never reads conversation state) and upserts one record per lead:
 *
 *   1. find the record by the participant-id field (then by username, when the id is not there yet);
 *   2. build the fields from the event: username, participant id, score, last activity, phase (`phaseLabels`),
 *      funnel stage (`stageSync`, only forward from the stages it lists), categories
 *      (renamed with `categoryFields` / `valueLabels`; multiple-select values are merged with the
 *      current ones), and, only when the event carries `lead.contact` (consent + policy), e-mail,
 *      phone and the consent trail; with `lead.waitlist` the waitlist checkbox and, if the current
 *      stage allows it, the waitlist stage;
 *   3. POST (create, with `onCreate` and the creation date) or PATCH (update) with `typecast: true`.
 *
 * Rules: an empty value is never sent (a field is never cleared), consent / waitlist dates are written
 * once (an existing date stays), the token and the contact data never end up in logs or errors.
 * Never throws: failures come back as `{ ok: false, status?, error? }`. 429 and 5xx only carry the
 * status, so the processor retries them. `fetch` is injectable; 10 s timeout per request.
 */

import type { CrmEvent } from "../core/types";
import type { AirtableCrmConfig } from "../harness/schema";
import type { CrmDeliveryResult, CrmPort, CrmTarget } from "../ports/crm";

export interface CrmAirtableOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

interface AirtableRecord {
  id: string;
  fields: Record<string, unknown>;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; result: CrmDeliveryResult };

const API = "https://api.airtable.com/v0";

/** Formula string literal: `\` and `'` escaped. */
export function formulaString(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

const datePart = (iso: string): string => iso.slice(0, 10);

const isEmpty = (v: unknown): boolean => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);

function asStrings(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  return typeof v === "string" && v !== "" ? [v] : [];
}

/** Everything the event may write, by Airtable field name. `current` is the existing record (null when creating). */
export function buildAirtableFields(event: CrmEvent, config: AirtableCrmConfig, current: AirtableRecord | null): Record<string, unknown> {
  const f = config.fields;
  const lead = event.lead;
  const out: Record<string, unknown> = {};
  const set = (field: string | undefined, value: unknown): void => {
    if (field && !isEmpty(value)) out[field] = value;
  };
  const had = (field: string | undefined): boolean => Boolean(field && current && !isEmpty(current.fields[field]));

  set(f.participantId, lead.participantId);
  set(f.username, lead.username);
  if (!had(f.displayName)) set(f.displayName, lead.username);
  if (typeof lead.score === "number") set(f.score, lead.score);
  set(f.lastActivity, datePart(event.occurredAt));

  // Phase of the conversation; while the lead is with the owner, the hand-off label instead.
  if (f.phase) {
    const phaseLabel = lead.stage === "HANDED_OFF" && config.handedOffPhase ? config.handedOffPhase : lead.phase ? config.phaseLabels[lead.phase] : undefined;
    set(f.phase, phaseLabel);
  }

  // Funnel stage, only forward from the stages listed in `onlyFrom`.
  const stageNow = (): string => {
    if (!f.stage) return "";
    const v = current ? current.fields[f.stage] : config.onCreate[f.stage];
    return typeof v === "string" ? v : "";
  };
  const sync = config.stageSync;
  if (sync && f.stage && lead.stage) {
    const label = sync.labels[lead.stage];
    const now = stageNow();
    if (label && label !== now && sync.onlyFrom.includes(now)) set(f.stage, label);
  }

  for (const [category, value] of Object.entries(lead.categories)) {
    const field = config.categoryFields[category];
    if (!field) continue;
    const label = config.valueLabels[category]?.[value] ?? value;
    if (config.multiSelectFields.includes(field)) {
      const merged = [...new Set([...asStrings(current?.fields[field]), label])];
      set(field, merged);
    } else {
      set(field, label);
    }
  }

  if (lead.contact) {
    set(f.email, lead.contact.email);
    set(f.phone, lead.contact.phone);
    set(f.consent, true);
    if (!had(f.consentDate)) set(f.consentDate, datePart(lead.contact.consentAt));
    if (!had(f.consentSource)) set(f.consentSource, config.consentSource);
  }

  if (lead.waitlist === true) {
    set(f.waitlist, true);
    if (!had(f.waitlistDate)) set(f.waitlistDate, datePart(lead.contact?.consentAt ?? event.occurredAt));
    const rule = config.waitlistStage;
    if (rule && f.stage && rule.onlyFrom.includes(stageNow())) set(f.stage, rule.value);
  }

  if (!current) {
    for (const [field, value] of Object.entries(config.onCreate)) {
      // The waitlist stage, when it applies, wins over the creation default.
      if (!(field in out)) set(field, value);
    }
    set(f.createdDate, datePart(event.occurredAt));
  }
  return out;
}

/** What to say about a failed request without echoing anything the lead wrote. */
function describeAirtableError(body: unknown, secrets: string[]): string | undefined {
  let text: string | undefined;
  if (body && typeof body === "object" && "error" in body) {
    const err = (body as { error: unknown }).error;
    if (typeof err === "string") text = err;
    else if (err && typeof err === "object") {
      const { type, message } = err as { type?: unknown; message?: unknown };
      text = [type, message].filter((x): x is string => typeof x === "string" && x !== "").join(": ");
    }
  }
  if (!text) return undefined;
  for (const secret of secrets) if (secret) text = text.split(secret).join("***");
  return text.slice(0, 200);
}

export function createCrmAirtable(opts: CrmAirtableOptions = {}): CrmPort {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;

  return {
    async deliver(event: CrmEvent, target: CrmTarget): Promise<CrmDeliveryResult> {
      if (target.kind !== "airtable") return { ok: false, error: "target is not an Airtable target" };
      const { token, config } = target;
      const tableUrl = `${API}/${encodeURIComponent(config.baseId)}/${encodeURIComponent(config.table)}`;
      const secrets = [event.lead.contact?.email ?? "", event.lead.contact?.phone ?? "", event.lead.participantId, token];

      const call = async (method: "GET" | "POST" | "PATCH", url: string, body?: unknown): Promise<Outcome<unknown>> => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await doFetch(url, {
            method,
            signal: controller.signal,
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              "User-Agent": "openreply-setter/2",
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          });
          if (res.status >= 200 && res.status < 300) return { ok: true, value: await res.json().catch(() => ({})) };
          // 429 / 5xx: just the status, the processor retries.
          if (res.status === 429 || res.status >= 500) return { ok: false, result: { ok: false, status: res.status } };
          const parsed: unknown = await res.json().catch(() => null);
          const error = describeAirtableError(parsed, secrets);
          return { ok: false, result: { ok: false, status: res.status, ...(error ? { error } : {}) } };
        } catch (err) {
          const aborted = controller.signal.aborted;
          const message = aborted ? `timeout after ${timeoutMs} ms` : err instanceof Error ? err.message : String(err);
          return { ok: false, result: { ok: false, error: describeAirtableError({ error: message }, secrets) ?? "request failed" } };
        } finally {
          clearTimeout(timer);
        }
      };

      const find = async (field: string, value: string, lower: boolean): Promise<Outcome<AirtableRecord | null>> => {
        const ref = `{${field}}`;
        const formula = lower ? `LOWER(${ref})=${formulaString(value.toLowerCase())}` : `${ref}=${formulaString(value)}`;
        const res = await call("GET", `${tableUrl}?maxRecords=1&filterByFormula=${encodeURIComponent(formula)}`);
        if (!res.ok) return res;
        const records = (res.value as { records?: AirtableRecord[] }).records;
        return { ok: true, value: Array.isArray(records) && records.length > 0 ? records[0] : null };
      };

      let record: AirtableRecord | null;
      const byId = await find(config.fields.participantId, event.lead.participantId, false);
      if (!byId.ok) return byId.result;
      record = byId.value;
      if (!record && event.lead.username && config.fields.username) {
        const byName = await find(config.fields.username, event.lead.username, true);
        if (!byName.ok) return byName.result;
        record = byName.value;
      }

      const fields = buildAirtableFields(event, config, record);
      const written = record
        ? await call("PATCH", `${tableUrl}/${encodeURIComponent(record.id)}`, { fields, typecast: true })
        : await call("POST", tableUrl, { fields, typecast: true });
      return written.ok ? { ok: true, status: 200 } : written.result;
    },
  };
}
