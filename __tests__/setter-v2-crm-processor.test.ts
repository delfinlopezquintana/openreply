import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createCrmNoop } from "@/lib/setter/adapters/crm-noop";
import { createCrmWebhook } from "@/lib/setter/adapters/crm-webhook";
import type { CrmEvent } from "@/lib/setter/core/types";
import {
  CrmDeliveryError,
  processCrmOutbox,
  type CrmOutboxRow,
  type CrmOutboxStore,
  type CrmProcessorDeps,
} from "@/lib/setter/crm/processor";
import { parseSignatureHeader, verifySignature } from "@/lib/setter/crm/sign";
import type { CrmDeliveryResult, CrmPort } from "@/lib/setter/ports/crm";

const EVENT: CrmEvent = {
  id: randomUUID(),
  type: "lead.phase_changed",
  occurredAt: "2026-12-08T10:00:00.000Z",
  client: "nahum",
  account: "nahum.melgar",
  lead: { participantId: "p1", username: "marta", phase: "AGENDAR", categories: {} },
  previous: { phase: "COMPROMISO" },
};
const TARGET = { kind: "webhook" as const, url: "https://n8n.example.com/webhook/setter", secret: "s3cret" };
const NOW = new Date("2026-12-08T11:00:00.000Z");

function fakeStore(row: Partial<CrmOutboxRow> | null) {
  let current: CrmOutboxRow | null = row ? { id: "o1", instagramAccountId: "acc1", event: EVENT, status: "PENDING", attempts: 0, ...row } : null;
  const log: string[] = [];
  const store: CrmOutboxStore = {
    load: async () => current,
    markSent: async (_id, at, attempts) => { log.push(`sent:${attempts}:${at.toISOString()}`); current = current && { ...current, status: "SENT", attempts }; },
    markRetry: async (_id, attempts, error) => { log.push(`retry:${attempts}:${error}`); current = current && { ...current, attempts }; },
    markFailed: async (_id, attempts, error) => { log.push(`failed:${attempts}:${error}`); current = current && { ...current, status: "FAILED", attempts }; },
    markDisabled: async (_id, reason) => { log.push(`disabled:${reason}`); current = current && { ...current, status: "DISABLED" }; },
  };
  return { store, log };
}

function deps(store: CrmOutboxStore, deliver: CrmPort["deliver"], over: Partial<CrmProcessorDeps> = {}): CrmProcessorDeps {
  return { outbox: store, crm: { deliver }, resolveTarget: async () => TARGET, now: () => NOW, ...over };
}

describe("processCrmOutbox", () => {
  it("sends and marks SENT", async () => {
    const { store, log } = fakeStore({});
    const deliver = vi.fn(async (): Promise<CrmDeliveryResult> => ({ ok: true, status: 200 }));
    await expect(processCrmOutbox({ outboxId: "o1" }, deps(store, deliver))).resolves.toEqual({ status: "SENT" });
    expect(deliver).toHaveBeenCalledWith(EVENT, TARGET);
    expect(log).toEqual([`sent:1:${NOW.toISOString()}`]);
  });

  it("skips a missing row and final rows without delivering", async () => {
    const deliver = vi.fn(async (): Promise<CrmDeliveryResult> => ({ ok: true }));
    expect(await processCrmOutbox({ outboxId: "x" }, deps(fakeStore(null).store, deliver))).toEqual({ status: "SKIPPED" });
    expect(await processCrmOutbox({ outboxId: "o1" }, deps(fakeStore({ status: "SENT" }).store, deliver))).toEqual({ status: "SKIPPED" });
    expect(await processCrmOutbox({ outboxId: "o1" }, deps(fakeStore({ status: "FAILED" }).store, deliver))).toEqual({ status: "SKIPPED" });
    expect(deliver).not.toHaveBeenCalled();
  });

  it("skips DISABLED rows without delivering or resolving", async () => {
    const deliver = vi.fn(async (): Promise<CrmDeliveryResult> => ({ ok: true }));
    const resolveTarget = vi.fn(async () => TARGET);
    const { store, log } = fakeStore({ status: "DISABLED" });
    expect(await processCrmOutbox({ outboxId: "o1" }, deps(store, deliver, { resolveTarget }))).toEqual({ status: "DISABLED" });
    expect(deliver).not.toHaveBeenCalled();
    expect(resolveTarget).not.toHaveBeenCalled();
    expect(log).toEqual([]);
  });

  it("marks DISABLED when the account has no target", async () => {
    const deliver = vi.fn(async (): Promise<CrmDeliveryResult> => ({ ok: true }));
    const { store, log } = fakeStore({});
    expect(await processCrmOutbox({ outboxId: "o1" }, deps(store, deliver, { resolveTarget: async () => null }))).toEqual({ status: "DISABLED" });
    expect(deliver).not.toHaveBeenCalled();
    expect(log[0]).toMatch(/^disabled:/);
  });

  it("marks FAILED, without sending, when the stored event is invalid", async () => {
    const deliver = vi.fn(async (): Promise<CrmDeliveryResult> => ({ ok: true }));
    const { store, log } = fakeStore({ event: { ...EVENT, lead: { ...EVENT.lead, pains: ["SIBO"] } } });
    expect(await processCrmOutbox({ outboxId: "o1" }, deps(store, deliver))).toEqual({ status: "FAILED" });
    expect(deliver).not.toHaveBeenCalled();
    expect(log[0]).toMatch(/^failed:0:/);
  });

  it("throws for BullMQ to retry while attempts remain (HTTP error)", async () => {
    const { store, log } = fakeStore({ attempts: 2 });
    const run = processCrmOutbox({ outboxId: "o1" }, deps(store, async () => ({ ok: false, status: 502 })));
    await expect(run).rejects.toBeInstanceOf(CrmDeliveryError);
    expect(log).toEqual(["retry:3:HTTP 502"]);
  });

  it("treats a thrown delivery as a retryable failure", async () => {
    const { store, log } = fakeStore({});
    const run = processCrmOutbox({ outboxId: "o1" }, deps(store, async () => { throw new Error("boom"); }));
    await expect(run).rejects.toThrow(/boom/);
    expect(log).toEqual(["retry:1:boom"]);
  });

  it("marks FAILED on the last allowed attempt (default 8) instead of throwing", async () => {
    const { store, log } = fakeStore({ attempts: 7 });
    const res = await processCrmOutbox({ outboxId: "o1" }, deps(store, async () => ({ ok: false, error: "timeout after 10000 ms" })));
    expect(res).toEqual({ status: "FAILED" });
    expect(log).toEqual(["failed:8:timeout after 10000 ms"]);
  });

  it("honours a custom maxAttempts", async () => {
    const { store } = fakeStore({ attempts: 0 });
    expect(await processCrmOutbox({ outboxId: "o1" }, deps(store, async () => ({ ok: false, status: 500 }), { maxAttempts: 1 }))).toEqual({ status: "FAILED" });
  });
});

