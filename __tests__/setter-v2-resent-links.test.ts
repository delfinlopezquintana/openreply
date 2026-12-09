import { describe, expect, it } from "vitest";
import { alreadySentLinkNames, withoutResentLinks } from "@/lib/setter/engine/context";
import type { ThreadMessage } from "@/lib/setter/thread";
import type { EffectiveHarness } from "@/lib/setter/harness/schema";
import type { WriterBrief } from "@/lib/setter/core/types";

const URL = "https://example.com/r/guia";
const harness = { links: { GUIA: URL, AGENDA: "https://example.com/agenda" } } as unknown as EffectiveHarness;

function msg(direction: "incoming" | "outgoing", text: string, i: number): ThreadMessage {
  return { id: `m${i}`, direction, text, createdAt: new Date(2026, 11, 9, 10, i) } as unknown as ThreadMessage;
}

const brief = { links: ["GUIA"], mustAvoid: [] } as unknown as WriterBrief;

describe("links already sent in the thread are not sent again", () => {
  const thread = [msg("outgoing", `Te dejo por aquí mi guía: ${URL}`, 1), msg("incoming", "Gracias! tengo mucho estreñimiento", 2)];

  it("finds the links the account already sent (campaign DM included)", () => {
    expect(alreadySentLinkNames(thread, harness)).toEqual(["GUIA"]);
  });

  it("drops the link from the brief and tells the writer why", () => {
    const out = withoutResentLinks(brief, thread, harness);
    expect(out.links).toEqual([]);
    expect(out.mustAvoid.join(" ")).toContain("GUIA");
  });

  it("keeps it when she asks for the link again", () => {
    const asked = [...thread.slice(0, 1), msg("incoming", "No me abre el enlace, me lo pasas otra vez?", 3)];
    expect(withoutResentLinks(brief, asked, harness).links).toEqual(["GUIA"]);
  });

  it("keeps links never sent", () => {
    const fresh = [msg("incoming", "Hola", 1)];
    expect(withoutResentLinks(brief, fresh, harness)).toBe(brief);
  });
});
