import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCrmAirtable, buildAirtableFields, formulaString } from "@/lib/setter/adapters/crm-airtable";
import { createCrmPort } from "@/lib/setter/adapters/crm";
import { CrmEventSchema, initialConversationState, type ConversationState, type CrmEvent } from "@/lib/setter/core/types";
import { diffCrmEvents, type CrmDiffContext } from "@/lib/setter/crm/events";
import { projectEvent, projectEvents } from "@/lib/setter/crm/field-policy";
import { resolveCrmTarget } from "@/lib/setter/engine/wire";
import { HarnessCrmAirtableSchema, type AirtableCrmConfig } from "@/lib/setter/harness/schema";
import type { CrmAirtableTarget } from "@/lib/setter/ports/crm";
import { makeTestHarness } from "./fixtures/setter-v2-harness";

const NOW = new Date("2026-12-09T10:00:00.000Z");
const CONSENT = "2026-12-09T09:30:00.000Z";

function ctx(over: Partial<CrmDiffContext> = {}): CrmDiffContext {
  return { stageBefore: "OPEN", stageAfter: "OPEN", client: "eva", account: "eva.cef", participantId: "1784", username: "marta_lopez", now: NOW, newId: randomUUID, ...over };
}
const state = (over: Partial<ConversationState> = {}): ConversationState => ({ ...initialConversationState("conv-1", "V2"), turns: 3, ...over });
const types = (events: { type: string }[]) => events.map((e) => e.type);
const consented = (over: Partial<ConversationState> = {}) => state({ waitlist: { consentAt: CONSENT }, contact: { email: "marta@mail.com", phone: "600123456" }, ...over });

describe("diffCrmEvents: waitlist and updates", () => {
  it("fires lead.waitlist_joined the first turn with consent AND a contact, once", () => {
    const events = diffCrmEvents(state(), consented(), ctx());
    expect(types(events)).toEqual(["lead.waitlist_joined"]);
    expect(events[0].lead.waitlist).toBe(true);
    expect(events[0].lead.contact).toEqual({ email: "marta@mail.com", phone: "600123456", consentAt: CONSENT });
    expect(diffCrmEvents(consented(), consented({ turns: 4 }), ctx())).toEqual([]);
  });

  it("waits for the contact when the consent came first, then fires", () => {
    const onlyConsent = state({ waitlist: { consentAt: CONSENT } });
    expect(types(diffCrmEvents(state(), onlyConsent, ctx()))).toEqual(["lead.updated"]);
    expect(types(diffCrmEvents(onlyConsent, consented(), ctx()))).toEqual(["lead.waitlist_joined"]);
  });

  it("never puts contact in a snapshot without consent", () => {
    const events = diffCrmEvents(state(), state({ contact: { email: "marta@mail.com", phone: null }, categories: { llegadaNavidad: "bien" } }), ctx());
    expect(types(events)).toEqual(["lead.updated"]);
    expect(events[0].lead.contact).toBeUndefined();
    expect(events[0].lead.waitlist).toBeUndefined();
    expect(JSON.stringify(events)).not.toContain("marta@mail.com");
  });

  it("fires lead.updated when categories change and nothing else fires", () => {
    const events = diffCrmEvents(state(), state({ categories: { llegadaNavidad: "bien" } }), ctx());
    expect(types(events)).toEqual(["lead.updated"]);
    expect(events[0].lead.categories).toEqual({ llegadaNavidad: "bien" });
    expect(diffCrmEvents(state(), state(), ctx())).toEqual([]);
  });

  it("does not add lead.updated next to another event of the turn", () => {
    const events = diffCrmEvents(state({ phase: "DESCUBRIMIENTO" }), state({ phase: "CUALIFICACION", categories: { llegadaNavidad: "bien" } }), ctx());
    expect(types(events)).toEqual(["lead.phase_changed"]);
  });

  it("does not count an event the client does not receive as 'another event'", () => {
    const next = state({ phase: "CUALIFICACION", categories: { llegadaNavidad: "bien" } });
    const events = diffCrmEvents(state({ phase: "DESCUBRIMIENTO" }), next, ctx({ enabledEvents: ["lead.created", "lead.stage_changed", "lead.waitlist_joined", "lead.updated"] }));
    expect(types(events)).toEqual(["lead.phase_changed", "lead.updated"]);
  });

  it("lead.created stays the only event and carries categories and the consented contact", () => {
    const events = diffCrmEvents(null, consented({ categories: { llegadaNavidad: "bien" } }), ctx());
    expect(types(events)).toEqual(["lead.created"]);
    expect(events[0].lead.categories).toEqual({ llegadaNavidad: "bien" });
    expect(events[0].lead.contact?.email).toBe("marta@mail.com");
  });
});

