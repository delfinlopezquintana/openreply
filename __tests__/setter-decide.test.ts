import { describe, expect, it } from "vitest";
import {
  containsTemplate,
  decide,
  hasRealText,
  insideMessagingWindow,
  MAX_TEMPLATE_FOLLOW_UPS,
  reminderAt,
  withoutTrailingAutomated,
  type SetterState,
} from "@/lib/setter/decide";
import { normalizeThread, type ThreadMessage } from "@/lib/setter/thread";
import { cleanReply, renderTranscript, splitSlashBubbles, systemBlocks } from "@/lib/setter/brain";
import type { SetterConfig } from "@/lib/setter/config";

const PHRASE = "gracias por seguirme";
const TEMPLATE = "hola! ¿qué tal? 🙂\n\ngracias por seguirme… ¿qué te trajo por aquí?";
const now = new Date("2026-11-28T12:00:00Z");
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);

let seq = 0;
function msg(direction: "incoming" | "outgoing", text: string, minutes: number, extra: Partial<ThreadMessage> = {}): ThreadMessage {
  seq += 1;
  return { id: `m${seq}`, direction, text, createdAt: minutesAgo(minutes), sentVia: null, hasAttachments: false, ...extra };
}

const base = { templatePhrase: PHRASE, now, debounceMs: 60_000 };

function active(overrides: Partial<SetterState> = {}): SetterState {
  return { status: "ACTIVE", createdAt: minutesAgo(30), sentMessageIds: [], sentTexts: [], ...overrides };
}

describe("setter template detection", () => {
  it("matches the phrase ignoring accents, case and spacing", () => {
    expect(containsTemplate("GRACIAS  por seguirme…", PHRASE)).toBe(true);
    expect(containsTemplate("gracías por seguírme", PHRASE)).toBe(true);
    expect(containsTemplate("gracias por escribirme", PHRASE)).toBe(false);
  });
});

describe("setter decision", () => {
  it("starts when the owner's last message is the template and she answered", () => {
    const thread = [msg("outgoing", TEMPLATE, 120), msg("incoming", "me pasa lo de nunca es suficiente", 5)];
    expect(decide({ ...base, state: null, thread })).toEqual({ action: "reply", start: true });
  });

  it("ignores conversations without the template", () => {
    const thread = [msg("outgoing", "hola! gracias por tu mensaje", 120), msg("incoming", "cambio", 5)];
    expect(decide({ ...base, state: null, thread })).toEqual({ action: "ignore", reason: "no_template" });
  });

  it("looks at the owner's LAST message, not an old template", () => {
    const thread = [
      msg("outgoing", TEMPLATE, 600),
      msg("incoming", "hola", 500),
      msg("outgoing", "jaja te cuento luego", 400),
      msg("incoming", "vale", 5),
    ];
    expect(decide({ ...base, state: null, thread }).action).toBe("ignore");
  });

  it("does not treat an automation send as the owner's template", () => {
    const thread = [msg("outgoing", TEMPLATE, 120, { sentVia: "automation" }), msg("incoming", "hola", 5)];
    expect(decide({ ...base, state: null, thread }).action).toBe("ignore");
  });

  it("answers several bubbles once, after the last one settles", () => {
    const thread = [msg("outgoing", TEMPLATE, 120), msg("incoming", "uf", 0.5), msg("incoming", "piloto automático total", 0.2)];
    expect(decide({ ...base, state: null, thread }).action).toBe("wait");
  });

  it("never answers when the newest message is already outgoing", () => {
    const thread = [msg("outgoing", TEMPLATE, 120), msg("incoming", "hola", 10), msg("outgoing", "ay qué bonito", 2)];
    expect(decide({ ...base, state: active(), thread })).toEqual({ action: "ignore", reason: "already_answered" });
  });

  it("continues an active conversation through the setter's own messages", () => {
    const own = msg("outgoing", "te entiendo muchísimo 🤍", 20);
    const thread = [msg("outgoing", TEMPLATE, 120), msg("incoming", "hola", 40), own, msg("incoming", "en el trabajo", 5)];
    expect(decide({ ...base, state: active({ sentMessageIds: [own.id] }), thread })).toEqual({ action: "reply", start: false });
    // Same result when only the text was remembered (ids can differ between APIs).
    expect(decide({ ...base, state: active({ sentTexts: ["Te entiendo muchísimo 🤍"] }), thread }).action).toBe("reply");
  });

  it("steps aside for good when the owner typed in the app", () => {
    const thread = [msg("outgoing", TEMPLATE, 120), msg("incoming", "hola", 40), msg("outgoing", "te escribo yo ahora", 20), msg("incoming", "vale!", 5)];
    expect(decide({ ...base, state: active(), thread })).toEqual({ action: "takeover", reason: "owner_typed" });
  });

  it("stays out of conversations it handed off, lost or closed", () => {
    const thread = [msg("outgoing", TEMPLATE, 120), msg("incoming", "hola", 5)];
    for (const status of ["HANDED_OFF", "OWNER_TOOK_OVER", "CLOSED"] as const) {
      expect(decide({ ...base, state: active({ status }), thread }).action).toBe("ignore");
    }
  });

  it("hands audio-only answers to the owner", () => {
    const thread = [msg("outgoing", TEMPLATE, 120), msg("incoming", "", 5, { hasAttachments: true })];
    expect(decide({ ...base, state: null, thread })).toEqual({ action: "handoff", reason: "attachment_only" });
  });
});

