import { describe, expect, it } from "vitest";
import type { ThreadMessage } from "@/lib/setter/thread";
import type { EffectiveHarness } from "@/lib/setter/harness/schema";
import {
  airtableRecordUrl,
  buildBriefSystem,
  buildBriefUserTurn,
  findCrmRecord,
  normalizeQuote,
  renderPreCallEmail,
  verifyQuotes,
  type PreCallEmailInput,
} from "@/lib/setter/bookings/precall";

const msg = (direction: "incoming" | "outgoing", text: string, sentVia: string | null = null): ThreadMessage => ({
  id: Math.random().toString(36),
  direction,
  text,
  createdAt: new Date("2026-12-14T10:00:00Z"),
  sentVia,
  hasAttachments: false,
});

const thread = [
  msg("outgoing", "Hola! Cuéntame qué te gustaría mejorar", "api"),
  msg("incoming", "Tengo hipotiroidismo y tomo Eutirox, y la tripa siempre hinchada después de comer"),
  msg("incoming", "Quiero bajar 8 kilos antes del verano pero el precio me echa un poco para atrás"),
];

const harness = {
  client: { ownerName: "Nahum", timeZone: "Europe/Madrid" },
  offers: [{ name: "Integra", summary: "programa completo" }],
  models: { writer: { model: "deepseek/x" } },
} as unknown as EffectiveHarness;

describe("verifyQuotes", () => {
  it("keeps quotes that are her words and drops invented ones", () => {
    const out = verifyQuotes(
      {
        resumen: " Quiere bajar peso. ",
        puntosClave: [
          { punto: "Objetivo con fecha", cita: "«Quiero bajar 8 kilos antes del verano»" },
          { punto: "Inventado", cita: "estoy desesperada" },
        ],
        salud: [
          { dato: "Hipotiroidismo con Eutirox", cita: "tengo HIPOTIROIDISMO y tomo eutirox" },
          { dato: "Hinchazón", cita: "la tripa siempre hinchada" },
        ],
      },
      thread
    );
    expect(out.resumen).toBe("Quiere bajar peso.");
    expect(out.puntosClave[0].cita).toBe("Quiero bajar 8 kilos antes del verano");
    expect(out.puntosClave[1].cita).toBe("");
    expect(out.salud.map((s) => s.cita)).toEqual(["tengo HIPOTIROIDISMO y tomo eutirox", "la tripa siempre hinchada"]);
  });

  it("never takes a quote from the account's own messages", () => {
    const out = verifyQuotes({ resumen: "x", puntosClave: [{ punto: "p", cita: "qué te gustaría mejorar" }], salud: [] }, thread);
    expect(out.puntosClave[0].cita).toBe("");
  });

  it("drops one-word quotes, which say nothing on their own", () => {
    const out = verifyQuotes({ resumen: "x", puntosClave: [{ punto: "p", cita: "Tengo" }], salud: [] }, thread);
    expect(out.puntosClave[0].cita).toBe("");
  });

  it("compares without accents, case or spacing", () => {
    expect(normalizeQuote("  Después   de COMER… ")).toBe("despues de comer");
  });
});

describe("prompt", () => {
  it("asks for every health detail and literal quotes", () => {
    const system = buildBriefSystem(harness);
    expect(system).toContain("TODOS los datos de salud");
    expect(system).toContain("copia exacta");
    const user = buildBriefUserTurn(thread, harness, { campaign: "PROTOCOLO", score: 7, callAt: "martes, 15 de diciembre, 11:15" });
    expect(user).toContain("YA ha reservado la llamada: martes, 15 de diciembre, 11:15");
    expect(user).toContain("Campaña de origen: PROTOCOLO");
    expect(user).toContain("Persona (2026-12-14): Tengo hipotiroidismo");
    expect(user).toContain("Nahum (automático)");
  });
});

