/**
 * Setter v2 harness — resolver.
 *
 * `resolveHarness({client})` merges global → packs (named by `client.packs`) →
 * client, checking at every step that the layer does not break a lock, validates
 * the result with `EffectiveHarnessSchema` plus a few cross-field invariants,
 * and stamps it with `hash` (sha256 of the canonical JSON without `hash` and
 * `sources`) and the list of sources. Any problem throws `HarnessResolveError`
 * with every issue listed.
 */

import { PHASE_IDS } from "../core/types";
import { canonicalJson, sha256Hex } from "./hash";
import { loadGlobalLayer, loadPack } from "./load-global";
import { checkLocks } from "./locks";
import { mergeLayers } from "./merge";
import {
  EffectiveHarnessSchema,
  HarnessLayerSchema,
  type EffectiveHarness,
  type HarnessLayer,
  type HarnessSource,
} from "./schema";

export interface ClientSource {
  name: string;
  version: number | null;
  hash: string;
}

export interface ResolveInput {
  client: HarnessLayer;
  clientSource?: ClientSource;
}

export class HarnessResolveError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`No se pudo resolver el arnés:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "HarnessResolveError";
    this.problems = problems;
  }
}

function layerHash(layer: HarnessLayer): string {
  return sha256Hex(canonicalJson(layer));
}

function invariantProblems(h: EffectiveHarness): string[] {
  const problems: string[] = [];
  const phaseIds = h.phases.map((p) => p.id);
  for (const id of PHASE_IDS) if (!phaseIds.includes(id)) problems.push(`phases: falta la fase ${id}`);
  if (new Set(phaseIds).size !== phaseIds.length) problems.push("phases: hay ids de fase repetidos");
  const criteria = h.scoring.criteria.map((c) => c.id);
  if (new Set(criteria).size !== criteria.length) problems.push("scoring.criteria: hay ids repetidos");
  if (h.scoring.criteria.some((c) => c.weight < 0)) problems.push("scoring.criteria: un peso es negativo");
  if (h.scoring.criteria.length === 0 || h.scoring.criteria.every((c) => c.weight === 0)) {
    problems.push("scoring.criteria: la suma de pesos debe ser mayor que 0");
  }
  if (h.scoring.bookingThreshold < 0 || h.scoring.bookingThreshold > 10) problems.push("scoring.bookingThreshold debe estar entre 0 y 10");
  if (!Number.isInteger(h.scoring.minLeadRepliesBeforeBooking) || h.scoring.minLeadRepliesBeforeBooking < 0) {
    problems.push("scoring.minLeadRepliesBeforeBooking debe ser un número entero mayor o igual que 0");
  }
  const offerIds = h.offers.map((o) => o.id);
  if (new Set(offerIds).size !== offerIds.length) problems.push("offers: hay ids repetidos");
  for (const pattern of h.writer.bannedPatterns) {
    try {
      new RegExp(pattern, "iu");
    } catch {
      problems.push(`writer.bannedPatterns: expresión regular no válida: ${pattern}`);
    }
  }
  if (h.crm.enabled) {
    if (h.crm.provider === "airtable") {
      if (!h.crm.airtable || !h.crm.secretEnv) problems.push("crm: con provider=airtable y enabled=true hacen falta airtable y secretEnv");
    } else if (!h.crm.url || !h.crm.secretEnv) {
      problems.push("crm: con enabled=true hacen falta url y secretEnv");
    }
  }
  if (h.crm.airtable) {
    const known = new Set(Object.keys(h.crm.fieldPolicy.categories));
    for (const key of Object.keys(h.crm.airtable.categoryFields)) {
      if (!known.has(key)) problems.push(`crm.airtable.categoryFields: «${key}» no está en crm.fieldPolicy.categories`);
    }
    for (const key of Object.keys(h.crm.categoryHints)) {
      if (!known.has(key)) problems.push(`crm.categoryHints: «${key}» no está en crm.fieldPolicy.categories`);
    }
  }
  return problems;
}

function applyLayer(acc: HarnessLayer, layer: HarnessLayer, label: string): HarnessLayer {
  const violated = checkLocks(acc, layer, acc.locks ?? []);
  if (violated.length > 0) {
    throw new HarnessResolveError([`La capa "${label}" rompe candados: ${violated.join(", ")}`]);
  }
  return mergeLayers(acc, layer);
}

export function resolveHarness(input: ResolveInput): EffectiveHarness {
  const parsedClient = HarnessLayerSchema.safeParse(input.client);
  if (!parsedClient.success) {
    throw new HarnessResolveError(parsedClient.error.issues.map((i) => `capa del cliente, ${i.path.map(String).join(".") || "(raíz)"}: ${i.message}`));
  }
  const client = parsedClient.data;

  const global = loadGlobalLayer();
  const packNames = client.packs ?? [];
  const packs = packNames.map((name) => ({ name, layer: loadPack(name) }));

  let acc: HarnessLayer = mergeLayers(global);
  for (const pack of packs) acc = applyLayer(acc, pack.layer, `pack ${pack.name}`);
  acc = applyLayer(acc, client, `cliente ${client.client?.key ?? "?"}`);

  const { extends: _extends, ...rest } = acc;
  void _extends;
  const candidate = {
    ...rest,
    schemaVersion: 1 as const,
    packs: packNames,
    texts: {
      orchestrator: "",
      writer: "",
      safety: "",
      playbook: "",
      voice: "",
      knowledge: "",
      examples: [] as string[],
      ...(acc.texts ?? {}),
    },
    locks: acc.locks ?? [],
    hash: "",
    sources: [] as HarnessSource[],
  };

  const parsed = EffectiveHarnessSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new HarnessResolveError(parsed.error.issues.map((i) => `${i.path.map(String).join(".") || "(raíz)"}: ${i.message}`));
  }
  const effective = parsed.data;
  const problems = invariantProblems(effective);
  if (problems.length > 0) throw new HarnessResolveError(problems);

  const { hash: _hash, sources: _sources, ...hashable } = effective;
  void _hash;
  void _sources;
  const sources: HarnessSource[] = [
    { layer: "global", name: "global", version: null, hash: layerHash(global) },
    ...packs.map((p): HarnessSource => ({ layer: "pack", name: p.name, version: null, hash: layerHash(p.layer) })),
    {
      layer: "client",
      name: input.clientSource?.name ?? client.client?.key ?? "client",
      version: input.clientSource?.version ?? null,
      hash: input.clientSource?.hash || layerHash(client),
    },
  ];
  return { ...effective, hash: sha256Hex(canonicalJson(hashable)), sources };
}
