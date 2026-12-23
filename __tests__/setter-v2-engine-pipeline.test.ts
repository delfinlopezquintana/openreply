import { describe, expect, it } from "vitest";
import { runTurn } from "@/lib/setter/engine/pipeline";
import { makeTestHarness } from "./fixtures/setter-v2-harness";
import { ACCOUNT_ID, makeBrief, makeDecision, makeKit, msg, transientError, type Kit } from "./setter-v2-engine-kit";

const live = (over: Parameters<typeof makeTestHarness>[0] = {}) => {
  const base = makeTestHarness();
  return makeTestHarness({ ...over, runtime: { ...base.runtime, dryRun: false, ...(over.runtime ?? {}) } });
};

function completed(result: Awaited<ReturnType<typeof runTurn>>) {
  if (result.outcome !== "completed") throw new Error(`expected completed, got ${result.outcome}`);
  return result;
}

describe("runTurn: LIVE happy path", () => {
  it("runs orchestrator and writer, sends each bubble with its own idempotency key, saves everything in one transaction", async () => {
    const kit = makeKit();
    const result = completed(await runTurn(kit.job, kit.deps));

    expect(result.turnOutcome).toBe("SENT");
    expect(result.bubbles).toEqual(["te entiendo 🙌🏻", "¿desde cuándo te pasa?"]);
    expect(kit.channel.sent.map((s) => s.idempotencyKey)).toEqual(["setterv2:job-1:0", "setterv2:job-1:1"]);
    expect(kit.orchestratorCalls).toHaveLength(1);
    expect(kit.writerCalls).toBe(1);

    expect(kit.store.saveCalls).toBe(1);
    const saved = kit.store.turns[0];
    expect(saved.record).toMatchObject({ mode: "LIVE", engine: "V2", outcome: "SENT", triggerMessageId: "trigger-1", phaseBefore: "CONEXION_INICIAL", phaseAfter: "DESCUBRIMIENTO" });
    expect(saved.usage).toHaveLength(2);
    expect(saved.usage.every((u) => typeof (u as { costMicroUsd?: number }).costMicroUsd === "number")).toBe(true);
    const state = kit.store.states.get("conv-1");
    expect(state).toMatchObject({ phase: "DESCUBRIMIENTO", turns: 1, version: 1 });
    expect(saved.legacy).toMatchObject({ phase: "DESCUBRIMIENTO", turnsIncrement: 1, appendSentTexts: ["te entiendo 🙌🏻", "¿desde cuándo te pasa?"] });
    expect(saved.legacy?.appendSentMessageIds).toHaveLength(2);
    expect(kit.alerts.owner).toHaveLength(0);
  });

  it("types a pause between bubbles and releases the lock", async () => {
    const kit = makeKit();
    await runTurn(kit.job, kit.deps);
    expect(kit.clock.sleeps.length).toBeGreaterThanOrEqual(1);
    expect(kit.lock.held()).toEqual([]);
  });

  it("passes the lessons of each agent, split by target", async () => {
    const kit = makeKit();
    kit.store.lessons.push(
      { id: "1", kind: "RULE", text: "No uses 'genial'", reply: null, target: "writer", priority: 1 },
      { id: "2", kind: "RULE", text: "Pregunta antes de ofrecer", reply: null, target: "orchestrator", priority: 1 }
    );
    let writerLessons: string | null = null;
    const original = kit.deps.getWriter(null);
    kit.deps.getWriter = () => ({ ...original, run: async (input, ctx) => ((writerLessons = ctx.lessons), original.run(input, ctx)) });
    await runTurn(kit.job, kit.deps);
    expect(writerLessons).toContain("No uses 'genial'");
    expect(writerLessons).not.toContain("Pregunta antes");
  });

  it("appends the link a harness URL puts in a bubble to linkSent and moves the stage", async () => {
    const kit = makeKit({ harness: live() });
    kit.orchestratorAnswer.current = () =>
      makeDecision({ nextAction: "SEND_BOOKING_LINK", offerFit: { offerId: "integra", status: "fit", reason: "encaja" }, brief: makeBrief({ intent: "send_link", links: ["ENLACE_INTEGRA"] }) });
    kit.writerAnswer.current = () => ["aquí tienes 👉🏻 ENLACE_INTEGRA"];
    await runTurn(kit.job, kit.deps);
    expect(kit.channel.sent[0].text).toContain("https://calendly.com/test/integra");
    expect(kit.store.turns[0].legacy).toMatchObject({ linkSent: true, stage: "LINK_SENT", program: "integra" });
  });
});

