/**
 * Test kit for the setter v2 engine: simple fake implementations of every EngineDeps function
 * (policy, state, validators, agents…) plus the fake ports, so a whole turn runs in memory.
 * Not a test file (no `.test.ts`): imported by the setter-v2-engine-* tests.
 */

import { createFakeAlerts } from "@/lib/setter/adapters/fake/alerts";
import { createFakeCalendar } from "@/lib/setter/adapters/fake/calendar";
import { createFakeChannel } from "@/lib/setter/adapters/fake/channel";
import { createFakeClock } from "@/lib/setter/adapters/fake/clock";
import { createFakeLock } from "@/lib/setter/adapters/fake/lock";
import { createFakeDirectory, createFakeDrafts, createFakeFollowUpQueue, createFakeStore, fakeLinks } from "@/lib/setter/adapters/fake/store";
import type { Specialist } from "@/lib/setter/agents/types";
import type { ConversationState, CrmEvent, OrchestratorDecision, WriterBrief, WriterOutput } from "@/lib/setter/core/types";
import type { EngineDeps, OrchestratorInputLike, TurnJob } from "@/lib/setter/engine/deps";
import type { EffectiveHarness } from "@/lib/setter/harness/schema";
import type { Ports } from "@/lib/setter/ports";
import type { ThreadMessage } from "@/lib/setter/thread";
import { makeTestHarness } from "./fixtures/setter-v2-harness";

export const NOW = new Date("2026-12-09T10:00:00Z");
export const ACCOUNT_ID = "acc1";
export const PARTICIPANT_ID = "p1";

export function makeBrief(over: Partial<WriterBrief> = {}): WriterBrief {
  return {
    intent: "reply",
    goal: "Seguir la conversación",
    acknowledge: "",
    keyPoints: ["algo"],
    question: "¿desde cuándo te pasa?",
    facts: [],
    links: [],
    slots: [],
    nameAction: "none",
    addressAs: null,
    greeting: "none",
    tone: "cercano",
    maxBubbles: 3,
    mustAvoid: [],
    ...over,
  };
}

export function makeDecision(over: Partial<OrchestratorDecision> = {}): OrchestratorDecision {
  return {
    phase: "DESCUBRIMIENTO",
    phaseReason: "sigue descubriendo",
    scoreBreakdown: [],
    facts: { pains: [], desires: [], objections: [] },
    offerFit: { offerId: null, status: "undecided", reason: "" },
    commitment: "not_asked",
    name: { candidate: null, status: "unknown" },
    sensitiveFlags: [],
    nextAction: "REPLY",
    specialist: null,
    brief: makeBrief(),
    booking: null,
    followUp: null,
    ownerNotice: null,
    reason: "sigue",
    rollingSummary: "resumen",
    ...over,
  };
}

export function ago(minutes: number, from: Date = NOW): Date {
  return new Date(from.getTime() - minutes * 60_000);
}

let seq = 0;
export function msg(direction: ThreadMessage["direction"], text: string, minutesAgo: number, extra: Partial<ThreadMessage> = {}): ThreadMessage {
  return { id: `m${++seq}`, direction, text, createdAt: ago(minutesAgo), sentVia: null, hasAttachments: false, ...extra };
}

export interface Kit {
  deps: EngineDeps;
  harness: EffectiveHarness;
  channel: ReturnType<typeof createFakeChannel>;
  store: ReturnType<typeof createFakeStore>;
  directory: ReturnType<typeof createFakeDirectory>;
  alerts: ReturnType<typeof createFakeAlerts>;
  calendar: ReturnType<typeof createFakeCalendar>;
  clock: ReturnType<typeof createFakeClock>;
  lock: ReturnType<typeof createFakeLock>;
  queue: ReturnType<typeof createFakeFollowUpQueue>;
  drafts: ReturnType<typeof createFakeDrafts>;
  /** What the fake orchestrator answers (mutable). */
  orchestratorAnswer: { current: (input: OrchestratorInputLike) => OrchestratorDecision | Promise<OrchestratorDecision> };
  /** What the fake writer answers (mutable). */
  writerAnswer: { current: (call: number) => string[] };
  repairAnswer: { current: string[] };
  orchestratorCalls: OrchestratorInputLike[];
  writerCalls: number;
  repairCalls: number;
  job: TurnJob;
}

