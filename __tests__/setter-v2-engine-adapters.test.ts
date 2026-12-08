import { describe, expect, it, vi } from "vitest";
import { createAlertsPort, createDraftRecorder, createSetterLinks } from "@/lib/setter/adapters/alerts";
import { createCalendlyCalendar, pickSlots } from "@/lib/setter/adapters/calendly-calendar";
import { createZernioChannel, type ZernioChannelDeps, type ZernioContextLike } from "@/lib/setter/adapters/zernio-channel";
import { createFakeAlerts } from "@/lib/setter/adapters/fake/alerts";
import { createFakeCalendar } from "@/lib/setter/adapters/fake/calendar";
import { createFakeChannel } from "@/lib/setter/adapters/fake/channel";
import { createFakeClock } from "@/lib/setter/adapters/fake/clock";
import type { ThreadMessage } from "@/lib/setter/thread";


const context: ZernioContextLike = { provider: "ZERNIO", apiKey: "k", accountId: "za1", instagramId: "ig1" };
const T0 = new Date("2026-12-09T10:00:00Z");
const m = (id: string, direction: ThreadMessage["direction"], text: string, minutes: number, extra: Partial<ThreadMessage> = {}): ThreadMessage => ({
  id, direction, text, createdAt: new Date(T0.getTime() + minutes * 60_000), sentVia: null, hasAttachments: false, ...extra,
});

function channelDeps(thread: ThreadMessage[], over: Partial<ZernioChannelDeps> = {}) {
  const sendDirectMessage = vi.fn().mockResolvedValue({ message_id: 123 });
  const fetchThread = vi.fn().mockResolvedValue(thread);
  const deps: ZernioChannelDeps = {
    loadContext: async () => context,
    resolveConversationId: async () => "zc1",
    sentTracking: async () => ({ sentMessageIds: ["old1"], sentTexts: ["hola, soy el setter"] }),
    fetchThread,
    sendDirectMessage,
    ...over,
  };
  return { deps, sendDirectMessage, fetchThread };
}

describe("zernio channel", () => {
  it("sends through the legacy function with the idempotency key as operation id", async () => {
    const { deps, sendDirectMessage } = channelDeps([]);
    const result = await createZernioChannel(deps).send("acc1", "p1", "hola", "setterv2:job:0");
    expect(result).toEqual({ messageId: "123" });
    expect(sendDirectMessage).toHaveBeenCalledWith({ context: { ...context, operationId: "setterv2:job:0" }, instagramAccountId: "ig1", userId: "p1", message: "hola" });
  });

  it("returns a null messageId when the provider gives none", async () => {
    const { deps } = channelDeps([], { sendDirectMessage: async () => ({}) });
    expect(await createZernioChannel(deps).send("acc1", "p1", "hola", "k")).toEqual({ messageId: null });
  });

  it("fetches the thread of the resolved Zernio conversation", async () => {
    const { deps, fetchThread } = channelDeps([m("a", "incoming", "hola", 0)]);
    expect(await createZernioChannel(deps).fetchThread("acc1", "p1")).toHaveLength(1);
    expect(fetchThread).toHaveBeenCalledWith({ context, conversationId: "zc1", limit: 40 });
  });

  it("fails clearly when the conversation or the account is unknown", async () => {
    await expect(createZernioChannel(channelDeps([], { resolveConversationId: async () => null }).deps).fetchThread("acc1", "p1")).rejects.toThrow("no Zernio conversation id");
    await expect(createZernioChannel(channelDeps([], { loadContext: async () => null }).deps).send("acc1", "p1", "x", "k")).rejects.toThrow("cannot send");
  });

  describe("ownerWroteSince", () => {
    const since = new Date(T0.getTime() - 60_000).toISOString();
    const wrote = (thread: ThreadMessage[], extra: Partial<ZernioChannelDeps> = {}) => createZernioChannel(channelDeps(thread, extra).deps).ownerWroteSince("acc1", "p1", since);

    it("is true for a hand-typed outgoing message after the cut", async () => {
      expect(await wrote([m("a", "outgoing", "escribo yo", 1)])).toBe(true);
    });
    it("ignores the person's messages, automation sends and anything before the cut", async () => {
      expect(await wrote([m("a", "incoming", "hola", 1)])).toBe(false);
      expect(await wrote([m("b", "outgoing", "campaña", 1, { sentVia: "api" })])).toBe(false);
      expect(await wrote([m("c", "outgoing", "antiguo", -10)])).toBe(false);
    });
    it("ignores the setter's own messages recorded in the database, and old template buttons", async () => {
      expect(await wrote([m("old1", "outgoing", "x", 1)])).toBe(false);
      expect(await wrote([m("z", "outgoing", "Hola, soy el setter", 1)])).toBe(false);
      expect(await wrote([m("t", "outgoing", "", 1, { hasAttachments: true, attachmentTypes: ["template"] })])).toBe(false);
    });
    it("ignores what this very process just sent, even before the database knows it", async () => {
      const { deps } = channelDeps([m("123", "outgoing", "hola nuevo", 1)]);
      const channel = createZernioChannel(deps);
      await channel.send("acc1", "p1", "hola nuevo", "k");
      expect(await channel.ownerWroteSince("acc1", "p1", since)).toBe(false);
    });
  });
});

