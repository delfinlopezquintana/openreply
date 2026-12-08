/**
 * Setter v2 — specialist registry.
 *
 * The harness (or the orchestrator's `specialist` field) names a specialist by
 * id; the engine resolves it here. The default writer is registered under
 * "dm_writer" and, as an alias, "followup_writer": follow-ups are written by
 * the same writer with brief intent "follow_up".
 */

import type { Specialist } from "./types";
import { DM_WRITER_ID, dmWriterSpecialist } from "./writer/run";

export const DEFAULT_WRITER_ID = DM_WRITER_ID;
export const FOLLOWUP_WRITER_ID = "followup_writer";

/** Registry entries are stored without their input/output types; callers re-type them on lookup. */
type AnySpecialist = Specialist<never, unknown>;

const registry = new Map<string, AnySpecialist>();

/** Registers `s` under its own id and any extra aliases (an existing entry with the same id is replaced). */
export function registerSpecialist<I, O>(s: Specialist<I, O>, aliases: string[] = []): void {
  const entry = s as unknown as AnySpecialist;
  for (const id of [s.id, ...aliases]) registry.set(id, entry);
}

export function getSpecialist<I = unknown, O = unknown>(id: string): Specialist<I, O> {
  const found = registry.get(id);
  if (!found) throw new Error(`Especialista desconocido: «${id}». Registrados: ${[...registry.keys()].join(", ")}.`);
  return found as unknown as Specialist<I, O>;
}

export function hasSpecialist(id: string): boolean {
  return registry.has(id);
}

export function listSpecialistIds(): string[] {
  return [...registry.keys()];
}

registerSpecialist(dmWriterSpecialist, [FOLLOWUP_WRITER_ID]);