export interface KitOptions {
  harness?: EffectiveHarness;
  thread?: ThreadMessage[];
  mode?: TurnJob["mode"];
}

const isTransient = (e: unknown): boolean => e instanceof Error && e.name === "LlmTransientError";

export function transientError(): Error {
  const e = new Error("overloaded");
  e.name = "LlmTransientError";
  return e;
}

export function makeKit(options: KitOptions = {}): Kit {
  const harness = options.harness ?? makeTestHarness({ runtime: { ...makeTestHarness().runtime, dryRun: false } });
  const clock = createFakeClock(NOW);
  const channel = createFakeChannel(options.thread ?? [msg("outgoing", "hola! 🙂 ¿qué te trajo por aquí?", 120), msg("incoming", "piloto automático total", 2)], () => clock.now());
  const store = createFakeStore();
  store.settings.set(ACCOUNT_ID, { instagramAccountId: ACCOUNT_ID, clientKey: "testclient", engine: "V2", pinnedHarnessVersion: null, crmEnabled: false, canaryNewConversations: false });
  const directory = createFakeDirectory(() => clock.now());
  directory.accounts.set(ACCOUNT_ID, { username: "test.client", instagramId: "ig1" });
  const alerts = createFakeAlerts();
  const calendar = createFakeCalendar([]);
  const lock = createFakeLock(() => clock.now().getTime());
  const queue = createFakeFollowUpQueue();
  const drafts = createFakeDrafts();

  const orchestratorAnswer: Kit["orchestratorAnswer"] = { current: () => makeDecision() };
  const writerAnswer: Kit["writerAnswer"] = { current: () => ["te entiendo 🙌🏻", "¿desde cuándo te pasa?"] };
  const repairAnswer: Kit["repairAnswer"] = { current: ["versión corregida"] };
  const orchestratorCalls: OrchestratorInputLike[] = [];
  const counters = { writer: 0, repair: 0 };

  const usage = (agent: string) => ({ agent, model: "m", inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, latencyMs: 5 });
  const orchestrator: Specialist<OrchestratorInputLike, OrchestratorDecision> = {
    id: "orchestrator",
    agent: "orchestrator",
    async run(input) {
      orchestratorCalls.push(input);
      return { output: await orchestratorAnswer.current(input), usage: [usage("orchestrator")] };
    },
  };
  const writer: Specialist<{ brief: WriterBrief; recent: ThreadMessage[]; ownerName: string }, WriterOutput> = {
    id: "dm_writer",
    agent: "writer",
    async run() {
      counters.writer++;
      return { output: { bubbles: writerAnswer.current(counters.writer), selfCheck: "ok" }, usage: [usage("writer")] };
    },
  };

  const ports: Ports = {
    llm: { parse: () => Promise.reject(new Error("the fake agents never call the LLM")) },
    channel,
    calendar,
    alerts,
    crm: { deliver: async () => ({ ok: true }) },
    store,
    lock,
    clock,
  };

  const deps: EngineDeps = {
    ports,
    conversations: directory,
    followUpQueue: queue,
    drafts,
    links: fakeLinks,
    options: { retryDelaysMs: [10, 20], renewEveryMs: 10_000 },
    random: () => 0.5,
    newId: () => crypto.randomUUID(),
    harnessProvider: { get: async () => harness },

    applyPolicy: ({ decision }) => ({ decision, score: 6, overrides: [] }),
    reduceState: (prev, decision, score, now): ConversationState => ({
      ...prev,
      phase: decision.phase,
      score,
      nextAction: decision.nextAction,
      rollingSummary: decision.rollingSummary,
      turns: prev.turns + 1,
      offerFit: decision.offerFit,
      followUp: decision.followUp ? { at: new Date(now.getTime() + decision.followUp.afterHours * 3_600_000).toISOString(), brief: decision.followUp.brief } : null,
    }),
    computeScore: (breakdown) => (breakdown.length ? breakdown.reduce((s, e) => s + e.value, 0) / breakdown.length : null),
    validateBubbles: (bubbles) => {
      const bad = bubbles.findIndex((b) => b.includes("PROHIBIDO"));
      return bad < 0
        ? { ok: true, violations: [] }
        : { ok: false, violations: [{ code: "banned_phrase", message: "frase prohibida", severity: "hard", bubbleIndex: bad }] };
    },
    sanitizeBubbles: (bubbles) => bubbles.map((b) => b.trim()),
    detectSafety: (text) => {
      if (/suicid/i.test(text)) return { kind: "crisis", matched: "suicid" };
      if (/tengo 15/i.test(text)) return { kind: "minor", matched: "tengo 15" };
      return null;
    },
    safetyText: (kind, h) => (kind === "crisis" ? (h.safety.crisisLines[h.client.locale] ?? null) : (h.safety.minorText[h.client.locale] ?? null)),
    stageMovesFor: (decision) => {
      if (decision.nextAction === "SEND_BOOKING_LINK") return ["LINK_SENT"];
      if (decision.nextAction === "REQUEST_SLOT") return ["SLOT_REQUESTED"];
      if (decision.nextAction === "CLOSE") return ["CLOSED"];
      return [];
    },
    toLegacyReply: (decision, bubbles) => ({
      mensajes: bubbles,
      accion: decision.nextAction === "HANDOFF" ? "pasar_a_humano" : decision.nextAction === "REQUEST_SLOT" ? "pedir_hueco" : decision.nextAction === "NO_REPLY" ? "no_contestar" : "seguir",
      motivo: decision.reason,
      fase: decision.phase,
      programa: decision.offerFit.offerId ?? "sin_decidir",
      hueco: decision.booking ? { disponibilidad: decision.booking.availabilityText, zona_horaria: decision.booking.timeZone, correo: decision.booking.email } : null,
      avisar: decision.ownerNotice,
      llamada_reservada: false,
    }),
    finalizeBubbles: (bubbles, h) => bubbles.map((b) => b.replace(/\[?(ENLACE_[A-Z]+)\]?/g, (_m, key: string) => h.links[key] ?? key)),

    orchestrator,
    getWriter: () => writer,
    repairWriterOutput: async () => {
      counters.repair++;
      return { output: { bubbles: repairAnswer.current, selfCheck: "reparado" }, usage: [usage("repair")] };
    },
    estimateCostMicroUsd: (u) => u.inputTokens * 3 + u.outputTokens * 15,
    withRetry: async (fn, opts) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await fn();
        } catch (e) {
          if (attempt >= opts.delaysMs.length || !isTransient(e)) throw e;
          await opts.sleep(opts.delaysMs[attempt]);
        }
      }
    },
    isTransientError: isTransient,

    diffCrmEvents: (prev, next, ctx): CrmEvent[] => {
      const base = {
        occurredAt: ctx.now.toISOString(),
        client: ctx.client,
        account: ctx.account,
        lead: { participantId: ctx.participantId, username: ctx.username, stage: ctx.stageAfter ?? undefined, phase: next.phase, score: next.score, categories: {} },
      };
      const events: CrmEvent[] = [];
      if (!prev) events.push({ ...base, id: ctx.newId(), type: "lead.created", previous: {} });
      else if (prev.phase !== next.phase) events.push({ ...base, id: ctx.newId(), type: "lead.phase_changed", previous: { phase: prev.phase } });
      return events;
    },
    projectEvent: (event) => event,
  };

  const job: TurnJob = {
    instagramAccountId: ACCOUNT_ID,
    instagramId: "ig1",
    accountUsername: "test.client",
    clientKey: "testclient",
    participantId: PARTICIPANT_ID,
    participantUsername: "ana",
    zernioConversationId: "zc1",
    triggerMessageId: "trigger-1",
    jobId: "job-1",
    mode: options.mode ?? "LIVE",
    origin: "template",
  };

  return {
    deps,
    harness,
    channel,
    store,
    directory,
    alerts,
    calendar,
    clock,
    lock,
    queue,
    drafts,
    orchestratorAnswer,
    writerAnswer,
    repairAnswer,
    orchestratorCalls,
    get writerCalls() {
      return counters.writer;
    },
    get repairCalls() {
      return counters.repair;
    },
    job,
  };
}

