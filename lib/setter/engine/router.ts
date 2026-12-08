/**
 * Setter v2 engine — which engine answers a conversation.
 *
 * Pure decision, no I/O. The caller loads the account settings and the pin
 * (see `pinnedEngineFromState`) and passes them in.
 *
 * Rules, in order:
 *  1. Global flag off (SETTER_V2_ENABLED) or no settings row: LEGACY (kill switch).
 *  2. A conversation already pinned to an engine keeps it.
 *  3. Canary: with `canaryNewConversations` and engine V2, only conversations that
 *     start now go to V2; the ones already open stay LEGACY.
 *  4. Otherwise the engine of the settings row.
 */

import type { EngineKind } from "../core/types";
import type { AccountSettingsRow } from "../ports/store";

export interface RouterInput {
  settings: AccountSettingsRow | null;
  /** Engine the conversation is pinned to (see pinnedEngineFromState), or null. */
  conversationPinned: EngineKind | null;
  isNewConversation: boolean;
  globalV2Enabled: boolean;
}

export function engineFor(input: RouterInput): EngineKind {
  const { settings, conversationPinned, isNewConversation, globalV2Enabled } = input;
  if (!globalV2Enabled || !settings) return "LEGACY";
  if (conversationPinned) return conversationPinned;
  if (settings.engine === "V2" && settings.canaryNewConversations && !isNewConversation) return "LEGACY";
  return settings.engine;
}

/**
 * The pin a stored v2 state implies. Only V2 pins: a SHADOW state is bookkeeping of a
 * side run and must not stop the account from moving to V2 later.
 */
export function pinnedEngineFromState(state: { engine: EngineKind } | null): EngineKind | null {
  return state?.engine === "V2" ? "V2" : null;
}

/** The global kill switch: `SETTER_V2_ENABLED=true`. */
export function setterV2Enabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.SETTER_V2_ENABLED === "true";
}
