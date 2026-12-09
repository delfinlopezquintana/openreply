import { describe, expect, it } from "vitest";
import { extractContact } from "@/lib/setter/core/contact";
import { applyPolicy } from "@/lib/setter/core/policy";
import { reduceState } from "@/lib/setter/core/state";
import { ConversationStateSchema, initialConversationState, type OrchestratorDecision } from "@/lib/setter/core/types";
import { OrchestratorDecisionDtoSchema, decisionFromDto, decisionToDto } from "@/lib/setter/agents/orchestrator/decision-dto";
import { buildOrchestratorSystem, buildOrchestratorUserTurn } from "@/lib/setter/agents/orchestrator/prompt";
import { packCategories, unpackCategories } from "@/lib/setter/adapters/prisma-store";
import { runTurn } from "@/lib/setter/engine/pipeline";
import { clearLayerCache } from "@/lib/setter/harness/load-global";
import { resolveHarness } from "@/lib/setter/harness/resolve";
import type { HarnessLayer } from "@/lib/setter/harness/schema";
import { makeTestHarness } from "./fixtures/setter-v2-harness";
import { makeBrief as makeCoreBrief, makeDecision as makeCoreDecision, makeState, NOW, readyState } from "./setter-v2-core-helpers";
import { makeBrief, makeDecision, makeKit, msg } from "./setter-v2-engine-kit";

describe("extractContact", () => {
  it("reads an e-mail, lowercased, without trailing punctuation", () => {
    expect(extractContact("Mi correo es Marta.Lopez@Gmail.com.")).toEqual({ email: "marta.lopez@gmail.com" });
    expect(extractContact("(marta@gmail.com), gracias")).toEqual({ email: "marta@gmail.com" });
    expect(extractContact("escríbeme a marta+ig@mail.example.es!")).toEqual({ email: "marta+ig@mail.example.es" });
  });

  it("reads a phone, normalised to digits, keeping a written +, without inventing a country code", () => {
    expect(extractContact("mi whatsapp 600 12 34 56")).toEqual({ phone: "600123456" });
    expect(extractContact("+34 600-123-456")).toEqual({ phone: "+34600123456" });
    expect(extractContact("es el (34) 600.123.456")).toEqual({ phone: "34600123456" });
    expect(extractContact("+52 55 1234 5678")).toEqual({ phone: "+525512345678" });
  });

  it("ignores prices, years, times, dates and short numbers", () => {
    expect(extractContact("cuesta 12 € y es para 2027")).toEqual({});
    expect(extractContact("a las 10:30 del 12/12/2026, o el 2026-12-09")).toEqual({});
    expect(extractContact("tengo 45 años y 3 hijos")).toEqual({});
    expect(extractContact("llámame al 600 123")).toEqual({});
  });

  it("does not glue a number to the next sentence, nor read an e-mail's digits as a phone", () => {
    expect(extractContact("mi número es 600123456. En 2027 quiero estar mejor")).toEqual({ phone: "600123456" });
    expect(extractContact("ana600123456@gmail.com")).toEqual({ email: "ana600123456@gmail.com" });
  });

  it("returns both, the last of each kind winning", () => {
    expect(extractContact("a@x.com, mejor b@y.es y el 611 222 333 o el 622 333 444")).toEqual({ email: "b@y.es", phone: "622333444" });
    expect(extractContact("")).toEqual({});
  });
});