describe("setter start after the account's hand-typed follow-up", () => {
  const DAY = 60 * 24;

  it("starts when she answers the «todo bien?» sent after an unanswered template", () => {
    const thread = [msg("outgoing", TEMPLATE, 2 * DAY), msg("outgoing", "Hola Ana, todo bien? ✨", DAY), msg("incoming", "sii todo bien y tú?", 5)];
    expect(decide({ ...base, state: null, thread })).toEqual({ action: "reply", start: true });
  });

  it("does not start when she had answered and the account went on by hand", () => {
    const thread = [
      msg("outgoing", TEMPLATE, 2 * DAY),
      msg("incoming", "piloto automático", DAY + 60),
      msg("outgoing", "Hola Ana, todo bien?", DAY),
      msg("incoming", "sí!", 5),
    ];
    expect(decide({ ...base, state: null, thread })).toEqual({ action: "ignore", reason: "no_template" });
  });

  it("does not start on a «todo bien?» without the template before it", () => {
    const thread = [msg("outgoing", "Hola Ana, todo bien?", DAY), msg("incoming", "sí!", 5)];
    expect(decide({ ...base, state: null, thread })).toEqual({ action: "ignore", reason: "no_template" });
  });

  it("counts an opening pasted in several bubbles as one send", () => {
    const thread = [
      msg("outgoing", "Hola Ana, qué tal estás?🤍", 3 * DAY),
      msg("outgoing", TEMPLATE, 3 * DAY - 0.2),
      msg("outgoing", "por eso me gusta conocer a quien me empieza a seguir", 3 * DAY - 0.4),
      msg("outgoing", "Cuéntame, con qué te identificas más?", 3 * DAY - 0.6),
      msg("outgoing", "Hola Ana, todo bien?", 2 * DAY),
      msg("outgoing", "Hola Ana 💫", DAY),
      msg("incoming", "perdona! sí", 5),
    ];
    expect(decide({ ...base, state: null, thread })).toEqual({ action: "reply", start: true });
  });

  it(`stops after ${MAX_TEMPLATE_FOLLOW_UPS} follow-ups`, () => {
    const followUps = Array.from({ length: MAX_TEMPLATE_FOLLOW_UPS + 1 }, (_, i) => msg("outgoing", "Hola Ana, todo bien?", (MAX_TEMPLATE_FOLLOW_UPS + 1 - i) * DAY));
    const thread = [msg("outgoing", TEMPLATE, (MAX_TEMPLATE_FOLLOW_UPS + 2) * DAY), ...followUps, msg("incoming", "hola!", 5)];
    expect(decide({ ...base, state: null, thread }).action).toBe("ignore");
  });

  it("does not count an automated send as the account's follow-up", () => {
    const thread = [msg("outgoing", TEMPLATE, 2 * DAY), msg("outgoing", "mira esto", DAY, { sentVia: "automation" }), msg("incoming", "vale", 5)];
    expect(decide({ ...base, state: null, thread }).action).toBe("ignore");
  });
});

