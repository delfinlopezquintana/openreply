/**
 * Telegram alerts for the setter, local helper.
 *
 *   npx tsx scripts/setter-telegram.ts chats             list chats that wrote to the bot
 *   npx tsx scripts/setter-telegram.ts save reviewer     save the latest private chat as the reviewer's
 *   npx tsx scripts/setter-telegram.ts save owner        same, for the account owner
 *   npx tsx scripts/setter-telegram.ts test [owner]      send a test alert (default: reviewer)
 *
 * Add --cuenta <usuario> to save or test one account's chats
 * (SETTER_ALERT_TELEGRAM_CHAT_ID__<USUARIO>, …), as the per-account setup uses.
 *
 * The bot token comes from ~/.secrets/telegram.env (SETTER_TELEGRAM_BOT_TOKEN=...).
 * Chat ids are saved in the same file. The token is never printed.
 */
import { appendFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadLocalSecrets } from "./local-secrets";
import { sendTelegram } from "@/lib/setter/telegram";
import { accountEnvSuffix } from "@/lib/setter/config";

const FILE = path.join(os.homedir(), ".secrets", "telegram.env");
loadLocalSecrets("telegram");
const token = process.env.SETTER_TELEGRAM_BOT_TOKEN;
const accountIndex = process.argv.indexOf("--cuenta");
const account = accountIndex > -1 ? process.argv[accountIndex + 1] : undefined;
const suffix = account ? `__${accountEnvSuffix(account)}` : "";
const VAR = { reviewer: `SETTER_DRYRUN_TELEGRAM_CHAT_ID${suffix}`, owner: `SETTER_ALERT_TELEGRAM_CHAT_ID${suffix}` } as const;

type Update = { message?: { date: number; chat: { id: number; type: string; first_name?: string; username?: string } } };

async function privateChats() {
  const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Telegram respondió HTTP ${res.status}: revisa el token.`);
  const body = (await res.json()) as { result: Update[] };
  const chats = new Map<number, { id: number; name: string; date: number }>();
  for (const u of body.result) {
    const c = u.message?.chat;
    if (!c || c.type !== "private") continue;
    chats.set(c.id, { id: c.id, name: [c.first_name, c.username && `@${c.username}`].filter(Boolean).join(" "), date: u.message!.date });
  }
  return [...chats.values()].sort((a, b) => b.date - a.date);
}

function saveVar(name: string, value: string) {
  const lines = existsSync(FILE) ? readFileSync(FILE, "utf8").split(/\r?\n/).filter((l) => l && !l.startsWith(`${name}=`)) : [];
  writeFileSync(FILE, `${lines.join("\n")}\n`);
  appendFileSync(FILE, `${name}=${value}\n`);
}

async function main() {
  if (!token) throw new Error(`Falta SETTER_TELEGRAM_BOT_TOKEN en ${FILE}.`);
  const [command, who] = process.argv.slice(2).filter((a, i, all) => a !== "--cuenta" && all[i - 1] !== "--cuenta");
  const target = who === "owner" ? "owner" : "reviewer";

  if (command === "chats" || command === "save") {
    const chats = await privateChats();
    if (!chats.length) {
      console.log("Nadie ha escrito todavía al bot. Ábrelo en Telegram, pulsa «Iniciar» y vuelve a probar.");
      return;
    }
    for (const c of chats) console.log(`- ${c.name || "(sin nombre)"}  ·  ${new Date(c.date * 1000).toLocaleString("es-ES")}`);
    if (command === "save") {
      saveVar(VAR[target], String(chats[0].id));
      console.log(`Guardado el chat de ${chats[0].name || "la última persona"} como ${target === "owner" ? "dueña de la cuenta" : "revisor"} (${VAR[target]}).`);
    }
    return;
  }

  if (command === "test") {
    const chatId = process.env[VAR[target]];
    if (!chatId) throw new Error(`Falta ${VAR[target]}: ejecuta antes «save ${target}».`);
    await sendTelegram({ token, chatId, text: "Prueba del setter: si lees esto, los avisos por Telegram funcionan." });
    console.log("Enviado.");
    return;
  }

  console.log("Uso: chats | save reviewer|owner | test [owner]  [--cuenta <usuario>]");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
