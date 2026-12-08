import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  eventFind: vi.fn(),
  eventFindFirst: vi.fn(),
  eventUpdate: vi.fn(),
  convFind: vi.fn(),
  convFindMany: vi.fn(),
  convUpdate: vi.fn(),
  stageCreate: vi.fn(),
  stageFindMany: vi.fn(),
  lessonCreate: vi.fn(),
  lessonFind: vi.fn(),
  lessonUpdate: vi.fn(),
  lessonFindMany: vi.fn(),
  accountFind: vi.fn(),
  accountFindMany: vi.fn(),
  automationFindMany: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  prisma: {
    setterEvent: { findUnique: h.eventFind, findFirst: h.eventFindFirst, update: h.eventUpdate },
    setterConversation: { findUnique: h.convFind, findMany: h.convFindMany, update: h.convUpdate },
    setterStageChange: { create: h.stageCreate, findMany: h.stageFindMany },
    setterLesson: { create: h.lessonCreate, findUnique: h.lessonFind, update: h.lessonUpdate, findMany: h.lessonFindMany },
    instagramAccount: { findUnique: h.accountFind, findMany: h.accountFindMany },
    automation: { findMany: h.automationFindMany },
  },
}));

import { approveDraft, bubblesFromText, correctDraft, loadSetterPage, setLessonActive, settleCall } from "@/lib/setter/review";
import { createSetterToken } from "@/lib/setter/links";
import { listSetterConversations, setterConversationsCsv } from "@/lib/integrations/setter";

const saved = { ...process.env };
const draftEvent = {
  id: "ev1",
  kind: "DRAFT",
  conversationId: "sc1",
  createdAt: new Date("2026-12-05T10:00:00Z"),
  detail: { mensajes: ["¿Desde cuándo?"], fase: "fase 2", accion: "seguir", motivo: "sigue", programa: "activa", contexto: ["llevo años hinchada"] },
};
const conversation = { id: "sc1", instagramAccountId: "acc1", participantUsername: "ana", stage: "SLOT_REQUESTED", status: "ACTIVE", program: "integra" };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ENCRYPTION_KEY = "d".repeat(64);
  h.eventFind.mockResolvedValue(draftEvent);
  h.convFind.mockResolvedValue(conversation);
  h.eventUpdate.mockResolvedValue({});
  h.convUpdate.mockResolvedValue({});
  h.stageCreate.mockResolvedValue({});
  h.lessonCreate.mockResolvedValue({});
});
afterEach(() => {
  process.env = { ...saved };
});

describe("reviewing a dry-run draft", () => {
  const token = () => createSetterToken("review", "ev1");

  it("shows the draft and what she wrote", async () => {
    const view = await loadSetterPage(token());
    expect(view).toMatchObject({ kind: "review", username: "ana", mensajes: ["¿Desde cuándo?"], contexto: ["llevo años hinchada"], programa: "activa" });
  });

  it("approves it", async () => {
    await expect(approveDraft(token())).resolves.toBe(true);
    expect(h.eventUpdate.mock.calls[0][0].data.detail.review).toMatchObject({ status: "approved" });
  });

  it("saves the correction and turns it into a rule or an example for the account", async () => {
    await expect(correctDraft(token(), { mensajes: "Uff, te entiendo !!\n\n¿Desde cuándo llevas así?", guardar: "regla", regla: "Valida antes de preguntar" })).resolves.toBe("ok");
    expect(h.eventUpdate.mock.calls[0][0].data.detail.review).toMatchObject({ status: "corrected", mensajes: ["Uff, te entiendo !!", "¿Desde cuándo llevas así?"] });
    expect(h.lessonCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ instagramAccountId: "acc1", kind: "RULE", text: "Valida antes de preguntar" }) });

    await correctDraft(token(), { mensajes: "Te entiendo !!", guardar: "ejemplo", situacion: "" });
    expect(h.lessonCreate).toHaveBeenLastCalledWith({ data: expect.objectContaining({ kind: "EXAMPLE", text: "llevo años hinchada", reply: "Te entiendo !!" }) });
  });

  it("refuses an empty correction and links for something else", async () => {
    await expect(correctDraft(token(), { mensajes: "   ", guardar: "nada" })).resolves.toBe("empty");
    await expect(approveDraft(createSetterToken("call", "ev1"))).resolves.toBe(false);
    await expect(approveDraft("x.y")).resolves.toBe(false);
    expect(h.eventUpdate).not.toHaveBeenCalled();
  });

  it("splits bubbles on blank lines, four at most (three plus the campaign's link)", () => {
    expect(bubblesFromText("uno\r\n\r\ndos\n \ntres\n\ncuatro\n\ncinco")).toEqual(["uno", "dos", "tres", "cuatro"]);
  });
});