describe("setter timing", () => {
  it("keeps automated sends inside Meta's 24 h window with a margin", () => {
    expect(insideMessagingWindow(minutesAgo(22 * 60), now)).toBe(true);
    expect(insideMessagingWindow(minutesAgo(23.6 * 60), now)).toBe(false);
    expect(insideMessagingWindow(null, now)).toBe(false);
  });

  it("puts the reminder 20-22 h after her last message", () => {
    const last = minutesAgo(0);
    const hours = (d: Date) => (d.getTime() - last.getTime()) / 3_600_000;
    expect(hours(reminderAt(last, 20, 22, () => 0))).toBe(20);
    expect(hours(reminderAt(last, 20, 22, () => 1))).toBe(22);
  });
});

describe("setter thread and reply shaping", () => {
  it("normalizes Zernio messages oldest first and drops deleted ones", () => {
    const thread = normalizeThread([
      { id: "b", message: "segundo", direction: "incoming", createdAt: "2026-11-28T10:00:00Z", attachments: [] },
      { id: "a", message: "primero", direction: "outgoing", createdAt: "2026-11-28T09:00:00Z", sentVia: null },
      { id: "c", message: "borrado", direction: "incoming", createdAt: "2026-11-28T11:00:00Z", isDeleted: true },
    ]);
    expect(thread.map((m) => m.id)).toEqual(["a", "b"]);
  });

  it("labels the transcript and marks messages without text", () => {
    const thread = [msg("outgoing", TEMPLATE, 120), msg("incoming", "", 5, { hasAttachments: true })];
    const text = renderTranscript({ thread, now, participantName: "ana", ownerName: "Marta", contactLabel: "Persona" });
    expect(text).toContain("@ana");
    expect(text).toContain("Marta (hace 2 h)");
    expect(text).toContain("Persona (hace 5 min): [audio, foto o archivo sin texto]");
  });

  it("caps bubbles at three and rejects an empty reply that should speak", () => {
    const extra = { programa: "sin_decidir", hueco: null, avisar: null, llamada_reservada: false };
    const reply = cleanReply({ mensajes: [" uno ", "", "dos", "tres", "cuatro"], accion: "seguir", motivo: "m", fase: "fase 2", ...extra });
    expect(reply.mensajes).toEqual(["uno", "dos", "tres"]);
    expect(() => cleanReply({ mensajes: [" "], accion: "seguir", motivo: "m", fase: "f", ...extra })).toThrow();
    expect(() => cleanReply({ mensajes: [], accion: "pedir_hueco", motivo: "m", fase: "f", ...extra })).toThrow();
    expect(cleanReply({ mensajes: [], accion: "no_contestar", motivo: "spam", fase: "f", ...extra }).mensajes).toEqual([]);
  });

  it("never sends the « / » bubble separator: splits it while there is room, then uses a line break", () => {
    expect(splitSlashBubbles(["Te entiendo", "Gracias 🥰 / Y cómo te gustaría sentirte?"])).toEqual([
      "Te entiendo",
      "Gracias 🥰",
      "Y cómo te gustaría sentirte?",
    ]);
    expect(splitSlashBubbles(["a / b", "c", "d / e"])).toEqual(["a\nb", "c", "d\ne"]);
    expect(splitSlashBubbles(["a / b / c / d"])).toEqual(["a", "b", "c\nd"]);
    expect(splitSlashBubbles(["Mi web: https://alinehada.com/ y/o el link"])).toEqual(["Mi web: https://alinehada.com/ y/o el link"]);
  });
});

