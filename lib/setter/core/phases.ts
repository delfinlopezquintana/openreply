/**
 * Setter v2 — phase machine (pure).
 *
 * The orchestrator proposes the phase the conversation ends in; this module
 * decides which of those moves are legal and clamps the illegal ones.
 *
 * Main line: CONEXION_INICIAL → DESCUBRIMIENTO → CUALIFICACION → COMPROMISO → AGENDAR.
 *  - forward one step, stay, or back at most one step (in the main line);
 *  - from any phase to OBJECIONES, SEGUIMIENTO, NURTURE, DESCALIFICADO, CERRADO;
 *  - OBJECIONES goes back to COMPROMISO or AGENDAR;
 *  - SEGUIMIENTO and NURTURE (a lead that comes back) may re-enter any main-line phase;
 *  - DESCALIFICADO and CERRADO are terminal (only the "from any phase" targets).
 *
 * A main-line phase with `enabled: false` is skipped (treated as satisfied),
 * unless the harness locks it (`phases[ID].enabled` in `locks`), in which case
 * it can never be skipped.
 */

import { PHASE_IDS, type PhaseId } from "./types";
import type { EffectiveHarness } from "../harness/schema";

/** Every phase, in enum order (a stable ranking for display and storage). */
export const PHASE_ORDER: readonly PhaseId[] = PHASE_IDS;

/** The sales funnel proper; the other phases are side branches. */
export const MAIN_LINE: readonly PhaseId[] = ["CONEXION_INICIAL", "DESCUBRIMIENTO", "CUALIFICACION", "COMPROMISO", "AGENDAR"];

/** Reachable from any phase. */
const FREE_TARGETS: readonly PhaseId[] = ["OBJECIONES", "SEGUIMIENTO", "NURTURE", "DESCALIFICADO", "CERRADO"];

/** Side phases from which a lead that comes back may re-enter the main line. */
const REENTRY_PHASES: readonly PhaseId[] = ["SEGUIMIENTO", "NURTURE"];

export function isMainLine(phase: PhaseId): boolean {
  return MAIN_LINE.includes(phase);
}

/** Position in the main line, or -1 for a side phase. */
export function mainLineIndex(phase: PhaseId): number {
  return MAIN_LINE.indexOf(phase);
}

function isLocked(phase: PhaseId, h: EffectiveHarness): boolean {
  return h.locks.includes(`phases[${phase}].enabled`);
}

/** Whether the phase takes part: enabled in the harness, or locked (locked phases cannot be skipped). */
export function isPhaseActive(phase: PhaseId, h: EffectiveHarness): boolean {
  if (isLocked(phase, h)) return true;
  const def = h.phases.find((p) => p.id === phase);
  // A phase the harness does not define at all is treated as enabled: nothing says to skip it.
  return def ? def.enabled : true;
}

function activeMainLine(h: EffectiveHarness): PhaseId[] {
  return MAIN_LINE.filter((p) => isPhaseActive(p, h));
}

/** The first active main-line phase after `from`'s position, or null. */
function nextActive(from: PhaseId, h: EffectiveHarness): PhaseId | null {
  const idx = mainLineIndex(from);
  return activeMainLine(h).find((p) => mainLineIndex(p) > idx) ?? null;
}

/** The last active main-line phase before `from`'s position, or null. */
function previousActive(from: PhaseId, h: EffectiveHarness): PhaseId | null {
  const idx = mainLineIndex(from);
  const before = activeMainLine(h).filter((p) => mainLineIndex(p) < idx);
  return before.length ? before[before.length - 1] : null;
}

/** Every phase `from` may move to in one turn (including staying put). */
export function legalTargets(from: PhaseId, h: EffectiveHarness): PhaseId[] {
  const out = new Set<PhaseId>([from]);
  for (const p of FREE_TARGETS) if (isPhaseActive(p, h)) out.add(p);

  if (isMainLine(from)) {
    const next = nextActive(from, h);
    const prev = previousActive(from, h);
    if (next) out.add(next);
    if (prev) out.add(prev);
  } else if (from === "OBJECIONES") {
    for (const p of ["COMPROMISO", "AGENDAR"] as const) if (isPhaseActive(p, h)) out.add(p);
  } else if (REENTRY_PHASES.includes(from)) {
    for (const p of activeMainLine(h)) out.add(p);
  }
  return [...out];
}

export function canTransition(from: PhaseId, to: PhaseId, h: EffectiveHarness): boolean {
  return legalTargets(from, h).includes(to);
}

/**
 * A disabled main-line phase the orchestrator names is "already satisfied":
 * aim for the next active phase instead (or the previous one at the end of the line).
 */
function resolveTarget(to: PhaseId, h: EffectiveHarness): PhaseId {
  if (!isMainLine(to) || isPhaseActive(to, h)) return to;
  return nextActive(to, h) ?? previousActive(to, h) ?? to;
}

/**
 * The furthest legal phase towards `to`: `to` itself when the move is legal,
 * otherwise the legal main-line phase closest to it (the less advanced one on a
 * tie), or `from` when nothing gets closer (e.g. a target side phase that is
 * disabled, or any main-line target from a terminal phase).
 */
export function clampTransition(from: PhaseId, to: PhaseId, h: EffectiveHarness): PhaseId {
  const target = resolveTarget(to, h);
  const legal = legalTargets(from, h);
  if (legal.includes(target)) return target;

  const targetIdx = mainLineIndex(target);
  if (targetIdx < 0) return from;

  let best: PhaseId = from;
  let bestDistance = mainLineIndex(from) < 0 ? Number.POSITIVE_INFINITY : Math.abs(mainLineIndex(from) - targetIdx);
  for (const candidate of legal) {
    const idx = mainLineIndex(candidate);
    if (idx < 0) continue;
    const distance = Math.abs(idx - targetIdx);
    if (distance < bestDistance || (distance === bestDistance && idx < mainLineIndex(best))) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}
