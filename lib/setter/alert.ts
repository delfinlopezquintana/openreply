import { prisma } from "@/lib/db/client";
import type { SetterConfig } from "./config";
import { sendTelegram } from "./telegram";

export type AlertTarget = "owner" | "reviewer";

/** ig.me link that opens the DM with this person in the Instagram app. */
export function dmLink(username?: string | null): string {
  return username ? `https://ig.me/m/${encodeURIComponent(username)}` : "https://www.instagram.com/direct/inbox/";
}

async function sendCallmebot({ phone, key, text }: { phone: string; key: string; text: string }) {
  const url = new URL("https://api.callmebot.com/whatsapp.php");
  url.searchParams.set("phone", phone);
  url.searchParams.set("text", text);
  url.searchParams.set("apikey", key);
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`callmebot HTTP ${res.status}`);
}

/**
 * Alert the owner (or, in dry run, the reviewer). The text never carries what
 * the person wrote: only who, why and a link, so private messages do not
 * travel through the provider. Without a configured provider the alert is
 * only logged, so the setter keeps working.
 */
export async function sendAlert({
  config,
  target,
  text,
}: {
  config: SetterConfig;
  target: AlertTarget;
  text: string;
}): Promise<"sent" | "logged" | "failed"> {
  try {
    if (config.alertProvider === "telegram") {
      const chatId = target === "owner" ? config.alertTelegramChatId : config.dryRunTelegramChatId;
      if (config.telegramBotToken && chatId) {
        await sendTelegram({ token: config.telegramBotToken, chatId, text });
        return "sent";
      }
    } else if (config.alertProvider === "callmebot") {
      const phone = target === "owner" ? config.alertPhone : config.dryRunPhone;
      const key = target === "owner" ? config.alertCallmebotKey : config.dryRunCallmebotKey;
      if (phone && key) {
        await sendCallmebot({ phone, key, text });
        return "sent";
      }
    }
  } catch (error) {
    await logAlert(target, text, error instanceof Error ? error.message : "alert error");
    return "failed";
  }
  await logAlert(target, text);
  return "logged";
}

async function logAlert(target: AlertTarget, text: string, error?: string) {
  await prisma.operationalEvent
    .create({
      data: {
        source: "WORKER",
        level: error ? "ERROR" : "INFO",
        message: `[Setter] alert (${target})${error ? ` failed: ${error}` : ""}: ${text}`.slice(0, 1000),
      },
    })
    .catch(() => undefined);
}
