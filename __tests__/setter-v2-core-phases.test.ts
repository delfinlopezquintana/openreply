import { describe, expect, it } from "vitest";
import { canTransition, clampTransition, legalTargets, MAIN_LINE, PHASE_ORDER } from "@/lib/setter/core/phases";
import { PHASE_IDS, type PhaseId } from "@/lib/setter/core/types";
import { makeTestHarness } from "./fixtures/setter-v2-harness";

const H = makeTestHarness();

function disabling(...ids: PhaseId[]) {
  return makeTestHarness({ phases: H.phases.map((p) => (ids.includes(p.id) ? { ...p, enabled: false } : p)) });
}

describe("PHASE_ORDER", () => {
  it("lists every phase once", () => {
    expect([...PHASE_ORDER].sort()).toEqual([...PHASE_IDS].sort());
  });
});

describe("canTransition: main line", () => {
  it.each([
    ["CONEXION_INICIAL", "DESCUBRIMIENTO"],
    ["DESCUBRIMIENTO", "CUALIFICACION"],
    ["CUALIFICACION", "COMPROMISO"],
    ["COMPROMISO", "AGENDAR"],
  ] as const)("allows one step forward %s → %s", (from, to) => {
    expect(canTransition(from, to, H)).toBe(true);
  });

  it.each([
    ["CONEXION_INICIAL", "CUALIFICACION"],
    ["CONEXION_INICIAL", "AGENDAR"],
    ["DESCUBRIMIENTO", "COMPROMISO"],
    ["DESCUBRIMIENTO", "AGENDAR"],
    ["CUALIFICACION", "AGENDAR"],
  ] as const)("forbids skipping forward %s → %s", (from, to) => {
    expect(canTransition(from, to, H)).toBe(false);
  });

  it.each(MAIN_LINE)("allows staying in %s", (p) => {
    expect(canTransition(p, p, H)).toBe(true);
  });

  it.each([
    ["DESCUBRIMIENTO", "CONEXION_INICIAL"],
    ["AGENDAR", "COMPROMISO"],
  ] as const)("allows one step back %s → %s", (from, to) => {
    expect(canTransition(from, to, H)).toBe(true);
  });

  it.each([
    ["CUALIFICACION", "CONEXION_INICIAL"],
    ["COMPROMISO", "DESCUBRIMIENTO"],
    ["AGENDAR", "CUALIFICACION"],
  ] as const)("forbids two steps back %s → %s", (from, to) => {
    expect(canTransition(from, to, H)).toBe(false);
  });
});

describe("canTransition: side phases", () => {
  const FREE = ["OBJECIONES", "SEGUIMIENTO", "NURTURE", "DESCALIFICADO", "CERRADO"] as const;

  it.each(PHASE_IDS.flatMap((from) => FREE.map((to) => [from, to] as const)))("%s → %s is always legal", (from, to) => {
    expect(canTransition(from, to, H)).toBe(true);
  });

  it("OBJECIONES goes back to COMPROMISO or AGENDAR only", () => {
    expect(canTransition("OBJECIONES", "COMPROMISO", H)).toBe(true);
    expect(canTransition("OBJECIONES", "AGENDAR", H)).toBe(true);
    expect(canTransition("OBJECIONES", "DESCUBRIMIENTO", H)).toBe(false);
    expect(canTransition("OBJECIONES", "CUALIFICACION", H)).toBe(false);
  });

  it("SEGUIMIENTO and NURTURE can re-enter the main line", () => {
    expect(canTransition("SEGUIMIENTO", "DESCUBRIMIENTO", H)).toBe(true);
    expect(canTransition("NURTURE", "CUALIFICACION", H)).toBe(true);
  });

  it("DESCALIFICADO and CERRADO are terminal for the main line", () => {
    expect(canTransition("DESCALIFICADO", "DESCUBRIMIENTO", H)).toBe(false);
    expect(canTransition("CERRADO", "CONEXION_INICIAL", H)).toBe(false);
    expect(canTransition("CERRADO", "CERRADO", H)).toBe(true);
  });

  it("AGENDAR can only stay, step back or leave to a side phase", () => {
    expect(legalTargets("AGENDAR", H).sort()).toEqual(
      ["AGENDAR", "COMPROMISO", "OBJECIONES", "SEGUIMIENTO", "NURTURE", "DESCALIFICADO", "CERRADO"].sort()
    );
  });
});

