import { prisma } from "@/lib/db/client";
import type { SetterConfig } from "./config";
import { sendTelegram } from "./telegram";
import { escapeHtml, sendSetterMail } from "./mail";

export type AlertTarget = "owner" | "reviewer";

/** A button in the email; a plain line with the address elsewhere. */
export interface AlertLink {
  label: string;
  url: string;
}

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

function plainText(text: string, details: string[], links: AlertLink[]): string {
  return [text, ...(details.length ? ["", ...details] : []), ...(links.length ? ["", ...links.map((l) => `${l.label}: ${l.url}`)] : [])].join("\n");
}

function emailHtml(text: string, details: string[], links: AlertLink[]): string {
  const para = (line: string) => `<p style="margin:0 0 10px">${escapeHtml(line).replace(/\n/g, "<br>")}</p>`;
  const buttons = links
    .map(
      (l) =>
        `<a href="${escapeHtml(l.url)}" style="display:inline-block;margin:0 8px 8px 0;padding:10px 16px;background:#111827;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600">${escapeHtml(l.label)}</a>`
    )
    .join("");
  return `<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:15px;line-height:1.5;color:#111827;max-width:560px">${para(text)}${details.map(para).join("")}${buttons ? `<div style="margin-top:16px">${buttons}</div>` : ""}</div>`;
}

/**
 * Alert the owner (or, in dry run, the reviewer). By default the text never
 * carries what the person wrote: only who, why and a link, so private
 * messages do not travel through the provider. `details` adds lines the
 * caller chose to include (a requested call needs her availability and email).
 * Without a configured provider the alert is only logged, so the setter keeps
 * working.
 */
export async function sendAlert({
  config,
  target,
  text,
  subject,
  details = [],
  links = [],
}: {
  config: SetterConfig;
  target: AlertTarget;
  text: string;
  /** Email subject; defaults to the first 90 characters of the text. */
  subject?: string;
  details?: string[];
  links?: AlertLink[];
}): Promise<"sent" | "logged" | "failed"> {
  const full = plainText(text, details, links);
  try {
    if (config.alertProvider === "email") {
      const to = target === "owner" ? config.alertEmail : config.dryRunEmail;
      if (to) {
        await sendSetterMail({ to, subject: subject ?? text.slice(0, 90), text: full, html: emailHtml(text, details, links) });
        return "sent";
      }
    } else if (config.alertProvider === "telegram") {
      const chatId = target === "owner" ? config.alertTelegramChatId : config.dryRunTelegramChatId;
      if (config.telegramBotToken && chatId) {
        await sendTelegram({ token: config.telegramBotToken, chatId, text: full });
        return "sent";
      }
    } else if (config.alertProvider === "callmebot") {
      const phone = target === "owner" ? config.alertPhone : config.dryRunPhone;
      const key = target === "owner" ? config.alertCallmebotKey : config.dryRunCallmebotKey;
      if (phone && key) {
        await sendCallmebot({ phone, key, text: full });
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