describe("runTurn: guards", () => {
  it("returns locked_retry when someone holds the conversation, without touching anything", async () => {
    const kit = makeKit();
    const held = await kit.lock.acquire(`setter:lock:${ACCOUNT_ID}:p1`, 60_000);
    const result = await runTurn(kit.job, kit.deps);
    expect(result).toEqual({ outcome: "locked_retry" });
    expect(kit.orchestratorCalls).toHaveLength(0);
    expect(kit.store.saveCalls).toBe(0);
    await held!.release();
  });

  it("the same trigger twice: the second is a duplicate, nothing is sent again", async () => {
    const kit = makeKit();
    completed(await runTurn(kit.job, kit.deps));
    const sentBefore = kit.channel.sent.length;
    const again = await runTurn({ ...kit.job, jobId: "job-2" }, kit.deps);
    expect(again).toEqual({ outcome: "duplicate" });
    expect(kit.channel.sent).toHaveLength(sentBefore);
    expect(kit.orchestratorCalls).toHaveLength(1);
    expect(kit.store.turns).toHaveLength(1);
  });

  it("another mode on the same trigger is not a duplicate", async () => {
    const kit = makeKit();
    completed(await runTurn(kit.job, kit.deps));
    const shadow = await runTurn({ ...kit.job, mode: "SHADOW" }, kit.deps);
    expect(shadow.outcome).toBe("completed");
  });

  it("skips outside Meta's 24 h window", async () => {
    const kit = makeKit({ thread: [msg("outgoing", "hola", 3000), msg("incoming", "hola!", 25 * 60)] });
    expect(await runTurn(kit.job, kit.deps)).toEqual({ outcome: "skipped", reason: "outside_24h_window" });
    expect(kit.channel.sent).toHaveLength(0);
  });

  it("defers instead of sleeping for hours when business hours are closed", async () => {
    const base = live();
    const harness = live({ runtime: { ...base.runtime, businessHours: { tz: "Europe/Madrid", days: [1, 2, 3, 4, 5], from: "09:00", to: "11:00", outside: "delay" } } });
    // 10:00Z is 11:00 Madrid: closed. Opens tomorrow 09:00 local = 08:00Z, 22 h later; her message is recent.
    const kit = makeKit({ harness });
    const result = await runTurn(kit.job, kit.deps);
    expect(result.outcome).toBe("deferred");
    expect(result.outcome === "deferred" && result.delayMs).toBe(22 * 3_600_000);
    expect(kit.orchestratorCalls).toHaveLength(0);
  });

  it("uses the thread snapshot instead of asking the channel", async () => {
    const kit = makeKit();
    await runTurn({ ...kit.job, threadSnapshot: [msg("outgoing", "hola", 60), msg("incoming", "snapshot", 1)] }, kit.deps);
    expect(kit.channel.fetchCount).toBe(0);
    expect(kit.orchestratorCalls[0].thread.at(-1)?.text).toBe("snapshot");
  });
});

describe("runTurn: safety net", () => {
  it("a crisis message makes no LLM call, sends the harness text and alerts the owner as urgent", async () => {
    const kit = makeKit({ thread: [msg("outgoing", "hola", 60), msg("incoming", "a veces pienso en el suicidio", 1)] });
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(kit.orchestratorCalls).toHaveLength(0);
    expect(kit.writerCalls).toBe(0);
    expect(result.turnOutcome).toBe("HANDOFF");
    expect(kit.channel.sent[0].text).toContain("112");
    expect(kit.alerts.owner[0].message.urgent).toBe(true);
    expect(kit.store.turns[0].legacy).toMatchObject({ status: "HANDED_OFF", stage: "HANDED_OFF" });
  });

  it("in a shadow run the safety net sends nothing", async () => {
    const kit = makeKit({ mode: "SHADOW", thread: [msg("outgoing", "hola", 60), msg("incoming", "a veces pienso en el suicidio", 1)] });
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(result.turnOutcome).toBe("SHADOWED");
    expect(kit.channel.sent).toHaveLength(0);
    expect(kit.alerts.owner).toHaveLength(0);
  });
});