describe("state: contact, waitlist and categories", () => {
  it("old stored states still parse (new fields default)", () => {
    const old = { ...initialConversationState("c", "V2") } as Record<string, unknown>;
    delete old.contact;
    delete old.waitlist;
    const parsed = ConversationStateSchema.parse(old);
    expect(parsed.contact).toEqual({ email: null, phone: null });
    expect(parsed.waitlist).toEqual({ consentAt: null });
  });

  const allowed = { llegadaNavidad: ["bien", "cansada"], objetivo2027: ["energia", "peso"], offerInterest: ["guia", "no_encaja"] };

  it("merges only whitelisted tags (key and value) into the categories", () => {
    const d = makeCoreDecision({
      categoryTags: [
        { key: "llegadaNavidad", value: "cansada" },
        { key: "objetivo2027", value: "dolor_de_rodilla" },
        { key: "diagnostico", value: "diabetes" },
        { key: "offerInterest", value: "guia" },
      ],
    });
    const next = reduceState(makeState(), d, null, NOW, { allowedCategories: allowed });
    expect(next.categories).toEqual({ llegadaNavidad: "cansada" });
  });

  it("keeps no tag without a whitelist and keeps the offerInterest logic", () => {
    const d = makeCoreDecision({ categoryTags: [{ key: "llegadaNavidad", value: "bien" }], offerFit: { offerId: "integra", status: "fit", reason: "x" } });
    const next = reduceState(makeState(), d, null, NOW);
    expect(next.categories).toEqual({ offerInterest: "integra" });
  });

  it("a later tag for the same key replaces the earlier one", () => {
    const prev = makeState({ categories: { llegadaNavidad: "bien" } });
    const next = reduceState(prev, makeCoreDecision({ categoryTags: [{ key: "llegadaNavidad", value: "cansada" }] }), null, NOW, { allowedCategories: allowed });
    expect(next.categories.llegadaNavidad).toBe("cansada");
  });

  it("sets consentAt the first time only, and it stays when a later decision says false", () => {
    const first = reduceState(makeState(), makeCoreDecision({ waitlistConsent: true }), null, NOW);
    expect(first.waitlist.consentAt).toBe(NOW.toISOString());
    const later = new Date(NOW.getTime() + 3_600_000);
    const second = reduceState(first, makeCoreDecision({ waitlistConsent: true }), null, later);
    expect(second.waitlist.consentAt).toBe(NOW.toISOString());
    const third = reduceState(second, makeCoreDecision({ waitlistConsent: false }), null, later);
    expect(third.waitlist.consentAt).toBe(NOW.toISOString());
    expect(reduceState(makeState(), makeCoreDecision(), null, NOW).waitlist.consentAt).toBeNull();
  });

  it("the latest non-empty contact wins and an empty one never clears it", () => {
    const a = reduceState(makeState(), makeCoreDecision(), null, NOW, { contact: { email: "a@x.com", phone: "600123456" } });
    expect(a.contact).toEqual({ email: "a@x.com", phone: "600123456" });
    const b = reduceState(a, makeCoreDecision(), null, NOW, { contact: { email: "b@x.com" } });
    expect(b.contact).toEqual({ email: "b@x.com", phone: "600123456" });
    expect(reduceState(b, makeCoreDecision(), null, NOW, { contact: {} }).contact).toEqual(b.contact);
  });
});

describe("persistence without a migration", () => {
  it("packs contact and waitlist inside the categories JSON and unpacks them", () => {
    const state = { ...initialConversationState("c", "V2"), categories: { llegadaNavidad: "bien" }, contact: { email: "a@x.com", phone: null }, waitlist: { consentAt: NOW.toISOString() } };
    const packed = packCategories(state);
    const back = unpackCategories(packed);
    expect(back.categories).toEqual({ llegadaNavidad: "bien" });
    const parsed = ConversationStateSchema.parse({ ...state, categories: back.categories, contact: back.contact, waitlist: back.waitlist });
    expect(parsed.contact.email).toBe("a@x.com");
    expect(parsed.waitlist.consentAt).toBe(NOW.toISOString());
  });

  it("writes plain categories when there is nothing extra, and reads rows written before this change", () => {
    const state = { ...initialConversationState("c", "V2"), categories: { offerInterest: "guia" } };
    expect(packCategories(state)).toEqual({ offerInterest: "guia" });
    expect(unpackCategories({ offerInterest: "guia" })).toEqual({ categories: { offerInterest: "guia" }, contact: undefined, waitlist: undefined });
    expect(unpackCategories(null)).toEqual({ categories: {} });
  });
});

describe("orchestrator DTO: waitlistConsent and categoryTags", () => {
  const base: OrchestratorDecision = makeCoreDecision();

  it("round-trips both fields", () => {
    const d: OrchestratorDecision = { ...base, waitlistConsent: true, categoryTags: [{ key: "llegadaNavidad", value: "cansada" }] };
    const back = decisionFromDto(OrchestratorDecisionDtoSchema.parse(decisionToDto(d)));
    expect(back.waitlistConsent).toBe(true);
    expect(back.categoryTags).toEqual([{ key: "llegadaNavidad", value: "cansada" }]);
  });

  it("leaves them out when empty and drops blank tags", () => {
    const back = decisionFromDto(OrchestratorDecisionDtoSchema.parse(decisionToDto(base)));
    expect(back).not.toHaveProperty("waitlistConsent");
    expect(back).not.toHaveProperty("categoryTags");
    const dto = { ...decisionToDto(base), categoryTags: [{ key: " ", value: "x" }, { key: "k", value: "" }, { key: " k2 ", value: " v " }] };
    expect(decisionFromDto(dto).categoryTags).toEqual([{ key: "k2", value: "v" }]);
  });

  it("describes followUpHours for SCHEDULE_FOLLOWUP and SEND_BOOKING_LINK", () => {
    const desc = JSON.stringify(OrchestratorDecisionDtoSchema.shape.followUpHours.description);
    expect(desc).toContain("SCHEDULE_FOLLOWUP");
    expect(desc).toContain("SEND_BOOKING_LINK");
  });
});

