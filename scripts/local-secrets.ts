/**
 * Local scripts only: load KEY=value lines into process.env without
 * overriding what is already set. Values are never printed.
 */
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function loadEnvFile(file: string) {
  if (!existsSync(file)) return false;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || process.env[match[1]]) continue;
    process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
  }
  return true;
}

/** ~/.secrets/<name>.env, where the local keys live. */
export function loadLocalSecrets(...names: string[]) {
  for (const name of names) loadEnvFile(path.join(os.homedir(), ".secrets", `${name}.env`));
}
