import { describe, expect, it } from "vitest";
import { decide } from "@/lib/setter/decide";
import type { ThreadMessage } from "@/lib/setter/thread";

const t0 = new Date("2026-12-09T10:00:00Z");
const msg = (id: string, direction: "incoming" | "outgoing", text: string, min: number, sentVia: string | null): ThreadMessage => ({
  id, direction, text, createdAt: new Date(t0.getTime() + min * 60_000), sentVia, hasAttachments: false,
});
// The NAVIDAD campaign DM is an automated send (sentVia set), then the person replies.
const thread = [
  msg("o1", "outgoing", "Hola!! 😊 Ahí tienes mi guía Navidad en paz: una rutina de 15 minutos…", 0, "zernio_automation"),
  msg("i1", "incoming", "Qué incluye exactamente?", 5, null),
];
const now = new Date(t0.getTime() + 30 * 60_000);

describe("template phrase in a campaign's automated DM", () => {
  it("is ignored by default (only hand-typed templates count)", () => {
    expect(decide({ state: null, thread, templatePhrase: "Navidad en paz", now, debounceMs: 60_000 }).action).toBe("ignore");
  });
  it("hands the reply to the setter when the account allows automated templates", () => {
    expect(decide({ state: null, thread, templatePhrase: "Navidad en paz", templateIncludesAutomated: true, now, debounceMs: 60_000 }).action).toBe("reply");
  });
  it("still needs the phrase", () => {
    expect(decide({ state: null, thread, templatePhrase: "otra frase", templateIncludesAutomated: true, now, debounceMs: 60_000 }).action).toBe("ignore");
  });
});
