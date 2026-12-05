import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/client", () => ({ prisma: {} }));

import {
  availableTimes,
  eventTypeUri,
  forgetCalendlyCache,
  formatSlots,
  freeSlotsText,
  isCalendlyLink,
  slotLookupFor,
} from "@/lib/setter/calendly";
import { generateReply, setSetterClientForTests, SLOTS_TOOL } from "@/lib/setter/brain";
import type { SetterConfig } from "@/lib/setter/config";
import type Anthropic from "@anthropic-ai/sdk";

const LINK = "https://calendly.com/coach/llamada-admision";

function jsonResponse(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response;
}

function calendlyFetch(overrides: Record<string, unknown> = {}) {
  return vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    void init;
    const url = new URL(String(input));
    if (url.pathname in overrides) return overrides[url.pathname] as Response;
    if (url.pathname === "/users/me") return jsonResponse({ resource: { uri: "https://api.calendly.com/users/U1" } });
    if (url.pathname === "/event_types") {
      return jsonResponse({
        collection: [
          { uri: "https://api.calendly.com/event_types/OTRO", slug: "otra-cosa" },
          { uri: "https://api.calendly.com/event_types/INTEGRA", slug: "llamada-admision" },
        ],
        pagination: { next_page_token: null },
      });
    }
    if (url.pathname === "/event_type_available_times") {
      return jsonResponse({
        collection: [
          { status: "available", start_time: "2026-12-10T09:00:00Z" },
          { status: "available", start_time: "2026-12-10T17:30:00Z" },
          { status: "unavailable", start_time: "2026-12-10T18:00:00Z" },
          { status: "available", start_time: "2026-12-11T09:30:00Z" },
        ],
      });
    }
    return jsonResponse({}, 404);
  });
}

beforeEach(() => {
  forgetCalendlyCache();
});

