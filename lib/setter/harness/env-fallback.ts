/**
 * Setter v2 harness — legacy env-var fallback.
 *
 * Accounts that still configure the setter with SETTER_* variables (the legacy
 * engine) get a client layer built from them, so v2 can run on them without a
 * published harness. Everything is read through `getSetterConfig`, so the
 * prompt, knowledge and links are exactly what the legacy engine sees:
 * prompt → texts.playbook, knowledge → texts.knowledge, links → links.
 * Returns null when the account has no prompt configured.
 */

import { readFileSync } from "node:fs";
import { getSetterConfig, normalizeUsername, type SetterConfig } from "../config";
import type { HarnessLayer } from "./schema";

/** Any string map works as an env (the Next typings make NodeJS.ProcessEnv require NODE_ENV). */
export type EnvLike = Readonly<Record<string, string | undefined>>;

/** getSetterConfig only reads process.env, so a custom env is swapped in for that synchronous call. */
function configFor(username: string, env: EnvLike): SetterConfig {
  if (env === process.env) return getSetterConfig(username);
  const previous = process.env;
  process.env = env as NodeJS.ProcessEnv;
  try {
    return getSetterConfig(username);
  } finally {
    process.env = previous;
  }
}

function readIfPath(path: string): string {
  return path ? readFileSync(path, "utf8") : "";
}

function layerEffort(effort: SetterConfig["effort"]): "low" | "medium" | "high" {
  return effort === "low" || effort === "medium" ? effort : "high";
}

export function clientLayerFromEnv(username: string, env: EnvLike = process.env): HarnessLayer | null {
  const config = configFor(username, env);
  if (!config.prompt && !config.promptPath) return null;

  const key = normalizeUsername(username);
  const playbook = config.prompt || readIfPath(config.promptPath);
  const knowledge = config.knowledge || readIfPath(config.knowledgePath).trim();

  const links: Record<string, string> = {};
  for (const link of config.links) links[link.placeholder] = link.url;

  const layer: HarnessLayer = {
    schemaVersion: 1,
    meta: { name: `env:${key}`, description: "Arnés generado desde las variables de entorno SETTER_* (motor legacy)", updatedAt: "legacy-env" },
    client: { key, accounts: [key], ownerName: config.ownerName, contactLabel: config.contactLabel },
    runtime: {
      dryRun: config.dryRun,
      takeNewConversations: config.takeNewConversations,
      templatePhrase: config.templatePhrase || null,
      debounceMs: config.debounceMs,
      typing: { charsPerSecond: config.typingCharsPerSecond, minMs: config.bubbleDelayMs, maxMs: config.typingMaxMs },
      followUps: { minHours: config.reminderMinHours, maxHours: config.reminderMaxHours },
    },
    models: { writer: { model: config.model, effort: layerEffort(config.effort) } },
    links,
    resources: { ...config.resources },
    texts: { playbook, knowledge },
  };
  return layer;
}