describe("disabled phases", () => {
  it("skips a disabled main-line phase when moving forward", () => {
    const h = disabling("CUALIFICACION");
    expect(canTransition("DESCUBRIMIENTO", "COMPROMISO", h)).toBe(true);
    expect(canTransition("DESCUBRIMIENTO", "CUALIFICACION", h)).toBe(false);
  });

  it("skips a disabled phase when moving one step back", () => {
    const h = disabling("CUALIFICACION");
    expect(canTransition("COMPROMISO", "DESCUBRIMIENTO", h)).toBe(true);
  });

  it("a locked phase is never skipped even if the harness says disabled", () => {
    const h = disabling("DESCUBRIMIENTO"); // locked in the fixture: phases[DESCUBRIMIENTO].enabled
    expect(canTransition("CONEXION_INICIAL", "DESCUBRIMIENTO", h)).toBe(true);
    expect(canTransition("CONEXION_INICIAL", "CUALIFICACION", h)).toBe(false);
  });

  it("a disabled side phase is not a legal target", () => {
    const h = disabling("NURTURE");
    expect(canTransition("COMPROMISO", "NURTURE", h)).toBe(false);
    expect(clampTransition("COMPROMISO", "NURTURE", h)).toBe("COMPROMISO");
  });

  it("clamp aims a disabled target at the next active phase", () => {
    const h = disabling("CUALIFICACION");
    expect(clampTransition("DESCUBRIMIENTO", "CUALIFICACION", h)).toBe("COMPROMISO");
  });

  it("OBJECIONES → disabled COMPROMISO still reaches AGENDAR", () => {
    const h = disabling("COMPROMISO");
    expect(canTransition("OBJECIONES", "COMPROMISO", h)).toBe(false);
    expect(canTransition("OBJECIONES", "AGENDAR", h)).toBe(true);
    expect(clampTransition("OBJECIONES", "COMPROMISO", h)).toBe("AGENDAR");
  });
});

describe("clampTransition", () => {
  it("returns the target when legal", () => {
    expect(clampTransition("DESCUBRIMIENTO", "CUALIFICACION", H)).toBe("CUALIFICACION");
    expect(clampTransition("COMPROMISO", "OBJECIONES", H)).toBe("OBJECIONES");
  });

  it("limits a forward jump to one step", () => {
    expect(clampTransition("CONEXION_INICIAL", "AGENDAR", H)).toBe("DESCUBRIMIENTO");
    expect(clampTransition("DESCUBRIMIENTO", "AGENDAR", H)).toBe("CUALIFICACION");
    expect(clampTransition("CUALIFICACION", "AGENDAR", H)).toBe("COMPROMISO");
  });

  it("limits a backward jump to one step", () => {
    expect(clampTransition("AGENDAR", "CONEXION_INICIAL", H)).toBe("COMPROMISO");
    expect(clampTransition("COMPROMISO", "CONEXION_INICIAL", H)).toBe("CUALIFICACION");
  });

  it("from OBJECIONES, a target behind COMPROMISO lands on COMPROMISO", () => {
    expect(clampTransition("OBJECIONES", "DESCUBRIMIENTO", H)).toBe("COMPROMISO");
  });

  it("stays put from a terminal phase asked to re-enter the line", () => {
    expect(clampTransition("DESCALIFICADO", "DESCUBRIMIENTO", H)).toBe("DESCALIFICADO");
    expect(clampTransition("CERRADO", "AGENDAR", H)).toBe("CERRADO");
  });
});