describe("setter without a template phrase (campaign hand-over only)", () => {
  it("never takes on a conversation by hand: an empty phrase would match everything", () => {
    const thread = [msg("outgoing", "hola", 120), msg("incoming", "hola!", 5)];
    expect(decide({ ...base, templatePhrase: "", state: null, thread })).toEqual({ action: "ignore", reason: "no_template" });
  });

  it("answers a conversation a campaign handed over", () => {
    const thread = [msg("outgoing", "¿qué te gustaría mejorar?", 10, { sentVia: "api" }), msg("incoming", "perder grasa", 5)];
    const state = active({ createdAt: minutesAgo(11), sourceAutomationId: "auto1" });
    expect(decide({ ...base, templatePhrase: "", state, thread })).toEqual({ action: "reply", start: false });
  });

  it("does not mistake the campaign's opening DM for the owner typing, even without sentVia", () => {
    const opening = "¡Hola! ¿Qué te gustaría mejorar?";
    const thread = [msg("outgoing", opening, 10), msg("incoming", "perder grasa", 5)];
    const state = active({ createdAt: minutesAgo(11), sentTexts: [opening], sourceAutomationId: "auto1" });
    expect(decide({ ...base, templatePhrase: "", state, thread })).toEqual({ action: "reply", start: false });
  });

  it("still steps aside for good when the owner types after the hand-over", () => {
    const opening = "¿Qué te gustaría mejorar?";
    const thread = [msg("outgoing", opening, 10, { sentVia: "api" }), msg("incoming", "perder grasa", 8), msg("outgoing", "te escribo yo", 6), msg("incoming", "vale", 5)];
    const state = active({ createdAt: minutesAgo(11), sentTexts: [opening], sourceAutomationId: "auto1" });
    expect(decide({ ...base, templatePhrase: "", state, thread })).toEqual({ action: "takeover", reason: "owner_typed" });
  });
});

describe("dry-run drafts after a campaign's fixed follow-up", () => {
  it("drops only the automated messages at the end of the thread", () => {
    const thread = [
      msg("outgoing", "pregunta", 10, { sentVia: "api" }),
      msg("incoming", "respuesta", 5),
      msg("outgoing", "te dejo el enlace", 4, { sentVia: "api" }),
    ];
    expect(withoutTrailingAutomated(thread).map((m) => m.text)).toEqual(["pregunta", "respuesta"]);
    const typed = [...thread.slice(0, 2), msg("outgoing", "te escribo yo", 3)];
    expect(withoutTrailingAutomated(typed)).toHaveLength(3);
  });
});

describe("transcript of a handed-over conversation", () => {
  it("marks only the owner's hand-typed messages", () => {
    const opening = "¿Qué te gustaría mejorar?";
    const thread = [
      msg("outgoing", "hace tiempo te escribí yo", 60 * 24 * 30),
      msg("outgoing", "aquí tienes la guía", 60 * 24 * 20, { sentVia: "api" }),
      msg("outgoing", opening, 10),
      msg("incoming", "perder grasa", 5),
    ];
    const handover = { keywords: ["PALABRA"], state: { sentMessageIds: [], sentTexts: [opening] } };
    const text = renderTranscript({ thread, now, ownerName: "Cuenta", contactLabel: "Persona", handover });
    expect(text.match(/Cuenta \(a mano\)/g)).toHaveLength(1);
    expect(text).toContain("Cuenta (a mano) (hace 30 días): hace tiempo te escribí yo");
    // Manual mode keeps the transcript exactly as before.
    expect(renderTranscript({ thread, now, ownerName: "Cuenta", contactLabel: "Persona" })).not.toContain("(a mano)");
  });
});