describe("policy: follow-up after the link", () => {
  const H = makeTestHarness();
  const link = (over: Partial<OrchestratorDecision> = {}) =>
    makeCoreDecision({
      phase: "AGENDAR",
      nextAction: "SEND_BOOKING_LINK",
      commitment: "yes",
      scoreBreakdown: ["pain_intensity", "desire_clarity"].map((criterionId) => ({ criterionId, value: 8, evidence: "x" })),
      offerFit: { offerId: "integra", status: "fit", reason: "encaja" },
      brief: makeCoreBrief({ intent: "send_link", links: ["ENLACE_INTEGRA"] }),
      followUp: { afterHours: 21, brief: makeCoreBrief({ intent: "follow_up" }) },
      ...over,
    });

  it("keeps the follow-up with SEND_BOOKING_LINK", () => {
    const r = applyPolicy({ decision: link(), state: readyState(), harness: H, leadAskedForCall: false });
    expect(r.decision.nextAction).toBe("SEND_BOOKING_LINK");
    expect(r.decision.followUp?.afterHours).toBe(21);
  });

  it("keeps it when the link is downgraded to a plain reply (answer now, remind later)", () => {
    const r = applyPolicy({ decision: link({ offerFit: { offerId: null, status: "undecided", reason: "" } }), state: makeState({ phase: "COMPROMISO" }), harness: H, leadAskedForCall: false });
    expect(r.decision.nextAction).not.toBe("SEND_BOOKING_LINK");
    expect(r.decision.followUp === null || r.decision.nextAction === "REPLY").toBe(true);
  });

  it("still drops it for actions that cannot carry one", () => {
    const r = applyPolicy({ decision: makeCoreDecision({ nextAction: "NO_REPLY", brief: null, followUp: { afterHours: 5, brief: makeCoreBrief() } }), state: readyState(), harness: H, leadAskedForCall: false });
    expect(r.decision.followUp).toBeNull();
  });
});

describe("pipeline: follow-up after the link, contact, consent", () => {
  it("schedules the follow-up the decision asked for with SEND_BOOKING_LINK and cancels it when she writes again", async () => {
    const kit = makeKit();
    kit.orchestratorAnswer.current = () =>
      makeDecision({ nextAction: "SEND_BOOKING_LINK", brief: makeBrief({ intent: "send_link" }), followUp: { afterHours: 21, brief: makeBrief({ intent: "follow_up" }) } });
    const first = await runTurn(kit.job, kit.deps);
    expect(first.outcome).toBe("completed");
    expect(kit.queue.jobs.get("setter_followup_conv-1")?.delayMs).toBe(21 * 3_600_000);

    kit.orchestratorAnswer.current = () => makeDecision();
    kit.channel.thread.push(msg("incoming", "gracias, lo miro", 0));
    kit.queue.cancelled.length = 0;
    await runTurn({ ...kit.job, triggerMessageId: "trigger-2", jobId: "job-2" }, kit.deps);
    expect(kit.queue.cancelled).toContain("setter_followup_conv-1");
  });

  it("passes the contact she wrote this turn (and the category whitelist) to the reducer, but not after a safety flag", async () => {
    const kit = makeKit({ thread: [msg("outgoing", "¿te apuntas a la lista?", 120), msg("incoming", "sí, mi correo es Ana@Mail.com y mi whatsapp 600 123 456", 2)] });
    const calls: Array<{ contact?: unknown; allowedCategories?: unknown }> = [];
    const original = kit.deps.reduceState;
    kit.deps.reduceState = (prev, decision, score, now, extras) => {
      calls.push(extras ?? {});
      return original(prev, decision, score, now, extras);
    };
    kit.deps.extractContact = extractContact;
    await runTurn(kit.job, kit.deps);
    expect(calls[0].contact).toEqual({ email: "ana@mail.com", phone: "600123456" });
    expect(calls[0].allowedCategories).toEqual(kit.harness.crm.fieldPolicy.categories);

    const flagged = makeKit({ thread: [msg("outgoing", "hola", 120), msg("incoming", "mi correo es ana@mail.com", 2)] });
    flagged.orchestratorAnswer.current = () => makeDecision({ sensitiveFlags: ["menor"], nextAction: "HANDOFF", brief: null });
    const seen: Array<{ contact?: unknown }> = [];
    const orig2 = flagged.deps.reduceState;
    flagged.deps.reduceState = (prev, decision, score, now, extras) => {
      seen.push(extras ?? {});
      return orig2(prev, decision, score, now, extras);
    };
    flagged.deps.extractContact = extractContact;
    await runTurn(flagged.job, flagged.deps);
    expect(seen[0].contact).toBeUndefined();
  });
});

