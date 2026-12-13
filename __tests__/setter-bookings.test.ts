import { generateKeyPairSync, createVerify } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/client", () => ({ prisma: {} }));

import { attribute, billingVerdict, emailsIn, handlesIn, nameFromTitle, toCallEvent, type CandidateConversation } from "@/lib/setter/bookings/match";
import { findInvitee, tagCalendlyLink } from "@/lib/setter/bookings/calendly-invitees";
import { serviceAccountFromEnv, signAssertion } from "@/lib/setter/bookings/google-calendar";
import { calendarList } from "@/lib/setter/bookings/sync";
import { finalizeBubbles } from "@/lib/setter/core/bubbles";
import type { EffectiveHarness } from "@/lib/setter/harness/schema";

const CAL = "nahum@gmail.com";
const D = (s: string) => new Date(s);

function conv(over: Partial<CandidateConversation> & { id: string }): CandidateConversation {
  return { username: null, createdAt: D("2026-12-08T08:00:00Z"), name: null, emails: [], callOfferedAt: null, ...over };
}

describe("toCallEvent", () => {
  it("keeps a timed event with an outside guest", () => {
    const call = toCallEvent(
      {
        id: "e1",
        status: "confirmed",
        summary: "Llamada de valoración",
        created: "2026-12-08T09:00:00Z",
        start: { dateTime: "2026-12-11T15:00:00Z" },
        end: { dateTime: "2026-12-11T15:30:00Z" },
        attendees: [{ email: CAL, self: true }, { email: "Rocio@Example.com", displayName: "Rocío H" }],
      },
      CAL
    );
    expect(call).toMatchObject({ externalId: "e1", status: "SCHEDULED", inviteeEmails: ["rocio@example.com"], inviteeName: "Rocío H", viaCalendly: false });
  });

  it("takes the person's name from the title", () => {
    expect(nameFromTitle("ADMISIÓN | INTEGRA 1:1 — Rocío", false)).toBe("Rocío");
    expect(nameFromTitle("Llamada admisión 1-1 programa Integra — Ricardo", false)).toBe("Ricardo");
    expect(nameFromTitle("Ariel Magdalena y Nahum Melgar Arciniega", true)).toBe("Ariel Magdalena");
    expect(nameFromTitle("Ariel Magdalena y Nahum Melgar Arciniega", false)).toBeNull();
    expect(nameFromTitle("Gimnasio", false)).toBeNull();
  });

  it("drops the owner's own blocks and all-day events", () => {
    expect(toCallEvent({ id: "a", summary: "Gimnasio", start: { dateTime: "2026-12-11T07:00:00Z" } }, CAL)).toBeNull();
    expect(toCallEvent({ id: "b", summary: "Llamada", start: { date: "2026-12-11" }, attendees: [{ email: "x@y.com" }] }, CAL)).toBeNull();
  });

  it("keeps a hand-made event that names the Instagram user", () => {
    const call = toCallEvent({ id: "c", summary: "Llamada · @Mateullua", start: { dateTime: "2026-12-16T09:00:00Z" } }, CAL);
    expect(call?.externalId).toBe("c");
    expect(handlesIn(call?.title)).toEqual(["mateullua"]);
  });

  it("reads the e-mail from a Calendly description and marks cancellations", () => {
    const call = toCallEvent(
      {
        id: "d",
        status: "cancelled",
        summary: "Llamada admisión",
        description: "Invitee Email: ariel@mail.com\nCancel: https://calendly.com/cancellations/abc",
        start: { dateTime: "2026-12-11T16:00:00Z" },
      },
      CAL
    );
    expect(call).toMatchObject({ status: "CANCELED", viaCalendly: true, inviteeEmails: ["ariel@mail.com"] });
  });

  it("never takes the owner's other calendars for guests", () => {
    const group = "abc@group.calendar.google.com";
    const event = { id: "g", summary: "Llamada", start: { dateTime: "2026-12-11T15:00:00Z" }, attendees: [{ email: group, organizer: false }, { email: CAL }] };
    expect(toCallEvent(event, [CAL, group])).toBeNull();
    expect(toCallEvent({ ...event, attendees: [...event.attendees, { email: "ana@x.com" }] }, [CAL, group])?.inviteeEmails).toEqual(["ana@x.com"]);
    expect(calendarList(` ${CAL}, ${group} ,${CAL}`)).toEqual([CAL, group]);
  });

  it("keeps a bare cancelled instance so a known booking can be cancelled", () => {
    expect(toCallEvent({ id: "z", status: "cancelled" }, CAL)).toMatchObject({ externalId: "z", status: "CANCELED" });
  });
});