const base: PreCallEmailInput = {
  ownerName: "Nahum",
  timeZone: "Europe/Madrid",
  startAt: new Date("2026-12-15T16:30:00Z"),
  title: "Llamada · @ana_fit",
  name: "Ana",
  emails: ["ana@example.com"],
  username: "ana_fit",
  fromSetter: true,
  campaign: "PROTOCOLO",
  program: "Integra",
  score: 7.25,
  crm: { url: airtableRecordUrl("appX", "tblY", "recZ"), stage: "Llamada agendada" },
  brief: {
    resumen: "Ana quiere bajar peso <rápido>.",
    puntosClave: [{ punto: "Le preocupa el precio", cita: "el precio me echa un poco para atrás" }],
    salud: [{ dato: "Hipotiroidismo", cita: "Tengo hipotiroidismo" }],
  },
};

describe("renderPreCallEmail", () => {
  it("puts the hour in the owner's zone, the quotes, health and the CRM link", () => {
    const mail = renderPreCallEmail(base);
    expect(mail.subject).toBe("En 1 hora: llamada con Ana (17:30)");
    expect(mail.text).toContain("a las 17:30 (CET)");
    expect(mail.text).toContain("«el precio me echa un poco para atrás»");
    expect(mail.text).toContain("SALUD (lo que contó)\n- Hipotiroidismo");
    expect(mail.text).toContain("Ficha en el CRM: https://airtable.com/appX/tblY/recZ");
    expect(mail.text).toContain("Setter de Instagram · campaña PROTOCOLO");
    expect(mail.html).toContain('href="https://airtable.com/appX/tblY/recZ"');
    expect(mail.html).toContain("https://instagram.com/ana_fit");
    expect(mail.html).toContain("&lt;rápido&gt;");
    expect(mail.html).not.toContain("<rápido>");
  });

  it("shows the hour where the owner is (Bali)", () => {
    const mail = renderPreCallEmail({ ...base, timeZone: "Asia/Makassar" });
    expect(mail.subject).toBe("En 1 hora: llamada con Ana (00:30)");
    expect(mail.text).toContain("miércoles, 16 de diciembre, a las 00:30 (GMT+8)");
  });

  it("says when she told nothing about health", () => {
    const mail = renderPreCallEmail({ ...base, brief: { ...base.brief!, salud: [] } });
    expect(mail.text).toContain("No contó nada de salud");
  });

  it("short version for a call that does not come from the setter", () => {
    const mail = renderPreCallEmail({ ...base, fromSetter: false, username: null, campaign: null, program: null, score: null, brief: null, crm: null });
    expect(mail.subject).toBe("En 1 hora: llamada con Ana (17:30)");
    expect(mail.text).toContain("No hay conversación del setter");
    expect(mail.text).toContain("Ficha en el CRM: no se ha encontrado.");
    expect(mail.text).not.toContain("RESUMEN");
    expect(mail.html).not.toContain("instagram.com");
  });
});

describe("findCrmRecord", () => {
  const lookup = { baseId: "appX", table: "tblY", token: "t", participantField: "ID de Instagram", emailField: "Email", stageField: "Etapa", programField: "Programa recomendado" };

  it("tries the Instagram id, then each e-mail, and builds the record link", async () => {
    const urls: string[] = [];
    const fake = (async (url: string) => {
      urls.push(decodeURIComponent(url));
      const hit = decodeURIComponent(url).includes("ana@example.com");
      return new Response(JSON.stringify({ records: hit ? [{ id: "rec1", fields: { Etapa: "Llamada agendada", "Programa recomendado": ["Integra"] } }] : [] }));
    }) as unknown as typeof fetch;
    const out = await findCrmRecord(lookup, { participantId: "123", emails: ["Ana@Example.com"] }, fake);
    expect(urls[0]).toContain("{ID de Instagram}='123'");
    expect(urls[1]).toContain("LOWER({Email})='ana@example.com'");
    expect(out).toEqual({ url: "https://airtable.com/appX/tblY/rec1", stage: "Llamada agendada", program: "Integra" });
  });

  it("returns null when Airtable fails", async () => {
    const fake = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    expect(await findCrmRecord(lookup, { participantId: "1", emails: [] }, fake)).toBeNull();
  });
});
