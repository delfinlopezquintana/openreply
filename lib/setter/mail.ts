import nodemailer from "nodemailer";

/**
 * Email for setter alerts, with the same settings as the app's login emails:
 * EMAIL_SERVER (SMTP URL) when set, otherwise Resend (RESEND_API_KEY), from
 * EMAIL_FROM. Throws when the provider refuses the message.
 *
 * On Railway (the worker) outgoing SMTP is blocked (465, 587 and 2525 time out;
 * found 15/12/2026: every setter alert since 09/12 failed). There the mail goes
 * over HTTPS to the web app (`POST /api/setter/mail`, authenticated with
 * CRON_SECRET), which sends it with the same SMTP settings. See `relayUrl`.
 */

export interface SetterMail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/**
 * Where to hand the mail over HTTPS instead of sending it here, or null to send directly.
 * SETTER_MAIL_RELAY_URL wins ("off" disables the relay); otherwise, on Railway with the
 * app's address (NEXTAUTH_URL) and CRON_SECRET, the app's /api/setter/mail.
 */
export function relayUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.SETTER_MAIL_RELAY_URL?.trim();
  if (explicit) return explicit.toLowerCase() === "off" ? null : explicit;
  if (!env.RAILWAY_ENVIRONMENT || !env.NEXTAUTH_URL || !env.CRON_SECRET) return null;
  return new URL("/api/setter/mail", env.NEXTAUTH_URL).toString();
}

export function mailConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (relayUrl(env) && env.CRON_SECRET) return true;
  return Boolean(env.EMAIL_FROM && (env.EMAIL_SERVER || env.RESEND_API_KEY));
}

let transport: nodemailer.Transporter | null = null;

export async function sendSetterMail(mail: SetterMail, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const relay = relayUrl(env);
  if (relay) {
    if (!env.CRON_SECRET) throw new Error("CRON_SECRET is not set (needed for the mail relay)");
    const res = await fetch(relay, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.CRON_SECRET}`, "Content-Type": "application/json" },
      body: JSON.stringify(mail),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`mail relay HTTP ${res.status}`);
    return;
  }
  const from = env.EMAIL_FROM;
  if (!from) throw new Error("EMAIL_FROM is not set");
  if (env.EMAIL_SERVER) {
    transport ??= nodemailer.createTransport(env.EMAIL_SERVER);
    await transport.sendMail({ from, to: mail.to, subject: mail.subject, text: mail.text, html: mail.html });
    return;
  }
  if (!env.RESEND_API_KEY) throw new Error("neither EMAIL_SERVER nor RESEND_API_KEY is set");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [mail.to], subject: mail.subject, text: mail.text, html: mail.html }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`resend HTTP ${res.status}`);
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