describe("attribute", () => {
  const base = { title: null, description: null, startAt: D("2026-12-11T15:00:00Z"), endAt: null, bookedAt: D("2026-12-09T10:00:00Z"), status: "SCHEDULED" as const, inviteeName: null, inviteeEmails: [], utmContent: null, viaCalendly: false, externalId: "e" };

  it("uses the utm_content of the setter's Calendly link first", () => {
    const r = attribute({ ...base, utmContent: "c2", inviteeEmails: ["a@b.com"] }, [conv({ id: "c1", emails: ["a@b.com"] }), conv({ id: "c2" })]);
    expect(r).toEqual({ conversationId: "c2", method: "UTM" });
  });

  it("matches the e-mail written in the DMs", () => {
    expect(attribute({ ...base, inviteeEmails: ["rocio@example.com"] }, [conv({ id: "c1", emails: ["Rocio@example.com"] })])).toEqual({ conversationId: "c1", method: "EMAIL" });
  });

  it("matches @usuario in the title", () => {
    expect(attribute({ ...base, title: "Llamada · @mateullua" }, [conv({ id: "c1", username: "mateullua" })])).toEqual({ conversationId: "c1", method: "USERNAME" });
  });

  it("matches by first name only when one conversation was offered the call shortly before", () => {
    const offered = D("2026-12-08T09:00:00Z");
    const one = [conv({ id: "c1", name: "Adriana", callOfferedAt: offered }), conv({ id: "c2", name: "Adriana" })];
    expect(attribute({ ...base, inviteeName: "Adriana Vallejo" }, one)).toEqual({ conversationId: "c1", method: "NAME" });
    const two = [conv({ id: "c1", name: "Adriana", callOfferedAt: offered }), conv({ id: "c3", name: "adriana", callOfferedAt: offered })];
    expect(attribute({ ...base, inviteeName: "Adriana Vallejo" }, two)).toBeNull();
  });

  it("attributes a booking made within the hour after the setter sent the link to one person", () => {
    const sent = D("2026-12-10T04:38:00Z");
    const call = { ...base, bookedAt: D("2026-12-10T04:47:00Z") };
    expect(attribute(call, [conv({ id: "ariel", linkSentAt: sent }), conv({ id: "old", linkSentAt: D("2026-12-10T02:00:00Z") })])).toEqual({ conversationId: "ariel", method: "TIMING" });
    expect(attribute(call, [conv({ id: "a", linkSentAt: sent }), conv({ id: "b", linkSentAt: D("2026-12-10T04:30:00Z") })])).toBeNull();
  });

  it("matches the start of the Instagram user when the setter never learnt the name", () => {
    const offered = D("2026-12-10T03:00:00Z");
    const convs = [conv({ id: "ariel", username: "arielkayakista", callOfferedAt: offered }), conv({ id: "nicole", username: "nicoledarielaa", callOfferedAt: offered })];
    expect(attribute({ ...base, bookedAt: D("2026-12-10T12:00:00Z"), inviteeName: "Ariel Magdalena" }, convs)).toEqual({ conversationId: "ariel", method: "NAME" });
  });

  it("ignores conversations that started after the booking", () => {
    expect(attribute({ ...base, inviteeEmails: ["x@y.com"] }, [conv({ id: "c1", emails: ["x@y.com"], createdAt: D("2026-12-12T00:00:00Z") })])).toBeNull();
  });
});