describe("field policy: contact, waitlist and categories", () => {
  const policy = {
    allow: ["stage", "offerInterest", "contact", "waitlist"],
    categories: { llegadaNavidad: ["bien", "cansada"], offerInterest: ["guia", "no_encaja"] },
    deny: ["pains", "desires", "objections", "rollingSummary", "sensitiveFlags", "scoreBreakdown", "name", "messages"],
  };
  const joined = (): CrmEvent => diffCrmEvents(state(), consented({ categories: { llegadaNavidad: "cansada" } }), ctx())[0];

  it("keeps contact (with consentAt) and waitlist when allowed", () => {
    const p = projectEvent(joined(), policy);
    expect(p.lead.contact).toEqual({ email: "marta@mail.com", phone: "600123456", consentAt: CONSENT });
    expect(p.lead.waitlist).toBe(true);
    expect(p.lead.categories).toEqual({ llegadaNavidad: "cansada" });
  });

  it("drops contact unless the policy allows it, and waitlist unless allowed", () => {
    const p = projectEvent(joined(), { ...policy, allow: ["stage", "offerInterest"] });
    expect(p.lead.contact).toBeUndefined();
    expect(p.lead.waitlist).toBeUndefined();
    expect(JSON.stringify(p)).not.toContain("marta@mail.com");
    expect(JSON.stringify(p)).not.toContain("600123456");
  });

  it("drops contact when denied, or one channel when only that one is denied", () => {
    expect(projectEvent(joined(), { ...policy, deny: [...policy.deny, "contact"] }).lead.contact).toBeUndefined();
    expect(projectEvent(joined(), { ...policy, deny: [...policy.deny, "phone"] }).lead.contact).toEqual({ email: "marta@mail.com", consentAt: CONSENT });
    expect(projectEvent(joined(), { ...policy, deny: [...policy.deny, "email", "phone"] }).lead.contact).toBeUndefined();
  });

  it("never lets contact through without consent in the event", () => {
    const e = joined();
    const noConsent = { ...e, lead: { ...e.lead, contact: undefined } } as CrmEvent;
    expect(projectEvent(noConsent, policy).lead.contact).toBeUndefined();
    expect(() => CrmEventSchema.parse({ ...e, lead: { ...e.lead, contact: { email: "a@b.com" } } })).toThrow();
  });

  it("drops unknown category values and keys", () => {
    const e = joined();
    const dirty = { ...e, lead: { ...e.lead, categories: { llegadaNavidad: "fatal", diagnostico: "diabetes", offerInterest: "guia" } } } as CrmEvent;
    expect(projectEvent(dirty, policy).lead.categories).toEqual({ offerInterest: "guia" });
  });

  it("pains, desires, objections and the name have no slot in an event", () => {
    const e = joined();
    for (const key of ["pains", "desires", "objections", "name", "rollingSummary"]) {
      expect(() => CrmEventSchema.parse({ ...e, lead: { ...e.lead, [key]: "x" } })).toThrow();
    }
    const p = projectEvent(e, policy);
    expect(Object.keys(p.lead).sort()).toEqual(["categories", "contact", "participantId", "stage", "username", "waitlist"]);
    expect(JSON.stringify(p)).not.toMatch(/pains|desires|objections|rollingSummary/);
  });

  it("projectEvents lets waitlist_joined / updated through only when listed (and waitlist allowed for the first)", () => {
    const crm = { enabled: true, events: ["lead.created", "lead.waitlist_joined", "lead.updated"] as CrmEvent["type"][], fieldPolicy: policy };
    const events = [joined(), diffCrmEvents(state(), state({ categories: { llegadaNavidad: "bien" } }), ctx())[0]];
    expect(types(projectEvents(events, crm as Parameters<typeof projectEvents>[1]))).toEqual(["lead.waitlist_joined", "lead.updated"]);
    expect(types(projectEvents(events, { ...crm, events: ["lead.created"] } as Parameters<typeof projectEvents>[1]))).toEqual([]);
    expect(types(projectEvents(events, { ...crm, fieldPolicy: { ...policy, allow: ["contact"] } } as Parameters<typeof projectEvents>[1]))).toEqual(["lead.updated"]);
    expect(projectEvents(events, { ...crm, enabled: false } as Parameters<typeof projectEvents>[1])).toEqual([]);
  });
});