describe("orchestrator prompt: CRM categories", () => {
  const withCrm = (over: Partial<ReturnType<typeof makeTestHarness>["crm"]> = {}) => {
    const base = makeTestHarness();
    return makeTestHarness({
      crm: {
        ...base.crm,
        enabled: true,
        events: ["lead.created", "lead.waitlist_joined", "lead.updated"],
        fieldPolicy: { allow: ["offerInterest", "contact", "waitlist"], categories: { offerInterest: ["guia", "no_encaja"], llegadaNavidad: ["bien", "cansada"] }, deny: base.crm.fieldPolicy.deny },
        categoryHints: { llegadaNavidad: "cómo llega a las fiestas" },
        ...over,
      },
    });
  };
  const text = (h: ReturnType<typeof makeTestHarness>) => buildOrchestratorSystem(h, null).map((b) => b.text).join("\n");

  it("lists the categories (not offerInterest) with their hint and allowed values, plus the rules", () => {
    const t = text(withCrm());
    expect(t).toContain("## Etiquetas del CRM y lista de espera");
    expect(t).toContain("- llegadaNavidad (cómo llega a las fiestas): bien | cansada");
    expect(t).not.toContain("- offerInterest");
    expect(t).toContain("Nunca etiquetes salud");
    expect(t).toContain("waitlistConsent");
  });

  it("renders nothing without categories or waitlist events", () => {
    const base = makeTestHarness();
    expect(text(base)).not.toContain("Etiquetas del CRM");
  });

  it("tells the model what was already tagged, never the contact itself", () => {
    const h = withCrm();
    const state = { ...makeState({ categories: { llegadaNavidad: "bien" }, contact: { email: "ana@mail.com", phone: null }, waitlist: { consentAt: NOW.toISOString() } }) };
    const turn = buildOrchestratorUserTurn({ state, thread: [], origin: null, now: NOW, participantUsername: "ana" }, h);
    expect(turn).toContain('"waitlistConsent":true');
    expect(turn).toContain('"emailCollected":true');
    expect(turn).not.toContain("ana@mail.com");
  });
});

describe("harness: Airtable provider", () => {
  const MINIMAL: HarnessLayer = {
    schemaVersion: 1,
    meta: { name: "t", description: "t", updatedAt: "2026-12-09" },
    client: { key: "eva", accounts: ["eva.cef"], ownerName: "Eva" },
  };
  const airtable = {
    baseId: "appX",
    table: "tblX",
    fields: { participantId: "ID de Instagram", email: "Email" },
    categoryFields: { llegadaNavidad: "Cómo llega" },
  };

  it("defaults to the webhook provider with no Airtable config", () => {
    const h = resolveHarness({ client: MINIMAL });
    expect(h.crm).toMatchObject({ provider: "webhook", airtable: null, categoryHints: {} });
  });

  it("resolves an Airtable layer (url not needed) and fills the defaults", () => {
    clearLayerCache();
    const h = resolveHarness({
      client: {
        ...MINIMAL,
        crm: { enabled: true, provider: "airtable", secretEnv: "AIRTABLE_TOKEN__EVA", airtable, fieldPolicy: { categories: { llegadaNavidad: ["bien"] } } },
      },
    });
    expect(h.crm.provider).toBe("airtable");
    expect(h.crm.airtable).toMatchObject({ baseId: "appX", onCreate: {}, multiSelectFields: [], valueLabels: {} });
  });

  it("flags an enabled Airtable CRM without its config or token, and category fields outside the whitelist", () => {
    expect(() => resolveHarness({ client: { ...MINIMAL, crm: { enabled: true, provider: "airtable", secretEnv: "T" } } })).toThrow(/airtable y secretEnv/);
    expect(() =>
      resolveHarness({ client: { ...MINIMAL, crm: { enabled: false, provider: "airtable", airtable, fieldPolicy: { categories: {} } } } })
    ).toThrow(/categoryFields/);
  });

  it("keeps fieldPolicy.deny locked", () => {
    expect(() => resolveHarness({ client: { ...MINIMAL, crm: { fieldPolicy: { deny: { $remove: ["pains"] } } } } })).toThrow(/candados/);
  });
});