describe("settling a requested call", () => {
  it("marks it booked, or not a fit (which also stops the setter)", async () => {
    const token = createSetterToken("call", "sc1");
    await expect(settleCall(token, "booked")).resolves.toBe(true);
    expect(h.stageCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ fromStage: "SLOT_REQUESTED", toStage: "CALL_BOOKED" }) });

    await settleCall(token, "not_a_fit");
    expect(h.stageCreate).toHaveBeenLastCalledWith({ data: expect.objectContaining({ toStage: "CLOSED" }) });
    expect(h.convUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "CLOSED" }) }));
  });

  it("shows the availability the setter collected", async () => {
    h.eventFindFirst.mockResolvedValue({ detail: { hueco: { disponibilidad: "jueves tarde", zona_horaria: "Perú", correo: "ana@example.com" } } });
    await expect(loadSetterPage(createSetterToken("call", "sc1"))).resolves.toMatchObject({ kind: "call", stageLabel: "hueco pedido", slot: { disponibilidad: "jueves tarde" } });
  });
});

describe("learned lessons", () => {
  it("only toggles lessons of the account the link is for", async () => {
    const token = createSetterToken("lessons", "acc1");
    h.lessonFind.mockResolvedValue({ id: "l1", instagramAccountId: "acc1" });
    await expect(setLessonActive(token, "l1", false)).resolves.toBe(true);
    expect(h.lessonUpdate).toHaveBeenCalledWith({ where: { id: "l1" }, data: { active: false } });
    h.lessonFind.mockResolvedValue({ id: "l2", instagramAccountId: "otra" });
    await expect(setLessonActive(token, "l2", false)).resolves.toBe(false);
    expect(h.lessonUpdate).toHaveBeenCalledTimes(1);
  });
});

describe("setter export for KPI dashboards", () => {
  it("lists the workspace's conversations with the first date of each stage, as CSV", async () => {
    h.accountFindMany.mockResolvedValue([{ id: "acc1", username: "cuenta_c" }]);
    h.convFindMany.mockResolvedValue([
      {
        id: "sc1", instagramAccountId: "acc1", participantUsername: "ana", sourceAutomationId: "auto1", program: "activa", stage: "CALL_BOOKED",
        status: "CLOSED", statusReason: "ha reservado, gracias", turns: 6, createdAt: new Date("2026-12-01T10:00:00Z"),
        lastIncomingAt: new Date("2026-12-02T10:00:00Z"), lastReplyAt: new Date("2026-12-02T10:01:00Z"),
      },
    ]);
    h.stageFindMany.mockResolvedValue([
      { conversationId: "sc1", toStage: "OPEN", createdAt: new Date("2026-12-01T10:00:00Z") },
      { conversationId: "sc1", toStage: "SLOT_REQUESTED", createdAt: new Date("2026-12-02T09:00:00Z") },
      { conversationId: "sc1", toStage: "CALL_BOOKED", createdAt: new Date("2026-12-02T12:00:00Z") },
    ]);
    h.automationFindMany.mockResolvedValue([{ id: "auto1", keywords: ["CAMBIO"] }]);

    const rows = await listSetterConversations({ workspaceId: "w1", keyId: "k1", scopes: ["campaigns:read"] });
    expect(h.stageFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ dryRun: false }) }));
    expect(rows[0]).toMatchObject({ account: "cuenta_c", campaignKeywords: ["CAMBIO"], reachedAt: { SLOT_REQUESTED: "2026-12-02T09:00:00.000Z" } });

    const csv = setterConversationsCsv(rows).split("\r\n");
    expect(csv[0]).toBe("id,cuenta,usuario,palabras_campana,programa,etapa,estado,motivo,turnos,empezada,ultimo_mensaje_persona,ultima_respuesta,fecha_open,fecha_link_sent,fecha_slot_requested,fecha_call_booked,fecha_handed_off,fecha_closed");
    expect(csv[1]).toContain('"ha reservado, gracias"');
    expect(csv[1]).toContain("2026-12-02T12:00:00.000Z");
  });

  it("needs the read scope", async () => {
    await expect(listSetterConversations({ workspaceId: "w1", keyId: "k1", scopes: [] })).rejects.toThrow("Missing scope");
  });
});