// ─── Airtable adapter ────────────────────────────────────────────────────────

const CONFIG: AirtableCrmConfig = HarnessCrmAirtableSchema.parse({
  baseId: "app7MaOoGX8npcBkw",
  table: "tbllVZX55nS7cR2S7",
  fields: {
    participantId: "ID de Instagram",
    username: "Instagram",
    score: "Puntuación del lead",
    lastActivity: "Última interacción",
    createdDate: "Fecha de alta",
    email: "Email",
    phone: "WhatsApp",
    consent: "Consentimiento comunicaciones",
    consentDate: "Fecha del consentimiento",
    consentSource: "Fuente del consentimiento",
    waitlist: "Lista de espera enero",
    waitlistDate: "Fecha lista de espera",
    stage: "Etapa",
  },
  onCreate: { Origen: "Instagram DM · NAVIDAD", Etapa: "En conversación", "Campaña o palabra clave": "NAVIDAD" },
  consentSource: "DM de Instagram (setter)",
  categoryFields: { llegadaNavidad: "Cómo llega a Navidad", objetivo2027: "Objetivo 2027", offerInterest: "Interés" },
  multiSelectFields: ["Interés"],
  valueLabels: { offerInterest: { guia_navidad: "Guía de Navidad", programa_enero: "Programa de enero" } },
  waitlistStage: { value: "Interesada enero", onlyFrom: ["Lead", "En conversación", ""] },
});
const TARGET: CrmAirtableTarget = { kind: "airtable", token: "pat-SECRET-TOKEN", config: CONFIG };

interface Call {
  method: string;
  url: string;
  body: { fields: Record<string, unknown>; typecast: boolean } | undefined;
  auth: string | undefined;
}

/** A fake fetch: answers are consumed in order; records every call. */
function fakeFetch(answers: Array<{ status: number; body?: unknown } | Error>) {
  const calls: Call[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(init.body as string) : undefined, auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
    const a = answers.shift();
    if (!a) throw new Error("no more answers");
    if (a instanceof Error) throw a;
    return new Response(a.body === undefined ? "{}" : JSON.stringify(a.body), { status: a.status });
  }) as unknown as typeof fetch;
  return { f, calls };
}

const rec = (fields: Record<string, unknown>, id = "recABC") => ({ records: [{ id, fields }] });
const none = { records: [] };

function waitlistEvent(over: Partial<CrmEvent["lead"]> = {}): CrmEvent {
  const e = diffCrmEvents(state(), consented({ categories: { llegadaNavidad: "cansada", offerInterest: "guia_navidad" } }), ctx())[0];
  return projectEvent(
    { ...e, lead: { ...e.lead, ...over } },
    { allow: ["stage", "score", "offerInterest", "contact", "waitlist"], categories: { llegadaNavidad: ["bien", "cansada"], offerInterest: ["guia_navidad", "programa_enero"] }, deny: ["pains", "desires"] }
  );
}