describe("runTurn: validators", () => {
  it("repairs once when the first draft breaks a hard rule", async () => {
    const kit = makeKit();
    kit.writerAnswer.current = () => ["esto es PROHIBIDO"];
    kit.repairAnswer.current = ["así sí 🙌🏻"];
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(kit.repairCalls).toBe(1);
    expect(result.bubbles).toEqual(["así sí 🙌🏻"]);
    expect(kit.store.turns[0].record.repaired).toBe(true);
    expect(kit.store.turns[0].usage.map((u) => u.agent)).toEqual(["orchestrator", "writer", "repair"]);
  });

  it("LIVE: still hard after the repair means a hand-off for 'validator', nothing is sent", async () => {
    const kit = makeKit();
    kit.writerAnswer.current = () => ["PROHIBIDO"];
    kit.repairAnswer.current = ["PROHIBIDO otra vez"];
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(result.turnOutcome).toBe("HANDOFF");
    expect(kit.channel.sent).toHaveLength(0);
    expect(kit.alerts.owner[0].message.text).toContain("validator");
    expect(kit.store.turns[0].record.validation.ok).toBe(false);
  });

  const withCodes = (kit: ReturnType<typeof makeKit>, rules: Record<string, RegExp>) => {
    kit.deps.validateBubbles = (bubbles) => {
      const violations = bubbles.flatMap((b, i) =>
        Object.entries(rules).filter(([, re]) => re.test(b)).map(([code]) => ({ code, message: code, severity: "hard" as const, bubbleIndex: i }))
      );
      return { ok: violations.length === 0, violations };
    };
  };

  it("LIVE: a style violation that survives the repairs is sent, never a silent hand-off", async () => {
    const kit = makeKit();
    withCodes(kit, { compound_question: / y qué / });
    kit.writerAnswer.current = () => ["Desde cuándo te pasa y qué has probado?"];
    kit.repairAnswer.current = ["Desde cuándo te pasa y qué has probado?"];
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(result.turnOutcome).not.toBe("HANDOFF");
    expect(kit.channel.sent).toHaveLength(1);
    expect(kit.repairCalls).toBe(2);
    expect(kit.store.turns[0].record.validation.ok).toBe(false);
  });

  it("LIVE: a banned sentence that survives is dropped and the rest goes out", async () => {
    const kit = makeKit();
    withCodes(kit, { banned_phrase: /PROHIBIDO/ });
    kit.writerAnswer.current = () => ["PROHIBIDO"];
    kit.repairAnswer.current = ["Te entiendo mucho. Esto es PROHIBIDO. Cómo estás hoy?"];
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(result.bubbles).toEqual(["Te entiendo mucho. Cómo estás hoy?"]);
    expect(kit.store.turns[0].record.validation.ok).toBe(true);
  });

  it("LIVE: if the second repair fails, the draft at hand still goes out", async () => {
    const kit = makeKit();
    withCodes(kit, { compound_question: / y qué / });
    kit.writerAnswer.current = () => ["Desde cuándo te pasa y qué has probado?"];
    kit.repairAnswer.current = ["Desde cuándo y qué has probado?"];
    const repair = kit.deps.repairWriterOutput;
    let calls = 0;
    kit.deps.repairWriterOutput = async (...args) => {
      if (++calls === 2) throw new Error("down");
      return repair(...args);
    };
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(result.bubbles).toEqual(["Desde cuándo y qué has probado?"]);
    expect(kit.channel.sent).toHaveLength(1);
  });

  it("DRY_RUN: a failing draft is recorded, not replaced by a hand-off", async () => {
    const kit = makeKit({ mode: "DRY_RUN" });
    kit.writerAnswer.current = () => ["PROHIBIDO"];
    kit.repairAnswer.current = ["PROHIBIDO"];
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(result.turnOutcome).toBe("DRAFTED");
    expect(kit.store.turns[0].record.validation.ok).toBe(false);
    expect(kit.store.turns[0].record.bubbles).toEqual(["PROHIBIDO"]);
  });
});

