import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ log: vi.fn() }));
vi.mock("@/lib/db/client", () => ({ prisma: { operationalEvent: { create: h.log } } }));

import { sendAlert } from "@/lib/setter/alert";
import { getSetterConfig, type SetterConfig } from "@/lib/setter/config";
import { createSetterToken, readSetterToken, setterLink } from "@/lib/setter/links";
import { canMoveStage } from "@/lib/setter/stages";
import { lessonsBlock } from "@/lib/setter/lessons";
import { systemBlocks } from "@/lib/setter/brain";

const env = { ENCRYPTION_KEY: "b".repeat(64) } as unknown as NodeJS.ProcessEnv;
const fetchMock = vi.fn();
const saved = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  h.log.mockResolvedValue({});
  fetchMock.mockResolvedValue({ ok: true, status: 200 });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...saved };
});

describe("signed setter links", () => {
  it("reads back what it signed until it expires", () => {
    const now = new Date("2026-12-05T10:00:00Z");
    const token = createSetterToken("review", "ev1", { now, env });
    expect(readSetterToken(token, { now, env })).toMatchObject({ a: "review", id: "ev1" });
    expect(readSetterToken(token, { now: new Date("2026-12-18T10:00:00Z"), env })).not.toBeNull();
    expect(readSetterToken(token, { now: new Date("2026-12-20T10:00:00Z"), env })).toBeNull();
  });

  it("rejects tampered tokens, other keys and garbage", () => {
    const token = createSetterToken("call", "sc1", { env });
    const [body, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ a: "call", id: "otra", exp: 9_999_999_999 })).toString("base64url");
    expect(readSetterToken(`${forged}.${sig}`, { env })).toBeNull();
    expect(readSetterToken(`${body}.${sig}x`, { env })).toBeNull();
    expect(readSetterToken(token, { env: { ENCRYPTION_KEY: "c".repeat(64) } as unknown as NodeJS.ProcessEnv })).toBeNull();
    expect(readSetterToken("nada", { env })).toBeNull();
    expect(readSetterToken(token, { env: {} as NodeJS.ProcessEnv })).toBeNull();
  });

  it("builds no link without a public address or a key", () => {
    expect(setterLink("", "review", "ev1", env)).toBeNull();
    expect(setterLink("https://app.example", "review", "ev1", {} as NodeJS.ProcessEnv)).toBeNull();
    expect(setterLink("https://app.example", "review", "ev1", env)).toMatch(/^https:\/\/app\.example\/setter\//);
  });
});

describe("funnel stages", () => {
  it("only moves forward, reopens closed ones and accepts a booked call from anywhere", () => {
    expect(canMoveStage("OPEN", "LINK_SENT")).toBe(true);
    expect(canMoveStage("OPEN", "SLOT_REQUESTED")).toBe(true);
    expect(canMoveStage("SLOT_REQUESTED", "LINK_SENT")).toBe(false);
    expect(canMoveStage("SLOT_REQUESTED", "HANDED_OFF")).toBe(false);
    expect(canMoveStage("OPEN", "HANDED_OFF")).toBe(true);
    expect(canMoveStage("HANDED_OFF", "CALL_BOOKED")).toBe(true);
    expect(canMoveStage("CALL_BOOKED", "CLOSED")).toBe(false);
    expect(canMoveStage("CLOSED", "OPEN")).toBe(true);
    expect(canMoveStage("OPEN", "OPEN")).toBe(false);
    expect(canMoveStage(null, "OPEN")).toBe(true);
  });
});