describe("Airtable adapter", () => {
  it("creates the record when none matches: lookup by id then by username, POST with onCreate, dates and typecast", async () => {
    const { f, calls } = fakeFetch([{ status: 200, body: none }, { status: 200, body: none }, { status: 200, body: { id: "recNEW" } }]);
    const res = await createCrmAirtable({ fetch: f }).deliver(waitlistEvent(), TARGET);
    expect(res.ok).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "POST"]);
    expect(calls[0].url).toBe(
      `https://api.airtable.com/v0/app7MaOoGX8npcBkw/tbllVZX55nS7cR2S7?maxRecords=1&filterByFormula=${encodeURIComponent("{ID de Instagram}='1784'")}`
    );
    expect(decodeURIComponent(calls[1].url)).toContain("LOWER({Instagram})='marta_lopez'");
    expect(calls[2].url).toBe("https://api.airtable.com/v0/app7MaOoGX8npcBkw/tbllVZX55nS7cR2S7");
    expect(calls[2].auth).toBe("Bearer pat-SECRET-TOKEN");
    const body = calls[2].body!;
    expect(body.typecast).toBe(true);
    expect(body.fields).toEqual({
      "ID de Instagram": "1784",
      Instagram: "marta_lopez",
      "Última interacción": "2026-12-09",
      "Cómo llega a Navidad": "cansada",
      Interés: ["Guía de Navidad"],
      Email: "marta@mail.com",
      WhatsApp: "600123456",
      "Consentimiento comunicaciones": true,
      "Fecha del consentimiento": "2026-12-09",
      "Fuente del consentimiento": "DM de Instagram (setter)",
      "Lista de espera enero": true,
      "Fecha lista de espera": "2026-12-09",
      Etapa: "Interesada enero",
      Origen: "Instagram DM · NAVIDAD",
      "Campaña o palabra clave": "NAVIDAD",
      "Fecha de alta": "2026-12-09",
    });
  });

  it("updates the record found by id with PATCH, without onCreate or the creation date", async () => {
    const { f, calls } = fakeFetch([{ status: 200, body: rec({ Etapa: "Lead" }) }, { status: 200 }]);
    const res = await createCrmAirtable({ fetch: f }).deliver(waitlistEvent(), TARGET);
    expect(res.ok).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(["GET", "PATCH"]);
    expect(calls[1].url).toBe("https://api.airtable.com/v0/app7MaOoGX8npcBkw/tbllVZX55nS7cR2S7/recABC");
    expect(calls[1].body!.fields).not.toHaveProperty("Origen");
    expect(calls[1].body!.fields).not.toHaveProperty("Fecha de alta");
    expect(calls[1].body!.fields.Etapa).toBe("Interesada enero");
  });

  it("falls back to the username and links the participant id on that record", async () => {
    const { f, calls } = fakeFetch([{ status: 200, body: none }, { status: 200, body: rec({}, "recUSER") }, { status: 200 }]);
    await createCrmAirtable({ fetch: f }).deliver(waitlistEvent(), TARGET);
    expect(calls[2].method).toBe("PATCH");
    expect(calls[2].url.endsWith("/recUSER")).toBe(true);
    expect(calls[2].body!.fields["ID de Instagram"]).toBe("1784");
  });

  it("merges multiple-select values with the current ones, never replacing them", async () => {
    const { f, calls } = fakeFetch([{ status: 200, body: rec({ Interés: ["Programa de enero", "Guía de Navidad"] }) }, { status: 200 }]);
    await createCrmAirtable({ fetch: f }).deliver(waitlistEvent(), TARGET);
    expect(calls[1].body!.fields.Interés).toEqual(["Programa de enero", "Guía de Navidad"]);
    const next = fakeFetch([{ status: 200, body: rec({ Interés: ["Programa de enero"] }) }, { status: 200 }]);
    await createCrmAirtable({ fetch: next.f }).deliver(waitlistEvent(), TARGET);
    expect(next.calls[1].body!.fields.Interés).toEqual(["Programa de enero", "Guía de Navidad"]);
  });

  it("only moves the stage to the waitlist stage from an allowed one: a buyer keeps hers", async () => {
    const buyer = fakeFetch([{ status: 200, body: rec({ Etapa: "Compradora guía" }) }, { status: 200 }]);
    await createCrmAirtable({ fetch: buyer.f }).deliver(waitlistEvent(), TARGET);
    expect(buyer.calls[1].body!.fields).not.toHaveProperty("Etapa");
    expect(buyer.calls[1].body!.fields["Lista de espera enero"]).toBe(true);

    const empty = fakeFetch([{ status: 200, body: rec({}) }, { status: 200 }]);
    await createCrmAirtable({ fetch: empty.f }).deliver(waitlistEvent(), TARGET);
    expect(empty.calls[1].body!.fields.Etapa).toBe("Interesada enero");
  });

  it("does not overwrite an existing consent or waitlist date", async () => {
    const { f, calls } = fakeFetch([{ status: 200, body: rec({ "Fecha del consentimiento": "2026-12-01", "Fecha lista de espera": "2026-12-01", "Fuente del consentimiento": "otra" }) }, { status: 200 }]);
    await createCrmAirtable({ fetch: f }).deliver(waitlistEvent(), TARGET);
    const fields = calls[1].body!.fields;
    expect(fields).not.toHaveProperty("Fecha del consentimiento");
    expect(fields).not.toHaveProperty("Fecha lista de espera");
    expect(fields).not.toHaveProperty("Fuente del consentimiento");
  });

  it("sends no contact and no consent without consent in the (projected) event, and never an empty value", async () => {
    const plain = projectEvent(diffCrmEvents(state(), state({ categories: { llegadaNavidad: "bien" }, contact: { email: "marta@mail.com", phone: "600123456" }, score: 4 }), ctx())[0], {
      allow: ["score", "contact", "waitlist"],
      categories: { llegadaNavidad: ["bien"] },
      deny: [],
    });
    const { f, calls } = fakeFetch([{ status: 200, body: none }, { status: 200, body: none }, { status: 200 }]);
    await createCrmAirtable({ fetch: f }).deliver(plain, { ...TARGET, config: { ...CONFIG, fields: { ...CONFIG.fields, username: undefined } } });
    const body = JSON.stringify(calls.at(-1)!.body);
    expect(body).not.toContain("marta@mail.com");
    expect(body).not.toContain("600123456");
    const fields = calls.at(-1)!.body!.fields;
    expect(fields).not.toHaveProperty("Email");
    expect(fields).not.toHaveProperty("Consentimiento comunicaciones");
    expect(fields).not.toHaveProperty("Lista de espera enero");
    expect(fields["Puntuación del lead"]).toBe(4);
    for (const v of Object.values(fields)) expect(v === "" || v === null || v === undefined || (Array.isArray(v) && v.length === 0)).toBe(false);
  });

  it("omits fields that are not mapped", () => {
    const fields = buildAirtableFields(waitlistEvent(), { ...CONFIG, fields: { participantId: "ID de Instagram" }, categoryFields: {}, onCreate: {} }, null);
    expect(fields).toEqual({ "ID de Instagram": "1784" });
  });

  it("escapes quotes and backslashes in the formulas", async () => {
    expect(formulaString("o'brien\\x")).toBe("'o\\'brien\\\\x'");
    const { f, calls } = fakeFetch([{ status: 200, body: none }, { status: 200, body: none }, { status: 200 }]);
    await createCrmAirtable({ fetch: f }).deliver(waitlistEvent({ participantId: "1'2\\3", username: "ana'x" }), TARGET);
    expect(decodeURIComponent(calls[0].url)).toContain("{ID de Instagram}='1\\'2\\\\3'");
    expect(decodeURIComponent(calls[1].url)).toContain("LOWER({Instagram})='ana\\'x'");
  });

  it("maps errors: 429 and 5xx only carry the status; other errors carry Airtable's type, trimmed, without values", async () => {
    const retryable = fakeFetch([{ status: 429 }]);
    expect(await createCrmAirtable({ fetch: retryable.f }).deliver(waitlistEvent(), TARGET)).toEqual({ ok: false, status: 429 });
    const down = fakeFetch([{ status: 200, body: none }, { status: 200, body: none }, { status: 503, body: { error: "x" } }]);
    expect(await createCrmAirtable({ fetch: down.f }).deliver(waitlistEvent(), TARGET)).toEqual({ ok: false, status: 503 });

    const bad = fakeFetch([
      { status: 200, body: none },
      { status: 200, body: none },
      { status: 422, body: { error: { type: "INVALID_VALUE_FOR_COLUMN", message: `Field "Email" cannot accept marta@mail.com ${"x".repeat(400)}` } } },
    ]);
    const res = await createCrmAirtable({ fetch: bad.f }).deliver(waitlistEvent(), TARGET);
    expect(res.ok).toBe(false);
    expect(res.status).toBe(422);
    expect(res.error!.startsWith("INVALID_VALUE_FOR_COLUMN: ")).toBe(true);
    expect(res.error!.length).toBeLessThanOrEqual(200);
    expect(res.error).not.toContain("marta@mail.com");

    const denied = fakeFetch([{ status: 403, body: { error: "NOT_AUTHORIZED" } }]);
    expect(await createCrmAirtable({ fetch: denied.f }).deliver(waitlistEvent(), TARGET)).toEqual({ ok: false, status: 403, error: "NOT_AUTHORIZED" });
  });

  it("never throws and never leaks the token: network errors and timeouts come back as ok:false", async () => {
    const boom = fakeFetch([new Error("socket hang up pat-SECRET-TOKEN")]);
    const res = await createCrmAirtable({ fetch: boom.f }).deliver(waitlistEvent(), TARGET);
    expect(res.ok).toBe(false);
    expect(res.error).not.toContain("pat-SECRET-TOKEN");

    const slow = (async (_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;
    const timedOut = await createCrmAirtable({ fetch: slow, timeoutMs: 20 }).deliver(waitlistEvent(), TARGET);
    expect(timedOut).toEqual({ ok: false, error: "timeout after 20 ms" });
  });

  it("the dispatching port routes by target kind and refuses a mismatched one", async () => {
    const { f, calls } = fakeFetch([{ status: 200, body: rec({}) }, { status: 200 }]);
    const port = createCrmPort({ airtable: { fetch: f } });
    expect((await port.deliver(waitlistEvent(), TARGET)).ok).toBe(true);
    expect(calls).toHaveLength(2);
    const hook = fakeFetch([{ status: 200 }]);
    const viaWebhook = createCrmPort({ webhook: { fetch: hook.f } });
    expect((await viaWebhook.deliver(waitlistEvent(), { kind: "webhook", url: "https://n8n.example.com/h", secret: "s" })).ok).toBe(true);
    expect((await createCrmAirtable({ fetch: f }).deliver(waitlistEvent(), { kind: "webhook", url: "https://x.example.com", secret: "s" })).ok).toBe(false);
  });
});