describe("runTurn: run modes", () => {
  it("DRY_RUN sends nothing, records the legacy draft and mails the reviewer", async () => {
    const kit = makeKit({ mode: "DRY_RUN" });
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(result.turnOutcome).toBe("DRAFTED");
    expect(kit.channel.sent).toHaveLength(0);
    expect(kit.drafts.recorded[0]).toMatchObject({ conversationId: "conv-1", reply: { mensajes: ["te entiendo 🙌🏻", "¿desde cuándo te pasa?"], accion: "seguir" }, context: ["piloto automático total"] });
    const mail = kit.alerts.reviewer[0].message;
    expect(mail.subject).toContain("[PRUEBA]");
    expect(mail.links?.map((l) => l.label)).toEqual(["Aprobar o corregir", "Reglas aprendidas", "Abrir el DM"]);
    expect(kit.alerts.owner).toHaveLength(0);
    // The conversation keeps its real legacy columns; the v2 state does advance for continuity.
    expect(kit.store.turns[0].legacy).toBeNull();
    expect(kit.store.states.get("conv-1")?.turns).toBe(1);
  });

  it("DRY_RUN puts earlier drafts back into the thread the orchestrator reads", async () => {
    const kit = makeKit({ mode: "DRY_RUN" });
    kit.directory.drafts = [msg("outgoing", "borrador anterior", 30, { sentVia: "draft" })];
    await runTurn(kit.job, kit.deps);
    expect(kit.orchestratorCalls[0].thread.map((m) => m.text)).toContain("borrador anterior");
  });

  it("SHADOW does nothing visible but still records the turn and a SHADOW state", async () => {
    const kit = makeKit({ mode: "SHADOW" });
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(result.turnOutcome).toBe("SHADOWED");
    expect(kit.channel.sent).toHaveLength(0);
    expect(kit.alerts.owner).toHaveLength(0);
    expect(kit.alerts.reviewer).toHaveLength(0);
    expect(kit.drafts.recorded).toHaveLength(0);
    expect(kit.store.turns[0].legacy).toBeNull();
    expect(kit.store.states.get("conv-1")?.engine).toBe("SHADOW");
  });
});

describe("runTurn: sending", () => {
  it("stops when the owner types by hand and marks the conversation as the owner's", async () => {
    const kit = makeKit();
    kit.channel.ownerTypesAfter = 1;
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(kit.channel.sent).toHaveLength(1);
    expect(result.turnOutcome).toBe("OWNER_TOOK_OVER");
    expect(kit.store.turns[0].legacy).toMatchObject({ status: "OWNER_TOOK_OVER", statusReason: "owner_typed", stage: "HANDED_OFF" });
  });

  it("owner already there before the first bubble: nothing sent and the state is not advanced", async () => {
    const kit = makeKit();
    kit.channel.ownerWrote = true;
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(kit.channel.sent).toHaveLength(0);
    expect(result.turnOutcome).toBe("OWNER_TOOK_OVER");
    expect(kit.store.states.size).toBe(0);
  });

  it("a 4xx refusal from Instagram becomes a hand-off, a 5xx is rethrown", async () => {
    const refused = makeKit();
    refused.channel.failNextSendWith = Object.assign(new Error("blocked"), { code: 403 });
    const result = completed(await runTurn(refused.job, refused.deps));
    expect(result.turnOutcome).toBe("HANDOFF");
    expect(refused.alerts.owner[0].message.text).toContain("error 403");

    const broken = makeKit();
    broken.channel.failNextSendWith = Object.assign(new Error("boom"), { code: 502 });
    await expect(runTurn(broken.job, broken.deps)).rejects.toThrow("boom");
    expect(broken.lock.held()).toEqual([]);
  });
});