describe("email alerts", () => {
  const config = { alertProvider: "email", alertEmail: "owner@example.com", dryRunEmail: "reviewer@example.com" } as SetterConfig;

  it("sends through Resend with buttons, and keeps the details out of the log", async () => {
    process.env.EMAIL_FROM = "Setter <setter@example.com>";
    process.env.RESEND_API_KEY = "re_x";
    delete process.env.EMAIL_SERVER;
    await expect(
      sendAlert({ config, target: "owner", subject: "Llamada", text: "Quiere la llamada", details: ["Correo: ana@example.com"], links: [{ label: "Confirmar", url: "https://app.example/setter/t" }] })
    ).resolves.toBe("sent");
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.resend.com/emails");
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toMatchObject({ to: ["owner@example.com"], subject: "Llamada", from: "Setter <setter@example.com>" });
    expect(body.text).toContain("Correo: ana@example.com");
    expect(body.html).toContain('href="https://app.example/setter/t"');

    await sendAlert({ config, target: "reviewer", text: "<b>borrador</b>" });
    const second = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(second.to).toEqual(["reviewer@example.com"]);
    expect(second.html).toContain("&lt;b&gt;borrador&lt;/b&gt;");
  });

  it("logs instead when mail is not set up, without the private details", async () => {
    delete process.env.EMAIL_FROM;
    await expect(sendAlert({ config, target: "owner", text: "Quiere la llamada", details: ["Correo: ana@example.com"] })).resolves.toBe("failed");
    expect(h.log.mock.calls[0][0].data.message).not.toContain("ana@example.com");
    await expect(sendAlert({ config: { ...config, alertEmail: undefined }, target: "owner", text: "x" })).resolves.toBe("logged");
  });
});

describe("account settings for email and knowledge", () => {
  it("reads the account's own addresses and knowledge, and the public address", () => {
    Object.assign(process.env, {
      SETTER_ALERT_PROVIDER: "email",
      SETTER_PROMPT__CUENTA_D: "prompt",
      SETTER_ALERT_EMAIL__CUENTA_D: "owner@example.com",
      SETTER_DRYRUN_EMAIL__CUENTA_D: "reviewer@example.com",
      SETTER_KNOWLEDGE__CUENTA_D: "Activa: 90 días\\nIntegra: 1:1",
      SETTER_ALERT_EMAIL: "general@example.com",
      NEXTAUTH_URL: "https://app.example/",
    });
    const config = getSetterConfig("cuenta_d");
    expect(config.alertProvider).toBe("email");
    expect(config.alertEmail).toBe("owner@example.com");
    expect(config.dryRunEmail).toBe("reviewer@example.com");
    expect(config.knowledge).toBe("Activa: 90 días\nIntegra: 1:1");
    expect(config.publicUrl).toBe("https://app.example");
    expect(getSetterConfig("otra_cuenta").alertEmail).toBe("general@example.com");
  });
});

describe("prompt layers", () => {
  const config = { prompt: "PROMPT", promptPath: "", knowledge: "DATOS", knowledgePath: "", ownerName: "Ana", contactLabel: "Persona", links: [] } as unknown as SetterConfig;

  it("puts the knowledge after the prompt and the lessons last, each cache point on a stable block", () => {
    const blocks = systemBlocks(config, undefined, [
      { kind: "RULE", text: "No preguntes dos veces lo mismo" },
      { kind: "EXAMPLE", text: "Dice que no tiene tiempo", reply: "Te entiendo !! Por eso…" },
    ]);
    expect(blocks.map((b) => b.text.split("\n")[0])).toEqual(["PROMPT", "## Base de conocimiento", "## Formato de respuesta (instrucciones técnicas)", "## Correcciones aprendidas"]);
    expect(blocks[1].text).toContain("DATOS");
    expect(blocks.map((b) => Boolean(b.cache_control))).toEqual([false, false, true, true]);
    expect(blocks[2].text).toContain("pedir_hueco");
  });

  it("leaves out empty layers", () => {
    const blocks = systemBlocks({ ...config, knowledge: "" } as SetterConfig);
    expect(blocks).toHaveLength(2);
    expect(lessonsBlock([])).toBe("");
    expect(lessonsBlock([{ kind: "EXAMPLE", text: "sin respuesta" }])).toBe("");
  });
});