describe("setter thread: what Zernio says about each message", () => {
  it("keeps attachment types, story replies and story mentions", () => {
    const [reply, card, mention, plain] = normalizeThread([
      { id: "a", direction: "incoming", message: "😍", createdAt: "2026-12-05T11:46:00Z", storyReply: { storyId: "1", storyUrl: "https://x" } },
      { id: "b", direction: "outgoing", message: "", createdAt: "2026-12-05T11:47:00Z", attachments: [{ type: "template", payload: {} }] },
      { id: "c", direction: "incoming", message: "", createdAt: "2026-12-05T11:48:00Z", isStoryMention: true, attachments: [{ payload: {} }] },
      { id: "d", direction: "incoming", message: "hola", createdAt: "2026-12-05T11:49:00Z", storyReply: null, isStoryMention: false },
    ]);
    expect(reply).toMatchObject({ storyReply: true, hasAttachments: false });
    expect(reply.attachmentTypes).toBeUndefined();
    expect(card).toMatchObject({ attachmentTypes: ["template"], hasAttachments: true });
    expect(mention).toMatchObject({ storyMention: true, attachmentTypes: [""] });
    expect(plain.storyReply).toBeUndefined();
    expect(plain.storyMention).toBeUndefined();
  });

  it("tells the model about story replies and old automation buttons", () => {
    const thread = [
      msg("outgoing", "", 600, { attachmentTypes: ["template"], hasAttachments: true }),
      msg("incoming", "😍", 300, { storyReply: true }),
      msg("incoming", "", 200, { storyReply: true }),
      msg("incoming", "", 100, { storyMention: true, hasAttachments: true }),
      msg("incoming", "¿cómo empiezo?", 5),
    ];
    const handover = { keywords: [], state: { sentMessageIds: [], sentTexts: [] }, source: "contact" as const };
    const text = renderTranscript({ thread, now, ownerName: "Nahum", contactLabel: "Persona", handover });
    expect(text).toContain("Nahum (hace 10 h): [mensaje automático con botones, de una herramienta anterior]");
    expect(text).not.toContain("(a mano)");
    expect(text).toContain("Persona (hace 5 h): [respuesta a una historia tuya] 😍");
    expect(text).toContain("[respuesta a una historia tuya] (sin texto)");
    expect(text).toContain("[te ha mencionado en su historia]");
    expect(text).toContain("Persona (hace 5 min): ¿cómo empiezo?");
  });
});