describe("runTurn: actions", () => {
  it("NO_REPLY sends nothing and writes no message", async () => {
    const kit = makeKit();
    kit.orchestratorAnswer.current = () => makeDecision({ nextAction: "NO_REPLY", brief: null });
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(result.turnOutcome).toBe("NO_REPLY");
    expect(kit.writerCalls).toBe(0);
  });

  it("PROPOSE_SLOTS asks the calendar and gives the writer the slots", async () => {
    const kit = makeKit();
    kit.calendar.respond(["jue 10 dic, 10:00", "vie 11 dic, 17:30"]);
    kit.orchestratorAnswer.current = () =>
      makeDecision({ nextAction: "PROPOSE_SLOTS", offerFit: { offerId: "integra", status: "fit", reason: "" }, brief: makeBrief({ intent: "propose_slots" }) });
    let seenSlots: string[] = [];
    const original = kit.deps.getWriter(null);
    kit.deps.getWriter = () => ({ ...original, run: async (input, ctx) => ((seenSlots = input.brief.slots), original.run(input, ctx)) });
    await runTurn(kit.job, kit.deps);
    expect(seenSlots).toEqual(["jue 10 dic, 10:00", "vie 11 dic, 17:30"]);
    expect(kit.calendar.requests[0]).toMatchObject({ offerId: "integra", linkPlaceholder: "ENLACE_INTEGRA", timeZone: "Europe/Madrid" });
  });

  it("PROPOSE_SLOTS with no free slots falls back to SEND_BOOKING_LINK with the link", async () => {
    const kit = makeKit();
    kit.calendar.respond(new Error("calendly down"));
    kit.orchestratorAnswer.current = () =>
      makeDecision({ nextAction: "PROPOSE_SLOTS", offerFit: { offerId: "integra", status: "fit", reason: "" }, brief: makeBrief({ intent: "propose_slots" }) });
    kit.writerAnswer.current = () => ["mira 👉🏻 ENLACE_INTEGRA"];
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(result.action).toBe("SEND_BOOKING_LINK");
    expect(kit.channel.sent[0].text).toContain("calendly.com/test/integra");
    expect(kit.store.turns[0].legacy?.stage).toBe("LINK_SENT");
  });

  it("REQUEST_SLOT sends the confirmation and gives the owner the booking details, never health facts", async () => {
    const kit = makeKit();
    kit.orchestratorAnswer.current = () =>
      makeDecision({
        nextAction: "REQUEST_SLOT",
        offerFit: { offerId: "integra", status: "fit", reason: "" },
        booking: { offerId: "integra", availabilityText: "martes por la tarde", timeZone: "Madrid", email: "ana@example.com" },
        reason: "pide la llamada",
        facts: { pains: [{ id: "colon", text: "colon irritable", intensity: 4, evidence: "me duele", status: "new" }], desires: [], objections: [] },
      });
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(result.turnOutcome).toBe("BOOKING_REQUESTED");
    const mail = kit.alerts.owner[0].message;
    expect(mail.details).toEqual(expect.arrayContaining(["Disponibilidad: martes por la tarde", "Zona horaria: Madrid", "Correo: ana@example.com"]));
    expect(JSON.stringify(mail)).not.toContain("colon");
    expect(mail.links?.map((l) => l.label)).toEqual(["Llamada confirmada / No encaja", "Abrir el DM"]);
    expect(kit.store.turns[0].legacy?.stage).toBe("SLOT_REQUESTED");
  });

  it("HANDOFF is silent (even with a brief) and alerts the owner with the reason", async () => {
    const kit = makeKit();
    kit.orchestratorAnswer.current = () => makeDecision({ nextAction: "HANDOFF", reason: "pide hablar con una persona", brief: makeBrief({ intent: "handoff_message" }) });
    kit.writerAnswer.current = () => ["te paso con Nahum"];
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(result.turnOutcome).toBe("HANDOFF");
    expect(kit.channel.sent).toHaveLength(0);
    expect(kit.alerts.owner[0].message.text).toContain("pide hablar con una persona");
  });

  it("the owner notice goes to the owner while the setter carries on", async () => {
    const kit = makeKit();
    kit.orchestratorAnswer.current = () => makeDecision({ ownerNotice: "toma medicación" });
    await runTurn(kit.job, kit.deps);
    expect(kit.alerts.owner[0].message.text).toContain("toma medicación");
    expect(kit.channel.sent).toHaveLength(2);
  });

  it("a writing action without a brief ends in an ERROR turn that keeps the conversation active, not in a crash", async () => {
    const kit = makeKit();
    kit.orchestratorAnswer.current = () => makeDecision({ brief: null });
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(result.turnOutcome).toBe("ERROR");
    expect(result.action).toBe("NO_REPLY");
    expect(kit.alerts.owner).toHaveLength(0);
    expect(kit.alerts.reviewer).toHaveLength(1);
    expect(kit.store.turns[0].legacy).toBeNull();
    expect(kit.store.turns[0].record.error).toContain("brief");
  });
});