describe("billingVerdict", () => {
  const b = { status: "SCHEDULED", excluded: false, noShow: false, conversationId: "c1", matchMethod: "EMAIL" };
  it("counts attributed calls and asks for a look at name-only or unmatched ones", () => {
    expect(billingVerdict(b)).toBe("SI");
    expect(billingVerdict({ ...b, matchMethod: "NAME" })).toBe("REVISAR");
    expect(billingVerdict({ ...b, conversationId: null, matchMethod: null })).toBe("REVISAR");
    expect(billingVerdict({ ...b, status: "CANCELED" })).toBe("NO");
    expect(billingVerdict({ ...b, excluded: true })).toBe("NO");
  });
});

describe("Calendly links", () => {
  it("tags only Calendly links, once", () => {
    expect(tagCalendlyLink("https://calendly.com/n/llamada", "ck1")).toBe("https://calendly.com/n/llamada?utm_source=openreply&utm_content=ck1");
    expect(tagCalendlyLink("https://calendly.com/n/llamada?month=2026-12", "ck1")).toContain("&utm_content=ck1");
    expect(tagCalendlyLink("https://calendar.app.google/x", "ck1")).toBe("https://calendar.app.google/x");
    const once = tagCalendlyLink("https://calendly.com/n/l", "a");
    expect(tagCalendlyLink(once, "b")).toBe(once);
  });

  it("finalizeBubbles puts the conversation id in the booking link", () => {
    const h = { links: { AGENDA: "https://calendly.com/n/llamada", GUIA: "https://x.com/g" } } as unknown as EffectiveHarness;
    const out = finalizeBubbles(["Aquí tienes [AGENDA] y GUIA"], h, { trackingId: "conv1" });
    expect(out).toEqual(["Aquí tienes https://calendly.com/n/llamada?utm_source=openreply&utm_content=conv1 y https://x.com/g"]);
    expect(finalizeBubbles(["[AGENDA]"], h)).toEqual(["https://calendly.com/n/llamada"]);
  });

  it("finds the invitee behind a calendar event", () => {
    const inv = [{ startAt: D("2026-12-11T16:00:00Z"), email: "ariel@mail.com", name: "Ariel", utmContent: "c9", noShow: true, canceled: false }];
    expect(findInvitee(inv, D("2026-12-11T16:01:00Z"), ["Ariel@mail.com"])?.utmContent).toBe("c9");
    expect(findInvitee(inv, D("2026-12-11T17:00:00Z"), ["ariel@mail.com"])).toBeNull();
  });
});

describe("service account", () => {
  it("reads the key raw or in base64 and signs a verifiable RS256 assertion", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const json = JSON.stringify({ client_email: "sa@p.iam.gserviceaccount.com", private_key: pem });
    expect(serviceAccountFromEnv({ GOOGLE_SERVICE_ACCOUNT_JSON: json } as unknown as NodeJS.ProcessEnv)?.client_email).toBe("sa@p.iam.gserviceaccount.com");
    const key = serviceAccountFromEnv({ GOOGLE_SERVICE_ACCOUNT_JSON: Buffer.from(json).toString("base64") } as unknown as NodeJS.ProcessEnv)!;
    expect(serviceAccountFromEnv({} as unknown as NodeJS.ProcessEnv)).toBeNull();
    const jwt = signAssertion(key, D("2026-12-13T12:00:00Z"));
    const [h, c, s] = jwt.split(".");
    expect(JSON.parse(Buffer.from(c, "base64url").toString())).toMatchObject({ iss: "sa@p.iam.gserviceaccount.com", scope: expect.stringContaining("calendar.readonly") });
    expect(createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, s, "base64url")).toBe(true);
  });

  it("extracts e-mails from DM text", () => {
    expect(emailsIn("mi correo es Rocio.H@gmail.com.")).toEqual(["rocio.h@gmail.com"]);
  });
});
