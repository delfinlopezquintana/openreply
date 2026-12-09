import { describe, expect, it } from "vitest";
import { handoffBubbles } from "@/lib/setter/handoff-silence";

describe("silent hand-offs", () => {
  it("drops every 'te escribo yo' style message", () => {
    expect(handoffBubbles(["Esto prefiero mirarlo con calma personalmente, te escribo en un rato."])).toEqual([]);
    expect(handoffBubbles(["Para contestar más rápido me ayudo de un asistente con IA, pero leo todas las conversaciones. Ahora te escribo yo personalmente en cuanto pueda."])).toEqual([]);
    expect(handoffBubbles(["Holaa! Jajaja ahora te escribo 🥰"])).toEqual([]);
  });
  it("keeps the crisis help lines, without the promise", () => {
    const out = handoffBubbles([
      "Siento mucho que te sientas así, y gracias por contármelo. Si estás en peligro ahora mismo, llama al 112 (o al número de emergencias de tu país). Y si necesitas hablar con alguien, en el 024 te atienden gratis y a cualquier hora. Te escribo yo personalmente en un rato.",
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("112");
    expect(out[0]).toContain("024");
    expect(out[0]).not.toMatch(/te escribo/i);
  });
});