describe("runTurn: errors", () => {
  it("a transient error is retried inside the call, then rethrown for BullMQ, with nothing saved", async () => {
    const kit = makeKit();
    let calls = 0;
    kit.orchestratorAnswer.current = () => {
      calls++;
      throw transientError();
    };
    await expect(runTurn(kit.job, kit.deps)).rejects.toThrow("overloaded");
    expect(calls).toBe(3);
    expect(kit.store.saveCalls).toBe(0);
    expect(kit.alerts.owner).toHaveLength(0);
    expect(kit.lock.held()).toEqual([]);
  });

  it("a transient error that recovers on retry just works", async () => {
    const kit = makeKit();
    let calls = 0;
    kit.orchestratorAnswer.current = () => {
      if (++calls === 1) throw transientError();
      return makeDecision();
    };
    expect(completed(await runTurn(kit.job, kit.deps)).turnOutcome).toBe("SENT");
  });

  it("on the final attempt a transient error keeps the conversation active and alerts the reviewer, never the owner", async () => {
    const kit = makeKit();
    kit.orchestratorAnswer.current = () => {
      throw transientError();
    };
    const result = completed(await runTurn({ ...kit.job, finalAttempt: true }, kit.deps));
    expect(result.turnOutcome).toBe("ERROR");
    expect(kit.alerts.owner).toHaveLength(0);
    expect(kit.alerts.reviewer[0].message.text).toContain("error técnico");
    expect(kit.alerts.reviewer[0].message.text).toContain("sigue activa");
    expect(kit.store.turns[0].legacy).toBeNull();
    expect(kit.channel.sent).toHaveLength(0);
  });

  it("a non-transient error (expired key, bad schema) fails at once, without hand-off", async () => {
    const kit = makeKit();
    kit.orchestratorAnswer.current = () => {
      throw new Error("OpenRouter 401: API key expired.");
    };
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(result.turnOutcome).toBe("ERROR");
    expect(kit.alerts.owner).toHaveLength(0);
    expect(kit.alerts.reviewer).toHaveLength(1);
    expect(kit.alerts.reviewer[0].message.details?.join(" ")).toContain("401");
    expect(kit.store.turns[0].legacy).toBeNull();
  });

  it("an outage alerts the reviewer once an hour per account, not once per message", async () => {
    const kit = makeKit();
    kit.orchestratorAnswer.current = () => {
      throw new Error("OpenRouter 401: API key expired.");
    };
    await runTurn(kit.job, kit.deps);
    await runTurn({ ...kit.job, triggerMessageId: "otro-mensaje" }, kit.deps);
    expect(kit.store.turns).toHaveLength(2);
    expect(kit.alerts.reviewer).toHaveLength(1);
  });
});

