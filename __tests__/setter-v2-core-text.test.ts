import { describe, expect, it } from "vitest";
import { finalizeBubbles } from "@/lib/setter/core/bubbles";
import { lastN, renderTranscript } from "@/lib/setter/core/transcript";
import type { ThreadMessage } from "@/lib/setter/thread";
import { makeTestHarness } from "./fixtures/setter-v2-harness";

const H = makeTestHarness();
const INTEGRA = "https://calendly.com/test/integra";
const ACTIVA = "https://calendar.app.google/test";

function msg(over: Partial<ThreadMessage>): ThreadMessage {
  return { id: "m", direction: "incoming", text: "hola", createdAt: new Date("2026-12-08T09:55:00.000Z"), sentVia: null, hasAttachments: false, ...over };
}

describe("renderTranscript", () => {
  const now = new Date("2026-12-08T10:00:00.000Z");
  const opts = { ownerName: "Nahum", contactLabel: "Persona", now };

  it("labels roles and uses relative times", () => {
    const out = renderTranscript(
      [
        msg({ id: "1", direction: "outgoing", text: "Hola!", createdAt: new Date("2026-12-08T09:50:00.000Z") }),
        msg({ id: "2", direction: "incoming", text: "Buenas", createdAt: new Date("2026-12-08T09:55:00.000Z") }),
      ],
      opts
    );
    expect(out).toBe("Nahum (hace 10 min): Hola!\n\nPersona (hace 5 min): Buenas");
  });

  it("uses hours and days for older messages", () => {
    const out = renderTranscript(
      [msg({ text: "a", createdAt: new Date("2026-12-08T04:00:00.000Z") }), msg({ text: "b", createdAt: new Date("2026-12-01T10:00:00.000Z") })],
      opts
    );
    expect(out).toContain("(hace 6 h): a");
    expect(out).toContain("(hace 7 días): b");
  });

  it("without `now` it prints absolute UTC times", () => {
    const out = renderTranscript([msg({ text: "a" })], { ownerName: "Nahum", contactLabel: "Persona" });
    expect(out).toBe("Persona (2026-12-08 09:55 UTC): a");
  });

  it("describes media and story replies", () => {
    const out = renderTranscript(
      [
        msg({ id: "1", text: "", hasAttachments: true }),
        msg({ id: "2", text: "", hasAttachments: false }),
        msg({ id: "3", text: "me encantó", storyReply: true }),
        msg({ id: "4", text: "", storyMention: true }),
        msg({ id: "5", direction: "outgoing", text: "", hasAttachments: true, attachmentTypes: ["template"] }),
      ],
      opts
    );
    expect(out).toContain("[audio, foto o archivo sin texto]");
    expect(out).toContain("[mensaje vacío]");
    expect(out).toContain("[respuesta a una historia tuya] me encantó");
    expect(out).toContain("[te ha mencionado en su historia]");
    expect(out).toContain("[mensaje automático con botones, de una herramienta anterior]");
  });

  it("an empty list renders an empty string", () => {
    expect(renderTranscript([], opts)).toBe("");
  });

  it("never shows negative minutes for a future message", () => {
    expect(renderTranscript([msg({ createdAt: new Date("2026-12-08T11:00:00.000Z") })], opts)).toContain("(hace 0 min)");
  });
});

describe("lastN", () => {
  it("returns the last n items", () => {
    expect(lastN([1, 2, 3, 4], 2)).toEqual([3, 4]);
  });
  it("returns all when n is larger", () => {
    expect(lastN([1, 2], 10)).toEqual([1, 2]);
  });
  it("returns none for n <= 0", () => {
    expect(lastN([1, 2], 0)).toEqual([]);
    expect(lastN([1, 2], -3)).toEqual([]);
  });
  it("does not return the same array", () => {
    const a = [1, 2];
    expect(lastN(a, 5)).not.toBe(a);
  });
});

describe("finalizeBubbles", () => {
  it("replaces bracketed placeholders", () => {
    expect(finalizeBubbles(["Mira [ENLACE_INTEGRA]"], H)).toEqual([`Mira ${INTEGRA}`]);
  });

  it("replaces bare placeholders", () => {
    expect(finalizeBubbles(["Mira ENLACE_ACTIVA ya"], H)).toEqual([`Mira ${ACTIVA} ya`]);
  });

  it("replaces several placeholders and repeated ones", () => {
    expect(finalizeBubbles(["[ENLACE_INTEGRA] o [ENLACE_ACTIVA] o ENLACE_INTEGRA"], H)).toEqual([`${INTEGRA} o ${ACTIVA} o ${INTEGRA}`]);
  });

  it("does not replace a longer name that merely starts with a key", () => {
    const h = makeTestHarness({ links: { ENLACE_A: "https://a.example", ENLACE_A_LARGO: "https://largo.example" } });
    expect(finalizeBubbles(["ENLACE_A_LARGO y ENLACE_A"], h)).toEqual(["https://largo.example y https://a.example"]);
  });

  it("leaves unknown placeholders as they are", () => {
    expect(finalizeBubbles(["Mira [ENLACE_FANTASMA]"], H)).toEqual(["Mira [ENLACE_FANTASMA]"]);
  });

  it("is safe with `$` in a URL", () => {
    const h = makeTestHarness({ links: { ENLACE_X: "https://x.example/?a=$&b=$1" } });
    expect(finalizeBubbles(["[ENLACE_X]"], h)).toEqual(["https://x.example/?a=$&b=$1"]);
  });

  it("splits on « / » into several bubbles", () => {
    expect(finalizeBubbles(["Hola / ¿qué tal? / Cuéntame"], H)).toEqual(["Hola", "¿qué tal?", "Cuéntame"]);
  });

  it("does not split slashes without spaces (y/o, URLs)", () => {
    expect(finalizeBubbles(["tú y/o tu pareja", "mira [ENLACE_INTEGRA]"], H)).toEqual(["tú y/o tu pareja", `mira ${INTEGRA}`]);
  });

  it("trims and drops empty bubbles", () => {
    expect(finalizeBubbles(["  hola  ", "", "   ", " / ", "adiós"], H)).toEqual(["hola", "adiós"]);
  });

  it("appends the resource URL as its own bubble", () => {
    expect(finalizeBubbles(["Te dejo esto"], H, { resourceUrl: "https://x.example/guia.pdf" })).toEqual(["Te dejo esto", "https://x.example/guia.pdf"]);
  });

  it("does not append it when a bubble already has it", () => {
    expect(finalizeBubbles(["Mira https://x.example/guia.pdf"], H, { resourceUrl: "https://x.example/guia.pdf" })).toEqual(["Mira https://x.example/guia.pdf"]);
  });

  it("ignores a null or blank resource URL", () => {
    expect(finalizeBubbles(["a"], H, { resourceUrl: null })).toEqual(["a"]);
    expect(finalizeBubbles(["a"], H, { resourceUrl: "  " })).toEqual(["a"]);
  });

  it("finds the resource after placeholders are replaced", () => {
    expect(finalizeBubbles(["[ENLACE_INTEGRA]"], H, { resourceUrl: INTEGRA })).toEqual([INTEGRA]);
  });
});
