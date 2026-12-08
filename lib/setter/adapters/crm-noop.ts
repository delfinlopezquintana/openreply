/**
 * Setter v2 — CRM adapter that sends nothing (CRM off, tests, shadow environments).
 */

import type { CrmPort } from "../ports/crm";

export function createCrmNoop(): CrmPort {
  return {
    async deliver() {
      return { ok: true };
    },
  };
}