describe("Airtable adapter: setter phase and funnel stage (Nahum)", () => {
  const NAHUM: AirtableCrmConfig = HarnessCrmAirtableSchema.parse({
    baseId: "appIQDYo18ODVungU",
    table: "tblHFQ5TZ2gd1b9Bm",
    fields: { participantId: "ID de Instagram", username: "Instagram", displayName: "Nombre", score: "Puntuación del lead", stage: "Etapa", phase: "Fase del setter" },
    onCreate: { Etapa: "En conversación" },
    categoryFields: { offerInterest: "Programa recomendado" },
    valueLabels: { offerInterest: { integra: "Integra", activa: "Activa tu Metabolismo", no_encaja: "No encaja" } },
    phaseLabels: { DESCUBRIMIENTO: "Descubrimiento", AGENDAR: "Agendar" },
    handedOffPhase: "Traspasado a Nahum",
    stageSync: { labels: { OPEN: "En conversación", LINK_SENT: "Llamada propuesta", CALL_BOOKED: "Llamada agendada" }, onlyFrom: ["", "Lead", "En conversación", "Llamada propuesta"] },
  });
  const ev = (stage: string, phase: CrmEvent["lead"]["phase"], categories: Record<string, string> = {}): CrmEvent =>
    CrmEventSchema.parse({ id: randomUUID(), type: "lead.stage_changed", occurredAt: NOW.toISOString(), client: "nahum", account: "nahummelgar", lead: { participantId: "1784", username: "marta_lopez", stage, phase, score: 6, categories }, previous: {} });

  it("writes the phase label and the program label", () => {
    const out = buildAirtableFields(ev("OPEN", "DESCUBRIMIENTO", { offerInterest: "activa" }), NAHUM, { id: "r", fields: { Etapa: "Lead" } });
    expect(out["Fase del setter"]).toBe("Descubrimiento");
    expect(out["Programa recomendado"]).toBe("Activa tu Metabolismo");
    expect(out.Etapa).toBe("En conversación");
  });

  it("writes the hand-off label while the stage is HANDED_OFF and leaves the stage alone", () => {
    const out = buildAirtableFields(ev("HANDED_OFF", "AGENDAR"), NAHUM, { id: "r", fields: { Etapa: "En conversación" } });
    expect(out["Fase del setter"]).toBe("Traspasado a Nahum");
    expect(out).not.toHaveProperty("Etapa");
  });

  it("fills the display name with the @username only while it is empty", () => {
    expect(buildAirtableFields(ev("OPEN", "DESCUBRIMIENTO"), NAHUM, null).Nombre).toBe("marta_lopez");
    expect(buildAirtableFields(ev("OPEN", "DESCUBRIMIENTO"), NAHUM, { id: "r", fields: { Nombre: "Marta" } })).not.toHaveProperty("Nombre");
  });

  it("skips a phase without a label", () => {
    expect(buildAirtableFields(ev("OPEN", "OBJECIONES"), NAHUM, null)).not.toHaveProperty("Fase del setter");
  });

  it("moves the stage forward, never back and never over a later step", () => {
    expect(buildAirtableFields(ev("LINK_SENT", "AGENDAR"), NAHUM, { id: "r", fields: { Etapa: "En conversación" } }).Etapa).toBe("Llamada propuesta");
    expect(buildAirtableFields(ev("CALL_BOOKED", "AGENDAR"), NAHUM, { id: "r", fields: { Etapa: "Llamada propuesta" } }).Etapa).toBe("Llamada agendada");
    expect(buildAirtableFields(ev("OPEN", "AGENDAR"), NAHUM, { id: "r", fields: { Etapa: "Llamada agendada" } })).not.toHaveProperty("Etapa");
    expect(buildAirtableFields(ev("CALL_BOOKED", "AGENDAR"), NAHUM, { id: "r", fields: { Etapa: "En Activa" } })).not.toHaveProperty("Etapa");
  });

  it("on create, a later stage wins over the onCreate default", () => {
    expect(buildAirtableFields(ev("LINK_SENT", "AGENDAR"), NAHUM, null).Etapa).toBe("Llamada propuesta");
    expect(buildAirtableFields(ev("OPEN", "DESCUBRIMIENTO"), NAHUM, null).Etapa).toBe("En conversación");
  });
});