describe("setter taking new conversations (SETTER_TAKE_NEW_CONVERSATIONS)", () => {
  const fresh = { ...base, templatePhrase: "", takeNewConversations: true };

  it("is off by default: without the template, a new DM is left alone", () => {
    const thread = [msg("incoming", "hola! quería información del programa", 5)];
    expect(decide({ ...base, templatePhrase: "", state: null, thread })).toEqual({ action: "ignore", reason: "no_template" });
    expect(decide({ ...base, state: null, thread })).toEqual({ action: "ignore", reason: "no_template" });
  });

  it("takes a DM or a story reply that a new person starts with words", () => {
    const thread = [msg("incoming", "hola! quería información del programa", 5)];
    expect(decide({ ...fresh, state: null, thread })).toStrictEqual({ action: "reply", start: true, origin: "contact" });
    expect(decide({ ...fresh, state: null, thread: [msg("incoming", "qué buena historia, ¿cómo empiezo?", 5)] }).action).toBe("reply");
  });

  it("leaves it alone when someone typed in it from the account", () => {
    const thread = [msg("outgoing", "jaja gracias guapa", 600), msg("incoming", "oye, ¿cómo funciona tu programa?", 5)];
    expect(decide({ ...fresh, state: null, thread })).toEqual({ action: "ignore", reason: "owner_typed_before" });
  });

  it("takes it when the account only sent automated messages (a campaign's guide)", () => {
    const thread = [
      msg("incoming", "PROTOCOLO", 30),
      msg("outgoing", "¡Aquí tienes la guía! https://guia.example", 29, { sentVia: "api" }),
      msg("incoming", "gracias! ¿sirve si tengo hipotiroidismo?", 5),
    ];
    expect(decide({ ...fresh, state: null, thread })).toStrictEqual({ action: "reply", start: true, origin: "contact" });
  });

  it("does not count old automation buttons (ManyChat templates) as typed by hand", () => {
    // The real thread that went unanswered: story replies, ManyChat button cards
    // (outgoing, no text, sentVia empty), OpenReply campaigns, then a question.
    const template = { attachmentTypes: ["template"], hasAttachments: true };
    const thread = [
      msg("incoming", "", 40_000, { storyReply: true }),
      msg("outgoing", "", 39_999, template),
      msg("incoming", "", 20_000, { attachmentTypes: ["video"], hasAttachments: true }),
      msg("outgoing", "¡Hola! Aquí tienes el protocolo", 10_000, { sentVia: "api" }),
      msg("incoming", "😍", 5_000, { storyReply: true }),
      msg("incoming", "Hola Nahum llevo días sintiéndome hinchado y con reflujo", 5),
    ];
    expect(decide({ ...fresh, state: null, thread })).toStrictEqual({ action: "reply", start: true, origin: "contact" });
    // A photo or a voice note sent by hand from the account still counts.
    for (const types of [["image"], ["audio"], ["template", "image"]]) {
      const handSent = [msg("outgoing", "", 600, { attachmentTypes: types, hasAttachments: true }), msg("incoming", "¿cómo funciona tu programa?", 5)];
      expect(decide({ ...fresh, state: null, thread: handSent })).toEqual({ action: "ignore", reason: "owner_typed_before" });
    }
    // A template that carries text is not this case either.
    const withText = [msg("outgoing", "hola guapa", 600, { attachmentTypes: ["template"], hasAttachments: true }), msg("incoming", "info", 5)];
    expect(decide({ ...fresh, state: null, thread: withText })).toEqual({ action: "ignore", reason: "owner_typed_before" });
  });

  it("hands a voice note to the owner, also when a stranger starts with one", () => {
    const audio = { attachmentTypes: ["audio"], hasAttachments: true };
    expect(decide({ ...fresh, state: null, thread: [msg("incoming", "", 5, audio)] })).toEqual({ action: "handoff", reason: "audio" });
    // With words typed beside it, the setter answers what she wrote.
    const withText = [msg("incoming", "", 6, audio), msg("incoming", "hola, te cuento por audio lo que me pasa con la tripa", 5)];
    expect(decide({ ...fresh, state: null, thread: withText })).toMatchObject({ action: "reply" });
    // A stranger's photo alone is still left as it is.
    const photo = [msg("incoming", "", 5, { attachmentTypes: ["image"], hasAttachments: true })];
    expect(decide({ ...fresh, state: null, thread: photo })).toEqual({ action: "ignore", reason: "no_text" });
  });

  it("lets the campaign answer first: its guide is the newest message", () => {
    const thread = [msg("incoming", "PROTOCOLO", 3), msg("outgoing", "¡Aquí tienes la guía!", 2, { sentVia: "api" })];
    expect(decide({ ...fresh, state: null, thread })).toEqual({ action: "ignore", reason: "already_answered" });
  });

  it("ignores emoji-only or media-only messages instead of handing them to a human", () => {
    for (const texts of [["🔥🔥"], ["❤️", "!!"], ["1️⃣"], [" 🙏🏻 "]]) {
      const thread = texts.map((t, i) => msg("incoming", t, 5 - i * 0.1));
      expect(decide({ ...fresh, state: null, thread })).toEqual({ action: "ignore", reason: "no_text" });
    }
    const media = [msg("incoming", "", 5, { hasAttachments: true })];
    expect(decide({ ...fresh, state: null, thread: media })).toEqual({ action: "ignore", reason: "no_text" });
    // Only what she wrote since the account's last message counts.
    const afterGuide = [msg("incoming", "PROTOCOLO", 30), msg("outgoing", "la guía", 29, { sentVia: "api" }), msg("incoming", "🙏", 5)];
    expect(decide({ ...fresh, state: null, thread: afterGuide })).toEqual({ action: "ignore", reason: "no_text" });
  });

  it("takes words that come with a photo or an emoji", () => {
    const thread = [msg("incoming", "", 6, { hasAttachments: true }), msg("incoming", "esto es lo que como 😅", 5)];
    expect(decide({ ...fresh, state: null, thread }).action).toBe("reply");
  });

  it("still waits for more bubbles", () => {
    const thread = [msg("incoming", "hola", 0.5), msg("incoming", "quería info", 0.2)];
    expect(decide({ ...fresh, state: null, thread })).toEqual({ action: "wait", reason: "debounce" });
  });

  it("keeps the template path exactly as before, with or without the mode", () => {
    const thread = [msg("outgoing", TEMPLATE, 120), msg("incoming", "me pasa lo de nunca es suficiente", 5)];
    expect(decide({ ...base, takeNewConversations: true, state: null, thread })).toStrictEqual({ action: "reply", start: true });
    expect(decide({ ...base, state: null, thread })).toStrictEqual({ action: "reply", start: true });
    // A hand-typed message that is not the template: not the template path, and not a new conversation either.
    const typed = [msg("outgoing", "hola! gracias por tu mensaje", 120), msg("incoming", "cambio", 5)];
    expect(decide({ ...base, takeNewConversations: true, state: null, thread: typed })).toEqual({ action: "ignore", reason: "owner_typed_before" });
  });

  it("changes nothing once the setter has the conversation", () => {
    const own = msg("outgoing", "cuéntame más", 20, { sentVia: "api" });
    const state = active({ sentTexts: ["cuéntame más"] });
    expect(decide({ ...fresh, state, thread: [msg("incoming", "hola", 40), own, msg("incoming", "", 5, { hasAttachments: true })] })).toEqual({ action: "handoff", reason: "attachment_only" });
    expect(decide({ ...fresh, state, thread: [msg("incoming", "hola", 40), own, msg("incoming", "👍", 5)] })).toEqual({ action: "reply", start: false });
    expect(decide({ ...fresh, state, thread: [msg("incoming", "hola", 40), msg("outgoing", "te escribo yo", 20), msg("incoming", "vale", 5)] })).toEqual({ action: "takeover", reason: "owner_typed" });
  });
});

