/** Setter v2 — fake AlertsPort: records what would have been sent to the owner and the reviewer. */

import type { AlertMessage, AlertResult, AlertsPort } from "../../ports/alerts";

export interface FakeAlerts extends AlertsPort {
  owner: Array<{ accountId: string; message: AlertMessage }>;
  reviewer: Array<{ accountId: string; message: AlertMessage }>;
}

export function createFakeAlerts(result: AlertResult = "sent"): FakeAlerts {
  const owner: FakeAlerts["owner"] = [];
  const reviewer: FakeAlerts["reviewer"] = [];
  return {
    owner,
    reviewer,
    async notifyOwner(accountId, message) {
      owner.push({ accountId, message });
      return result;
    },
    async notifyReviewer(accountId, message) {
      reviewer.push({ accountId, message });
      return result;
    },
  };
}