describe("runTurn: state, CRM and follow-up", () => {
  const crmHarness = () => {
    const base = live();
    return live({ crm: { ...base.crm, enabled: true } });
  };
  const crmKit = (): Kit => {
    const kit = makeKit({ harness: crmHarness() });
    kit.store.settings.set(ACCOUNT_ID, { ...kit.store.settings.get(ACCOUNT_ID)!, crmEnabled: true });
    return kit;
  };

  it("queues the CRM events in the same transaction when the harness and the account allow it", async () => {
    const kit = crmKit();
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(kit.store.outbox.map((o) => o.event.type)).toEqual(["lead.created"]);
    expect(kit.store.outbox[0].dedupeKey).toBe("conv-1:lead.created:trigger-1");
    expect(result.outboxIds).toHaveLength(1);
    expect(kit.store.saveCalls).toBe(1);
  });

  it("queues nothing when the account has the CRM off, or in dry run", async () => {
    const off = makeKit({ harness: crmHarness() });
    await runTurn(off.job, off.deps);
    expect(off.store.outbox).toHaveLength(0);

    const dry = crmKit();
    await runTurn({ ...dry.job, mode: "DRY_RUN" }, dry.deps);
    expect(dry.store.outbox).toHaveLength(0);
  });

  it("rebases once when the state changed under the turn", async () => {
    const kit = makeKit();
    kit.store.conflictNext = 1;
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(result.turnOutcome).toBe("SENT");
    expect(kit.store.saveCalls).toBe(2);
    expect(kit.store.turns).toHaveLength(1);
  });

  it("schedules the follow-up the decision asked for, clamped to the harness limits", async () => {
    const kit = makeKit();
    kit.orchestratorAnswer.current = () => makeDecision({ nextAction: "SCHEDULE_FOLLOWUP", brief: null, followUp: { afterHours: 2, brief: makeBrief({ intent: "follow_up" }) } });
    const result = completed(await runTurn(kit.job, kit.deps));
    expect(result.turnOutcome).toBe("FOLLOWUP_SCHEDULED");
    expect(kit.queue.jobs.get("setter_followup_conv-1")?.delayMs).toBe(20 * 3_600_000);
    expect(kit.queue.jobs.get("setter_followup_conv-1")?.job).toMatchObject({ accountConnectionId: ACCOUNT_ID, instagramAccountId: "ig1", conversationId: "conv-1", participantId: "p1" });
    expect(result.followUpAt?.getTime()).toBe(kit.clock.now().getTime() + 20 * 3_600_000);
  });

  it("does not schedule beyond the follow-up maximum or outside the 24 h window, and cancels the pending one instead", async () => {
    const kit = makeKit({ thread: [msg("incoming", "hola", 600), msg("outgoing", "te contesto", 590), msg("outgoing", "¿sigues por ahí?", 100), msg("incoming", "sí", 1)] });
    kit.orchestratorAnswer.current = () => makeDecision({ nextAction: "SCHEDULE_FOLLOWUP", brief: null, followUp: { afterHours: 21, brief: makeBrief() } });
    await runTurn(kit.job, kit.deps);
    // She wrote 1 minute ago so the window is open, but 21 h is inside it: scheduled.
    expect(kit.queue.jobs.size).toBe(1);

    const old = makeKit({ thread: [msg("incoming", "hola", 600), msg("outgoing", "te contesto", 590), msg("outgoing", "¿sigues por ahí?", 100)] });
    old.orchestratorAnswer.current = () => makeDecision({ nextAction: "SCHEDULE_FOLLOWUP", brief: null, followUp: { afterHours: 21, brief: makeBrief() } });
    await runTurn(old.job, old.deps);
    // Her last message is 10 h old: 21 h more would leave Meta's window.
    expect(old.queue.jobs.size).toBe(0);
    expect(old.queue.cancelled).toContain("setter_followup_conv-1");
  });

  it("cancels a pending follow-up when the turn does not schedule another (the person wrote again)", async () => {
    const kit = makeKit();
    await runTurn(kit.job, kit.deps);
    expect(kit.queue.cancelled).toEqual(["setter_followup_conv-1"]);
  });

  it("carries the state version: a second turn on the same conversation updates version 1 to 2", async () => {
    const kit = makeKit();
    await runTurn(kit.job, kit.deps);
    kit.channel.thread.push(msg("incoming", "otra cosa", 0));
    await runTurn({ ...kit.job, triggerMessageId: "trigger-2", jobId: "job-2" }, kit.deps);
    expect(kit.store.states.get("conv-1")).toMatchObject({ version: 2, turns: 2 });
    expect(kit.orchestratorCalls[1].state.version).toBe(1);
  });
});
