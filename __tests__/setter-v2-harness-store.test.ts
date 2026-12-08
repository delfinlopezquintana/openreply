import { describe, expect, it, vi } from "vitest";
import { createHarnessProvider, HARNESS_CACHE_TTL_MS } from "@/lib/setter/harness/store";
import type { HarnessLayer } from "@/lib/setter/harness/schema";
import type { AccountSettingsRow, HarnessVersionRow, StorePort } from "@/lib/setter/ports/store";

function layer(ownerName: string, extra: Partial<HarnessLayer> = {}): HarnessLayer {
  return {
    schemaVersion: 1,
    meta: { name: "c", description: "c", updatedAt: "2026-12-08" },
    client: { key: "yeimy", accounts: ["yeimy.ig"], ownerName },
    ...extra,
  };
}

function row(version: number, content: unknown, active = true): HarnessVersionRow {
  return { clientKey: "yeimy", version, hash: `hash-${version}`, content, active, createdAt: new Date("2026-12-01") };
}

function fakeStore(opts: { active?: HarnessVersionRow | null; versions?: HarnessVersionRow[]; settings?: AccountSettingsRow | null }) {
  const loadActiveHarnessVersion = vi.fn(async () => opts.active ?? null);
  const loadHarnessVersion = vi.fn(async (_key: string, version: number) => (opts.versions ?? []).find((v) => v.version === version) ?? null);
  const loadAccountSettings = vi.fn(async () => opts.settings ?? null);
  const store = { loadActiveHarnessVersion, loadHarnessVersion, loadAccountSettings } as unknown as StorePort;
  return { store, loadActiveHarnessVersion, loadHarnessVersion, loadAccountSettings };
}

const settings = (pinned: number | null): AccountSettingsRow => ({
  instagramAccountId: "acc1",
  clientKey: "yeimy",
  engine: "V2",
  pinnedHarnessVersion: pinned,
  crmEnabled: false,
  canaryNewConversations: false,
});

describe("createHarnessProvider", () => {
  it("resolves the active version and records its source", async () => {
    const { store } = fakeStore({ active: row(3, layer("Yeimy")) });
    const provider = createHarnessProvider({ store, envFallback: () => null });
    const h = await provider.get("yeimy");
    expect(h.client.ownerName).toBe("Yeimy");
    expect(h.sources.at(-1)).toEqual({ layer: "client", name: "yeimy", version: 3, hash: "hash-3" });
  });

  it("caches for 60 seconds per client and then reloads", async () => {
    let t = 1_000;
    const { store, loadActiveHarnessVersion } = fakeStore({ active: row(1, layer("Yeimy")) });
    const provider = createHarnessProvider({ store, envFallback: () => null, now: () => t });
    await provider.get("yeimy");
    t += HARNESS_CACHE_TTL_MS - 1;
    await provider.get("yeimy");
    expect(loadActiveHarnessVersion).toHaveBeenCalledTimes(1);
    t += 2;
    await provider.get("yeimy");
    expect(loadActiveHarnessVersion).toHaveBeenCalledTimes(2);
  });

  it("uses the version pinned in the account settings", async () => {
    const { store, loadHarnessVersion, loadActiveHarnessVersion } = fakeStore({
      active: row(5, layer("Nueva")),
      versions: [row(2, layer("Vieja"), false)],
      settings: settings(2),
    });
    const h = await createHarnessProvider({ store, envFallback: () => null }).get("yeimy", undefined, "acc1");
    expect(h.client.ownerName).toBe("Vieja");
    expect(h.sources.at(-1)?.version).toBe(2);
    expect(loadHarnessVersion).toHaveBeenCalledWith("yeimy", 2);
    expect(loadActiveHarnessVersion).not.toHaveBeenCalled();
  });

  it("without a pin it takes the active one even with an account id", async () => {
    const { store } = fakeStore({ active: row(5, layer("Nueva")), settings: settings(null) });
    expect((await createHarnessProvider({ store, envFallback: () => null }).get("yeimy", undefined, "acc1")).client.ownerName).toBe("Nueva");
  });

  it("fails clearly when the pinned version does not exist", async () => {
    const { store } = fakeStore({ active: row(5, layer("Nueva")), settings: settings(9) });
    await expect(createHarnessProvider({ store, envFallback: () => null }).get("yeimy", undefined, "acc1")).rejects.toThrow(/versión 9/);
  });

  it("falls back to the env layer when nothing is published", async () => {
    const { store } = fakeStore({});
    const envFallback = vi.fn((username: string) => layer(`Env ${username}`, { client: { key: "x", accounts: ["x"], ownerName: `Env ${username}` } }));
    const h = await createHarnessProvider({ store, envFallback }).get("yeimy", "yeimy.ig");
    expect(envFallback).toHaveBeenCalledWith("yeimy.ig");
    expect(h.client.ownerName).toBe("Env yeimy.ig");
    expect(h.sources.at(-1)).toMatchObject({ layer: "client", name: "env:yeimy.ig", version: null });
    expect(h.sources.at(-1)?.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("fills client.key from the requested key when the env layer lacks it", async () => {
    const { store } = fakeStore({});
    const envFallback = () => ({ schemaVersion: 1 as const, client: { accounts: ["a"], ownerName: "Ana" } });
    expect((await createHarnessProvider({ store, envFallback }).get("miclave", "a")).client.key).toBe("miclave");
  });

  it("throws a clear error with nothing to load, and does not cache failures", async () => {
    const { store, loadActiveHarnessVersion } = fakeStore({});
    const provider = createHarnessProvider({ store, envFallback: () => null });
    await expect(provider.get("yeimy", "yeimy.ig")).rejects.toThrow(/No hay arnés para "yeimy"/);
    await expect(provider.get("yeimy", "yeimy.ig")).rejects.toThrow();
    expect(loadActiveHarnessVersion).toHaveBeenCalledTimes(2);
  });

  it("bubbles resolve errors (lock violations, invalid stored content)", async () => {
    const locked = fakeStore({ active: row(1, layer("Yeimy", { writer: { maxQuestions: 4 } })) });
    await expect(createHarnessProvider({ store: locked.store, envFallback: () => null }).get("yeimy")).rejects.toThrow(/candados/);
    const broken = fakeStore({ active: row(1, { schemaVersion: 1, nope: true }) });
    await expect(createHarnessProvider({ store: broken.store, envFallback: () => null }).get("yeimy")).rejects.toThrow(/no es válida/);
  });
});
