/**
 * Setter v2 — runtime environment.
 *
 * `readV2Env()` reads and validates the env vars the v2 engine needs and throws
 * one `V2EnvError` listing every problem. Secret VALUES stay in the returned
 * object only through the lookup helpers; `describeV2Env` gives a printable
 * summary without them.
 *
 *   SETTER_V2_ENABLED          master switch of the v2 engine (default off)
 *   REDIS_URL                  redis:// or rediss:// (required when enabled)
 *   ANTHROPIC_API_KEY          general key; ANTHROPIC_API_KEY__<ACCOUNT> per account
 *   OPENROUTER_API_KEY         optional: models whose id is not claude-* (DeepSeek…) go
 *                              to OpenRouter; without it they fall back to Claude
 *   SETTER_LLM_FALLBACK_MODEL  optional: one Claude model for every role when an
 *                              OpenRouter call fails (default: Opus for the
 *                              orchestrator, Sonnet for the writer and repair)
 *   SETTER_CRM_SECRET__<X>     HMAC secrets for CRM webhooks; the harness
 *                              names one in `crm.secretEnv`
 */

import { z } from "zod";
import { accountEnvSuffix } from "../config";

export class V2EnvError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Configuración de Setter v2 no válida:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "V2EnvError";
    this.problems = problems;
  }
}

const TRUE_VALUES = ["1", "true", "yes", "on", "si", "sí"];
const FALSE_VALUES = ["0", "false", "no", "off"];

const flag = z
  .string()
  .optional()
  .transform((value, ctx) => {
    const v = value?.trim().toLowerCase();
    if (!v) return false;
    if (TRUE_VALUES.includes(v)) return true;
    if (FALSE_VALUES.includes(v)) return false;
    ctx.addIssue({ code: "custom", message: `debe ser true o false (es "${value}")` });
    return z.NEVER;
  });

const redisUrl = z
  .string()
  .optional()
  .transform((v) => v?.trim() || null)
  .refine((v) => v === null || /^rediss?:\/\/\S+$/.test(v), "debe empezar por redis:// o rediss://");

const EnvSchema = z.object({
  SETTER_V2_ENABLED: flag,
  REDIS_URL: redisUrl,
  ANTHROPIC_API_KEY: z.string().optional(),
});

const MIN_SECRET_LENGTH = 16;
const KEY_PREFIX = "ANTHROPIC_API_KEY__";
const CRM_PREFIX = "SETTER_CRM_SECRET__";

export interface V2Env {
  enabled: boolean;
  redisUrl: string | null;
  /** General Anthropic key, if any. */
  anthropicApiKey: string | null;
  /** Account env suffix (e.g. "NAHUM_MELGAR") → that account's own key. */
  accountAnthropicKeys: Record<string, string>;
  /** Names (never values) of the SETTER_CRM_SECRET__* variables that are set. */
  crmSecretNames: string[];
  /** Value of a CRM secret by env-var name (the harness stores the name), or null. */
  crmSecret(name: string): string | null;
  /** The key for an Instagram username: its own, else the general one, else null. */
  anthropicKeyFor(username: string | null | undefined): string | null;
}

function clean(value: string | undefined): string | null {
  const v = value?.trim();
  return v ? v : null;
}

/** Any string map works as an env (the Next typings make NodeJS.ProcessEnv require NODE_ENV). */
export type EnvLike = Readonly<Record<string, string | undefined>>;

export function readV2Env(env: EnvLike = process.env): V2Env {
  const problems: string[] = [];
  const parsed = EnvSchema.safeParse({
    SETTER_V2_ENABLED: env.SETTER_V2_ENABLED,
    REDIS_URL: env.REDIS_URL,
    ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
  });
  if (!parsed.success) {
    for (const issue of parsed.error.issues) problems.push(`${issue.path.map(String).join(".")}: ${issue.message}`);
  }

  const accountAnthropicKeys: Record<string, string> = {};
  const crmSecrets: Record<string, string> = {};
  for (const name of Object.keys(env)) {
    const value = clean(env[name]);
    if (!value) continue;
    if (name.startsWith(KEY_PREFIX) && name.length > KEY_PREFIX.length) accountAnthropicKeys[name.slice(KEY_PREFIX.length)] = value;
    if (name.startsWith(CRM_PREFIX) && name.length > CRM_PREFIX.length) {
      if (value.length < MIN_SECRET_LENGTH) problems.push(`${name}: el secreto debe tener al menos ${MIN_SECRET_LENGTH} caracteres`);
      crmSecrets[name] = value;
    }
  }
  const general = clean(env.ANTHROPIC_API_KEY);

  const enabled = parsed.success ? parsed.data.SETTER_V2_ENABLED : false;
  const redis = parsed.success ? parsed.data.REDIS_URL : null;
  if (enabled) {
    if (!redis) problems.push("REDIS_URL: obligatoria con SETTER_V2_ENABLED=true");
    if (!general && Object.keys(accountAnthropicKeys).length === 0) {
      problems.push("ANTHROPIC_API_KEY (o ANTHROPIC_API_KEY__<CUENTA>): obligatoria con SETTER_V2_ENABLED=true");
    }
  }
  if (problems.length > 0) throw new V2EnvError(problems);

  return {
    enabled,
    redisUrl: redis,
    anthropicApiKey: general,
    accountAnthropicKeys,
    crmSecretNames: Object.keys(crmSecrets).sort(),
    crmSecret: (name) => crmSecrets[name] ?? null,
    anthropicKeyFor: (username) => {
      if (username) {
        const own = accountAnthropicKeys[accountEnvSuffix(username)];
        if (own) return own;
      }
      return general;
    },
  };
}

/** Printable summary: no secret values. */
export function describeV2Env(v: V2Env): Record<string, unknown> {
  return {
    enabled: v.enabled,
    redis: v.redisUrl ? "configurado" : "no",
    anthropicGeneralKey: v.anthropicApiKey ? "sí" : "no",
    anthropicAccountKeys: Object.keys(v.accountAnthropicKeys),
    crmSecretNames: v.crmSecretNames,
  };
}