describe("real text", () => {
  it("needs a letter or a digit beyond emojis, punctuation and spaces", () => {
    expect(hasRealText("ok")).toBe(true);
    expect(hasRealText("¿10?")).toBe(true);
    expect(hasRealText("ñ")).toBe(true);
    expect(hasRealText("😍 me encanta")).toBe(true);
    for (const text of ["", "  ", "👍", "❤️‍🔥", "🇪🇸", "!!!", "¿?", "1️⃣2️⃣", "👋🏽"]) expect(hasRealText(text)).toBe(false);
  });
});

describe("transcript of a conversation the person started", () => {
  const config = { prompt: "prompt", promptPath: "", knowledge: "", knowledgePath: "", ownerName: "Nahum", contactLabel: "Persona", links: [] } as unknown as SetterConfig;

  it("tells the model she started it and marks only the campaign's automated messages", () => {
    const thread = [
      msg("incoming", "PROTOCOLO", 60),
      msg("outgoing", "¡Aquí tienes la guía!", 59, { sentVia: "api" }),
      msg("incoming", "gracias! una duda", 30),
      msg("outgoing", "claro, dime", 29, { sentVia: "api" }),
      msg("outgoing", "un borrador anterior", 28, { sentVia: "draft" }),
      msg("incoming", "¿sirve con hipotiroidismo?", 5),
    ];
    const handover = { keywords: [], state: { sentMessageIds: [], sentTexts: ["claro, dime"] }, source: "contact" as const };
    const text = renderTranscript({ thread, now, ownerName: "Nahum", contactLabel: "Persona", handover });
    expect(text.match(/Nahum \(automático\)/g)).toHaveLength(1);
    expect(text).toContain("Nahum (automático) (hace 59 min): ¡Aquí tienes la guía!");
    expect(text).toContain("Nahum (hace 29 min): claro, dime");
    expect(text).toContain("Nahum (hace 28 min): un borrador anterior");
    expect(text).not.toContain("(a mano)");

    const technical = systemBlocks(config, handover).map((b) => b.text).join("\n");
    expect(technical).toContain("La empezó la persona por su cuenta");
    expect(technical).toContain("respondiendo a una historia");
    expect(technical).not.toContain("Empezó con una campaña");
  });

  it("leaves the template and campaign wording as it was", () => {
    const template = systemBlocks(config).map((b) => b.text).join("\n");
    expect(template).toContain("el primero se escribió a mano");
    expect(template).not.toContain("La empezó la persona");
    const campaign = systemBlocks(config, { keywords: ["PALABRA"], state: { sentMessageIds: [], sentTexts: [] } }).map((b) => b.text).join("\n");
    expect(campaign).toContain("Empezó con una campaña automática: la persona escribió «PALABRA»");
    const thread = [msg("outgoing", "aquí tienes la guía", 20, { sentVia: "api" }), msg("incoming", "gracias", 5)];
    expect(renderTranscript({ thread, now, ownerName: "Nahum", contactLabel: "Persona", handover: { keywords: ["PALABRA"], state: { sentMessageIds: [], sentTexts: [] } } })).not.toContain("(automático)");
  });
});
