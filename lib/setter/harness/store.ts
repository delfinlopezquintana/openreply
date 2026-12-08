/**
 * Setter v2 harness — provider backed by the store.
 *
 * `createHarnessProvider(...).get(clientKey, username?, instagramAccountId?)`
 * returns the EffectiveHarness of a client:
 *  1. if an account id is given and its settings pin a version, that version;
 *  2. else the active published version of the client;
 *  3. else the legacy env-var fallback for the Instagram username;
 *  4. else an error.
 * Results are cached for 60 s per client (and per account when a pin may apply).
 * Failures are never cached and always bubble up with a clear message.
 */

import type { StorePort } from "../ports/store";
import type { EffectiveHarness, HarnessLayer } from "./schema";
import { HarnessLayerSchema } from "./schema";
import { HarnessResolveError, resolveHarness } from "./resolve";

export const HARNESS_CACHE_TTL_MS = 60_000;

export interface HarnessProviderDeps {
  store: StorePort;
  /** Builds a client layer from the legacy env vars of an Instagram username, or null. */
  envFallback: (username: string) => HarnessLayer | null;
  now?: () => number;
}

export interface HarnessProvider {
  get(clientKey: string, username?: string, instagramAccountId?: string): Promise<EffectiveHarness>;
}

interface CacheEntry {
  at: number;
  harness: EffectiveHarness;
}

function parseStoredLayer(content: unknown, clientKey: string, version: number): HarnessLayer {
  const parsed = HarnessLayerSchema.safeParse(content);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.map(String).join(".") || "(raíz)"}: ${i.message}`);
    throw new HarnessResolveError([`La versión ${version} del arnés de "${clientKey}" guardada en la base de datos no es válida`, ...issues]);
  }
  return parsed.data;
}

export function createHarnessProvider(deps: HarnessProviderDeps): HarnessProvider {
  const now = deps.now ?? (() => Date.now());
  const cache = new Map<string, CacheEntry>();

  async function load(clientKey: string, username: string | undefined, accountId: string | undefined): Promise<EffectiveHarness> {
    let row = null;
    if (accountId) {
      const settings = await deps.store.loadAccountSettings(accountId);
      if (settings?.pinnedHarnessVersion != null) {
        row = await deps.store.loadHarnessVersion(clientKey, settings.pinnedHarnessVersion);
        if (!row) {
          throw new Error(
            `La cuenta ${accountId} tiene fijada la versión ${settings.pinnedHarnessVersion} del arnés de "${clientKey}", pero no existe.`
          );
        }
      }
    }
    if (!row) row = await deps.store.loadActiveHarnessVersion(clientKey);

    if (row) {
      const layer = parseStoredLayer(row.content, clientKey, row.version);
      return resolveHarness({ client: layer, clientSource: { name: clientKey, version: row.version, hash: row.hash } });
    }

    const fallback = username ? deps.envFallback(username) : null;
    if (fallback) {
      const layer: HarnessLayer = { ...fallback, client: { ...fallback.client, key: fallback.client?.key ?? clientKey } };
      return resolveHarness({ client: layer, clientSource: { name: `env:${username}`, version: null, hash: "" } });
    }
    throw new Error(
      `No hay arnés para "${clientKey}": ni versión activa publicada ni variables de entorno SETTER_*${username ? ` de @${username}` : ""}. Publícalo con scripts/setter-harness.ts push.`
    );
  }

  return {
    async get(clientKey, username, instagramAccountId) {
      const cacheKey = instagramAccountId ? `${clientKey}#${instagramAccountId}` : clientKey;
      const hit = cache.get(cacheKey);
      if (hit && now() - hit.at < HARNESS_CACHE_TTL_MS) return hit.harness;
      const harness = await load(clientKey, username, instagramAccountId);
      cache.set(cacheKey, { at: now(), harness });
      return harness;
    },
  };
}