describe("calendly calendar", () => {
  const links = { ENLACE_INTEGRA: "https://calendly.com/owner/integra", ENLACE_ACTIVA: "https://calendar.app.google/x" };
  const req = { offerId: "integra", linkPlaceholder: "ENLACE_INTEGRA", timeZone: "Europe/Madrid", max: 3 };
  const times = ["2026-12-10T09:00:00Z", "2026-12-10T09:30:00Z", "2026-12-11T16:00:00Z", "2026-12-14T08:00:00Z", "2026-12-15T08:00:00Z"];

  it("maps the placeholder to its Calendly link and returns slots spread over different days, in the person's zone", async () => {
    const eventTypeUri = vi.fn().mockResolvedValue("uri-1");
    const calendar = createCalendlyCalendar({ token: "t", links, eventTypeUri, availableTimes: async () => times });
    const slots = await calendar.freeSlots(req);
    expect(eventTypeUri).toHaveBeenCalledWith("t", "https://calendly.com/owner/integra");
    expect(slots).toHaveLength(3);
    expect(slots[0]).toMatch(/10:00$/); // 09:00Z = 10:00 in Madrid
    expect(slots[1]).toMatch(/17:00$/);
    expect(slots[2]).toMatch(/09:00$/);
  });

  it("returns [] without a token, for a non-Calendly link, an unknown placeholder or on error", async () => {
    const base = { links, eventTypeUri: async () => "u", availableTimes: async () => times };
    expect(await createCalendlyCalendar({ ...base, token: undefined }).freeSlots(req)).toEqual([]);
    expect(await createCalendlyCalendar({ ...base, token: "t" }).freeSlots({ ...req, linkPlaceholder: "ENLACE_ACTIVA" })).toEqual([]);
    expect(await createCalendlyCalendar({ ...base, token: "t" }).freeSlots({ ...req, linkPlaceholder: "NOPE" })).toEqual([]);
    const failing = createCalendlyCalendar({ ...base, token: "t", availableTimes: async () => Promise.reject(new Error("429")) });
    expect(await failing.freeSlots(req)).toEqual([]);
  });

  it("pickSlots fills with later slots of the same day when there are fewer days than asked", () => {
    expect(pickSlots(["2026-12-10T09:00:00Z", "2026-12-10T10:00:00Z", "2026-12-10T11:00:00Z"], "Europe/Madrid", 2)).toHaveLength(2);
    expect(pickSlots(["no-date"], "Europe/Madrid", 3)).toEqual([]);
  });
});

describe("alerts adapter", () => {
  it("maps the port to the legacy sendAlert with owner/reviewer targets", async () => {
    const sendAlert = vi.fn().mockResolvedValue("sent");
    const port = createAlertsPort({ configFor: async () => ({ alertProvider: "email" }), sendAlert });
    expect(await port.notifyOwner("acc1", { text: "hola", subject: "s", details: ["d"], links: [{ label: "l", url: "u" }], urgent: true })).toBe("sent");
    await port.notifyReviewer("acc1", { text: "borrador" });
    expect(sendAlert.mock.calls[0][0]).toEqual({ config: { alertProvider: "email" }, target: "owner", text: "hola", subject: "s", details: ["d"], links: [{ label: "l", url: "u" }] });
    expect(sendAlert.mock.calls[1][0]).toMatchObject({ target: "reviewer", text: "borrador" });
  });

  it("only logs when the account is unknown", async () => {
    const sendAlert = vi.fn();
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await createAlertsPort({ configFor: async () => null, sendAlert }).notifyOwner("nope", { text: "x" })).toBe("logged");
    expect(sendAlert).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("the draft recorder writes a legacy DRAFT event with the reply shape the reviewer's page reads", async () => {
    const create = vi.fn().mockResolvedValue({ id: "ev1" });
    const reply = { mensajes: ["a"], accion: "seguir" as const, motivo: "m", fase: "DESCUBRIMIENTO", programa: "sin_decidir", hueco: null, avisar: null, llamada_reservada: false };
    const id = await createDraftRecorder({ create }).record({ conversationId: "c1", instagramAccountId: "acc", participantId: "p", reply, context: ["hola"] });
    expect(id).toBe("ev1");
    expect(create).toHaveBeenCalledWith({ conversationId: "c1", instagramAccountId: "acc", participantId: "p", kind: "DRAFT", detail: { ...reply, contexto: ["hola"] } });
  });

  it("the draft recorder never throws", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const recorder = createDraftRecorder({ create: async () => Promise.reject(new Error("db")) });
    expect(await recorder.record({ conversationId: "c", instagramAccountId: "a", participantId: "p", reply: {} as never, context: [] })).toBeNull();
    spy.mockRestore();
  });

  it("links delegate to the signer and the dm helper", () => {
    const links = createSetterLinks({ signedLink: (action, id) => `https://x/${action}/${id}`, dmLink: (u) => `dm:${u}` });
    expect(links.call("c1")).toBe("https://x/call/c1");
    expect(links.review("e1")).toBe("https://x/review/e1");
    expect(links.lessons("a1")).toBe("https://x/lessons/a1");
    expect(links.dm("ana")).toBe("dm:ana");
  });
});

describe("fakes", () => {
  it("fake channel dedupes by idempotency key, like Zernio", async () => {
    const channel = createFakeChannel([]);
    await channel.send("a", "p", "x", "k1");
    await channel.send("a", "p", "x", "k1");
    expect(channel.sent).toHaveLength(1);
  });
  it("fake clock moves on sleep; fake calendar and alerts record", async () => {
    const clock = createFakeClock(T0);
    await clock.sleep(5000);
    expect(clock.now().getTime()).toBe(T0.getTime() + 5000);
    const calendar = createFakeCalendar(["a", "b", "c"]);
    expect(await calendar.freeSlots({ offerId: "o", linkPlaceholder: "L", timeZone: "UTC", max: 2 })).toEqual(["a", "b"]);
    const alerts = createFakeAlerts();
    await alerts.notifyOwner("a", { text: "t" });
    expect(alerts.owner).toHaveLength(1);
  });
});