describe("createCrmWebhook", () => {
  function okFetch(status = 200) {
    const calls: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(status === 204 ? null : "ok", { status });
    }) as typeof fetch;
    return { f, calls };
  }

  it("POSTs the JSON body with a verifiable signature and headers", async () => {
    const { f, calls } = okFetch(204);
    const crm = createCrmWebhook({ fetch: f, nowSec: () => 1_800_000_000 });
    const res = await crm.deliver(EVENT, TARGET);
    expect(res).toEqual({ ok: true, status: 204 });
    const { url, init } = calls[0];
    expect(url).toBe(TARGET.url);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(JSON.parse(init.body as string)).toEqual(EVENT);
    const headers = init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["X-Setter-Event"]).toBe("lead.phase_changed");
    expect(headers["X-Setter-Delivery"]).toBe(EVENT.id);
    const parsed = parseSignatureHeader(headers["X-Setter-Signature"]);
    expect(parsed).not.toBeNull();
    expect(verifySignature(init.body as string, TARGET.secret, parsed!.timestamp, parsed!.signature, 300, 1_800_000_010)).toBe(true);
  });

  it("returns ok:false with the status for non-2xx, never throwing", async () => {
    const { f } = okFetch(500);
    expect(await createCrmWebhook({ fetch: f }).deliver(EVENT, TARGET)).toEqual({ ok: false, status: 500 });
  });

  it("returns ok:false on network errors", async () => {
    const f = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    expect(await createCrmWebhook({ fetch: f }).deliver(EVENT, TARGET)).toEqual({ ok: false, error: "fetch failed" });
  });

  it("aborts after the timeout", async () => {
    const f = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      })) as unknown as typeof fetch;
    const res = await createCrmWebhook({ fetch: f, timeoutMs: 20 }).deliver(EVENT, TARGET);
    expect(res).toEqual({ ok: false, error: "timeout after 20 ms" });
  });

  it("refuses non-https urls (except localhost) without calling fetch", async () => {
    const { f, calls } = okFetch();
    const crm = createCrmWebhook({ fetch: f });
    expect((await crm.deliver(EVENT, { ...TARGET, url: "http://evil.example.com/x" })).ok).toBe(false);
    expect((await crm.deliver(EVENT, { ...TARGET, url: "not a url" })).ok).toBe(false);
    expect(calls).toHaveLength(0);
    expect((await crm.deliver(EVENT, { ...TARGET, url: "http://localhost:5678/hook" })).ok).toBe(true);
  });
});

describe("createCrmNoop", () => {
  it("returns ok without sending anything", async () => {
    expect(await createCrmNoop().deliver(EVENT, TARGET)).toEqual({ ok: true });
  });
});