describe("Calendly availability", () => {
  it("recognises Calendly event links only", () => {
    expect(isCalendlyLink(LINK)).toBe(true);
    expect(isCalendlyLink("https://calendar.app.google/gszbP7vGNSVyiX9L8")).toBe(false);
    expect(isCalendlyLink("https://calendly.com/coach")).toBe(false);
  });

  it("finds the event type of a link by its slug, and caches it", async () => {
    const fetchImpl = calendlyFetch();
    await expect(eventTypeUri("tok", LINK, fetchImpl)).resolves.toBe("https://api.calendly.com/event_types/INTEGRA");
    await eventTypeUri("tok", LINK, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect((fetchImpl.mock.calls[0][1] as RequestInit).headers).toEqual({ Authorization: "Bearer tok" });
  });

  it("asks for at most 31 days, starting just after now, and keeps only free slots", async () => {
    const fetchImpl = calendlyFetch();
    const now = new Date("2026-12-05T10:00:00Z");
    const times = await availableTimes("tok", "https://api.calendly.com/event_types/INTEGRA", { now, days: 60, fetchImpl });
    const url = new URL(String(fetchImpl.mock.calls[0][0]));
    const span = new Date(url.searchParams.get("end_time")!).getTime() - new Date(url.searchParams.get("start_time")!).getTime();
    expect(new Date(url.searchParams.get("start_time")!).getTime()).toBeGreaterThan(now.getTime());
    expect(span).toBeLessThanOrEqual(31 * 86_400_000);
    expect(times).toEqual(["2026-12-10T09:00:00Z", "2026-12-10T17:30:00Z", "2026-12-11T09:30:00Z"]);
  });

  it("shows the slots in her time zone, grouped by day", () => {
    const slots = ["2026-12-10T17:30:00Z", "2026-12-10T09:00:00Z", "2026-12-11T09:30:00Z"];
    expect(formatSlots(slots, "Europe/Madrid")).toBe("jue, 10 dic: 10:00, 18:30\nvie, 11 dic: 10:30");
    expect(formatSlots(slots, "America/Lima")).toBe("jue, 10 dic: 04:00, 12:30\nvie, 11 dic: 04:30");
    expect(formatSlots(slots, "No/Existe")).toBe(formatSlots(slots, "Europe/Madrid"));
  });

  it("tells the model to send the link without times when Calendly fails", async () => {
    const text = await freeSlotsText({ token: "tok", link: LINK, timeZone: "Europe/Madrid", fetchImpl: calendlyFetch({ "/users/me": jsonResponse({}, 401) }) });
    expect(text).toContain("Manda el enlace sin proponer horas");
    const ok = await freeSlotsText({ token: "tok", link: LINK, timeZone: "Europe/Madrid", now: new Date("2026-12-05T10:00:00Z"), fetchImpl: calendlyFetch() });
    expect(ok).toContain("jue, 10 dic: 10:00, 18:30");
  });

  it("only offers the account's Calendly links, and only with a token", () => {
    const links = [
      { placeholder: "ENLACE_ACTIVA", url: "https://calendar.app.google/gszbP7vGNSVyiX9L8" },
      { placeholder: "ENLACE_INTEGRA", url: LINK },
    ];
    expect(slotLookupFor({ links, calendlyToken: undefined })).toBeUndefined();
    expect(slotLookupFor({ links: [links[0]], calendlyToken: "tok" })).toBeUndefined();
    expect(slotLookupFor({ links, calendlyToken: "tok" })?.links).toEqual(["ENLACE_INTEGRA"]);
  });
});

describe("the setter looking up free slots", () => {
  const config = {
    prompt: "PROMPT", promptPath: "", knowledge: "", knowledgePath: "", ownerName: "Ana", contactLabel: "Persona",
    links: [], model: "claude-opus-5-5", effort: "medium",
  } as unknown as SetterConfig;
  const final = { mensajes: ["El jueves a las 10:00 tengo hueco"], accion: "seguir", motivo: "m", fase: "f", programa: "integra", hueco: null, avisar: null, llamada_reservada: false };
  const thread = [{ id: "1", direction: "incoming" as const, text: "el jueves por la mañana", createdAt: new Date(), sentVia: null, hasAttachments: false }];

  function fakeClient(responses: unknown[]) {
    const parse = vi.fn();
    for (const r of responses) parse.mockResolvedValueOnce(r);
    setSetterClientForTests({ beta: { messages: { parse } } } as unknown as Anthropic);
    return parse;
  }

  it("runs the tool, sends the result back and returns the final reply", async () => {
    const parse = fakeClient([
      {
        stop_reason: "tool_use",
        content: [
          { type: "text", text: "Miro la agenda", parsed_output: null },
          { type: "tool_use", id: "t1", name: SLOTS_TOOL, input: { enlace: "ENLACE_INTEGRA", zona_horaria: "Europe/Madrid" } },
        ],
        parsed_output: null,
      },
      { stop_reason: "end_turn", content: [], parsed_output: final },
    ]);
    const lookup = vi.fn().mockResolvedValue("jue, 10 dic: 10:00");

    const reply = await generateReply({ config, thread, slots: { links: ["ENLACE_INTEGRA"], lookup } });

    expect(reply.mensajes).toEqual(["El jueves a las 10:00 tengo hueco"]);
    expect(lookup).toHaveBeenCalledWith("ENLACE_INTEGRA", "Europe/Madrid");
    expect(parse.mock.calls[0][0].tools[0]).toMatchObject({ name: SLOTS_TOOL, strict: true });
    // The second request is built on a growing array: read it from the last call.
    const messages = parse.mock.calls[1][0].messages;
    expect(messages[1].content[0]).not.toHaveProperty("parsed_output");
    expect(messages[2].content[0]).toEqual({ type: "tool_result", tool_use_id: "t1", content: "jue, 10 dic: 10:00" });
  });

  it("sends no tools when there is no agenda to read, and refuses links it does not know", async () => {
    const parse = fakeClient([{ stop_reason: "end_turn", content: [], parsed_output: final }]);
    await generateReply({ config, thread });
    expect(parse.mock.calls[0][0]).not.toHaveProperty("tools");

    const lookup = vi.fn();
    const parse2 = fakeClient([
      { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t2", name: SLOTS_TOOL, input: { enlace: "ENLACE_ACTIVA", zona_horaria: "Europe/Madrid" } }], parsed_output: null },
      { stop_reason: "end_turn", content: [], parsed_output: final },
    ]);
    await generateReply({ config, thread, slots: { links: ["ENLACE_INTEGRA"], lookup } });
    expect(lookup).not.toHaveBeenCalled();
    expect(parse2.mock.calls[1][0].messages[2].content[0].content).toContain("no tiene agenda");
  });

  it("gives up after three rounds of tool calls", async () => {
    const toolTurn = { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t", name: SLOTS_TOOL, input: { enlace: "ENLACE_INTEGRA", zona_horaria: "Europe/Madrid" } }], parsed_output: null };
    fakeClient([toolTurn, toolTurn, toolTurn, toolTurn]);
    await expect(generateReply({ config, thread, slots: { links: ["ENLACE_INTEGRA"], lookup: vi.fn().mockResolvedValue("x") } })).rejects.toThrow();
    setSetterClientForTests(null);
  });
});
