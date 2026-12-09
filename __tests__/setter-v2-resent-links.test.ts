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

import { withLinkQuestion } from "@/lib/setter/engine/context";
import { validateLinkQuestion } from "@/lib/setter/core/validators/link-question";

describe("writer.questionWithLink: the link message ends with a question", () => {
  const h = { writer: { questionWithLink: "saber cómo llega a estas fiestas" } } as unknown as EffectiveHarness;
  const linkBrief = { intent: "send_link", question: null, links: ["GUIA"], mustAvoid: [] } as unknown as WriterBrief;

  it("fills the question intent when the brief has none", () => {
    expect(withLinkQuestion(linkBrief, h).question).toBe("saber cómo llega a estas fiestas");
  });
  it("keeps the orchestrator's own question", () => {
    const b = { ...linkBrief, question: "saber qué quiere en 2027" } as WriterBrief;
    expect(withLinkQuestion(b, h).question).toBe("saber qué quiere en 2027");
  });
  it("is off by default", () => {
    const off = { writer: { questionWithLink: null } } as unknown as EffectiveHarness;
    expect(withLinkQuestion(linkBrief, off).question).toBeNull();
  });
  it("a link message with no question is a hard violation", () => {
    const ctx = { harness: h, brief: linkBrief } as never;
    expect(validateLinkQuestion(["Aquí tienes la guía ENLACE"], ctx).map((v) => v.code)).toEqual(["missing_question_after_link"]);
    expect(validateLinkQuestion(["Aquí tienes la guía", "Cómo llegas a estas fiestas?"], ctx)).toEqual([]);
  });
});

import { confirmWaitlistContact } from "@/lib/setter/engine/context";
import { extractContact } from "@/lib/setter/core/contact";
import type { ConversationState, OrchestratorDecision } from "@/lib/setter/core/types";

describe("she just gave her contact for the waitlist: she always gets an answer", () => {
  const followUpOnly = { nextAction: "SCHEDULE_FOLLOWUP", brief: null, waitlistConsent: true, followUp: { afterHours: 20, brief: {} } } as unknown as OrchestratorDecision;
  const state = { waitlist: { consentAt: "2026-12-09T05:27:55Z" } } as unknown as ConversationState;

  it("SCHEDULE_FOLLOWUP becomes REPLY confirming, and the reminder stays", () => {
    const out = confirmWaitlistContact(followUpOnly, state, "mi email es ana@gmail.com y +34 612 345 678", extractContact);
    expect(out.changed).toBe(true);
    expect(out.decision.nextAction).toBe("REPLY");
    expect(out.decision.brief?.intent).toBe("reply");
    expect(out.decision.followUp?.afterHours).toBe(20);
  });
  it("without contact in her message nothing changes", () => {
    expect(confirmWaitlistContact(followUpOnly, state, "vale gracias", extractContact).changed).toBe(false);
  });
  it("without waitlist consent nothing changes", () => {
    const noConsent = { ...followUpOnly, waitlistConsent: false } as OrchestratorDecision;
    const fresh = { waitlist: { consentAt: null } } as unknown as ConversationState;
    expect(confirmWaitlistContact(noConsent, fresh, "ana@gmail.com", extractContact).changed).toBe(false);
  });
});
