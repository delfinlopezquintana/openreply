/**
 * Setter v2 — simulation wiring for the eval runner (`scripts/setter-simulate.ts --engine v2`).
 *
 * Runs the REAL pipeline (safety net → orchestrator → policy → writer → validators →
 * repair) with the REAL Anthropic models and the client's harness read from its folder,
 * but every IO port is in memory: nothing is sent, nothing touches the database.
 * Each simulated conversation keeps its own store, so state carries across turns.
 */
import { loadLayerFromDir } from "../harness/load-global";
import { resolveHarness } from "../harness/resolve";
import { canonicalJson, sha256Hex } from "../harness/hash";
import type { EffectiveHarness } from "../harness/schema";
import type { LlmPort } from "../ports/llm";
import type { OrchestratorDecision, PhaseId, ValidationResult } from "../core/types";
import type { RunTurnFn, RunTurnInput, RunTurnOutput, EvalOverride } from "../eval/types";
import type { EngineDeps } from "./deps";
import { runTurn } from "./pipeline";
import { randomUUID } from "node:crypto";
import { diffCrmEvents, projectEvents } from "../crm";
import { coreDeps, createLlmByAccount } from "./wire";
import { createFakeAlerts } from "../adapters/fake/alerts";
import { createFakeCalendar } from "../adapters/fake/calendar";
import { createFakeChannel } from "../adapters/fake/channel";
import { createFakeLock } from "../adapters/fake/lock";
import { createFakeDirectory, createFakeDrafts, createFakeFollowUpQueue, createFakeStore, fakeLinks, type FakeStore } from "../adapters/fake/store";

const ACCOUNT_ID = "sim-account";

/** Invented free slots (like the legacy --huecos-de-prueba): next weekdays at 10:00 and 17:30. */
function testSlots(now: Date): string[] {
  const fmt = new Intl.DateTimeFormat("es-ES", { weekday: "short", day: "numeric", month: "short", timeZone: "Europe/Madrid" });
  const out: string[] = [];
  for (let d = 1; out.length < 3 && d < 10; d++) {
    const day = new Date(now.getTime() + d * 86_400_000);
    const wd = day.getUTCDay();
    if (wd === 0 || wd === 6) continue;
    out.push(`${fmt.format(day)}, ${out.length % 2 === 0 ? "10:00" : "17:30"}`);
  }
  return out;
}

/** The client's effective harness from its folder (global → packs → client), dry-run forced. */
export function harnessFromDir(harnessDir: string): EffectiveHarness {
  const client = loadLayerFromDir(harnessDir);
  return resolveHarness({ client, clientSource: { name: client.client?.key ?? "client", version: null, hash: sha256Hex(canonicalJson(client)) } });
}

interface SimConversation {
  store: FakeStore;
  deps: EngineDeps;
}

export interface SimulationOptions {
  env?: Record<string, string | undefined>;
  /** Inject an LLM (tests); defaults to the real Anthropic client with the account's key. */
  llm?: LlmPort;
}

export function createSimulationRunTurn(harnessDir: string, options: SimulationOptions = {}): RunTurnFn {
  const harness = harnessFromDir(harnessDir);
  const username = harness.client.accounts[0] ?? harness.client.key;
  const llmFor = options.llm ? () => options.llm as LlmPort : createLlmByAccount(options.env ?? process.env);
  const conversations = new Map<string, SimConversation>();

  function conversationFor(input: RunTurnInput): SimConversation {
    const existing = conversations.get(input.conversationId);
    if (existing) return existing;
    const store = createFakeStore();
    store.settings.set(ACCOUNT_ID, {
      instagramAccountId: ACCOUNT_ID,
      clientKey: harness.client.key,
      engine: "V2",
      pinnedHarnessVersion: null,
      crmEnabled: false,
      canaryNewConversations: false,
    });
    const directory = createFakeDirectory(() => input.now);
    directory.accounts.set(ACCOUNT_ID, { username, instagramId: "sim-ig" });
    let clockNow = input.now;
    const deps: EngineDeps = {
      ports: {
        llm: llmFor(username),
        channel: createFakeChannel([], () => clockNow),
        calendar: createFakeCalendar(testSlots(input.now)),
        alerts: createFakeAlerts(),
        crm: { deliver: async () => ({ ok: true }) },
        store,
        lock: createFakeLock(),
        clock: {
          now: () => clockNow,
          sleep: async (ms) => {
            clockNow = new Date(clockNow.getTime() + ms);
          },
        },
      },
      conversations: directory,
      followUpQueue: createFakeFollowUpQueue(),
      drafts: createFakeDrafts(),
      links: fakeLinks,
      harnessProvider: { get: async () => harness },
      ...coreDeps(llmFor),
    };
    const sim = { store, deps, setNow: (d: Date) => (clockNow = d) };
    conversations.set(input.conversationId, sim);
    return sim;
  }

  return async (input: RunTurnInput): Promise<RunTurnOutput> => {
    const sim = conversationFor(input);
    (sim as SimConversation & { setNow: (d: Date) => void }).setNow(input.now);
    const before = sim.store.turns.length;
    const stateBefore = [...sim.store.states.values()][0] ?? null;
    const result = await runTurn(
      {
        instagramAccountId: ACCOUNT_ID,
        instagramId: "sim-ig",
        accountUsername: username,
        clientKey: harness.client.key,
        participantId: input.conversationId,
        participantUsername: input.participantUsername,
        triggerMessageId: input.triggerMessageId,
        jobId: `sim-${input.conversationId}-${input.triggerMessageId}`,
        mode: input.mode,
        origin: input.origin,
        finalAttempt: true,
        threadSnapshot: input.threadSnapshot,
      },
      sim.deps
    );

    const saved = sim.store.turns.slice(before).at(-1);
    const empty: ValidationResult = { ok: true, violations: [] };
    if (!saved) {
      const reason = result.outcome === "skipped" ? `skipped: ${result.reason}` : result.outcome;
      return { decision: null, overrides: [], bubbles: [], validation: empty, phase: "CONEXION_INICIAL", score: null, usage: [], error: `sin turno guardado (${reason})` };
    }
    const record = saved.record;
    const decision = (record.decision ?? null) as (OrchestratorDecision & { policyOverrides?: EvalOverride[] }) | null;
    const state = sim.store.states.get(record.conversationId) ?? null;
    // Dry runs queue no CRM events; show what this turn WOULD send (projected, the contact only as present / absent).
    const crm = state
      ? projectEvents(
          diffCrmEvents(stateBefore, state, {
            stageBefore: null,
            stageAfter: null,
            client: harness.client.key,
            account: username,
            participantId: input.conversationId,
            username: input.participantUsername,
            now: input.now,
            newId: randomUUID,
            threshold: harness.scoring.bookingThreshold,
            enabledEvents: harness.crm.events,
          }),
          { ...harness.crm, enabled: true }
        ).map((e) => ({ type: e.type, categories: e.lead.categories, hasContact: e.lead.contact !== undefined, waitlist: e.lead.waitlist === true }))
      : [];
    return {
      decision,
      overrides: decision?.policyOverrides ?? [],
      bubbles: record.bubbles,
      validation: (record.validation as ValidationResult) ?? empty,
      phase: record.phaseAfter as PhaseId,
      score: record.scoreAfter,
      usage: saved.usage,
      error: record.error,
      stateAfter: state,
      crm,
    };
  };
}