describe("resolveCrmTarget", () => {
  const harness = (crm: Partial<ReturnType<typeof makeTestHarness>["crm"]>) => {
    const base = makeTestHarness();
    return makeTestHarness({ crm: { ...base.crm, enabled: true, ...crm } });
  };
  const depsFor = (h: ReturnType<typeof makeTestHarness>, crmEnabled = true) =>
    ({
      ports: { store: { loadAccountSettings: async () => ({ instagramAccountId: "a", clientKey: "eva", engine: "V2", pinnedHarnessVersion: null, crmEnabled, canaryNewConversations: false }) } },
      conversations: { accountInfo: async () => ({ username: "eva.cef", instagramId: "ig" }) },
      harnessProvider: { get: async () => h },
    }) as unknown as Parameters<typeof resolveCrmTarget>[1];

  it("builds an Airtable target from the harness and the token in the env var it names", async () => {
    const h = harness({ provider: "airtable", secretEnv: "AIRTABLE_TOKEN__EVA", airtable: CONFIG });
    expect(await resolveCrmTarget("a", depsFor(h), { AIRTABLE_TOKEN__EVA: " pat-1 " })).toEqual({ kind: "airtable", token: "pat-1", config: CONFIG });
  });

  it("is null without the token, the config, crm.enabled or the account switch", async () => {
    const h = harness({ provider: "airtable", secretEnv: "AIRTABLE_TOKEN__EVA", airtable: CONFIG });
    expect(await resolveCrmTarget("a", depsFor(h), {})).toBeNull();
    expect(await resolveCrmTarget("a", depsFor(harness({ provider: "airtable", secretEnv: "AIRTABLE_TOKEN__EVA", airtable: null })), { AIRTABLE_TOKEN__EVA: "t" })).toBeNull();
    expect(await resolveCrmTarget("a", depsFor(harness({ provider: "airtable", secretEnv: "AIRTABLE_TOKEN__EVA", airtable: CONFIG, enabled: false })), { AIRTABLE_TOKEN__EVA: "t" })).toBeNull();
    expect(await resolveCrmTarget("a", depsFor(h, false), { AIRTABLE_TOKEN__EVA: "t" })).toBeNull();
  });

  it("keeps the webhook behaviour (needs url and secret) and tags it", async () => {
    const h = harness({ url: "https://n8n.example.com/h", secretEnv: "HOOK" });
    expect(await resolveCrmTarget("a", depsFor(h), { HOOK: "s" })).toEqual({ kind: "webhook", url: "https://n8n.example.com/h", secret: "s" });
    expect(await resolveCrmTarget("a", depsFor(harness({ url: null, secretEnv: "HOOK" })), { HOOK: "s" })).toBeNull();
  });
});
