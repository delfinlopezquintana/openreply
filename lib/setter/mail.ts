import nodemailer from "nodemailer";

/**
 * Email for setter alerts, with the same settings as the app's login emails:
 * EMAIL_SERVER (SMTP URL) when set, otherwise Resend (RESEND_API_KEY), from
 * EMAIL_FROM. Throws when the provider refuses the message.
 */

export interface SetterMail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export function mailConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.EMAIL_FROM && (env.EMAIL_SERVER || env.RESEND_API_KEY));
}

let transport: nodemailer.Transporter | null = null;

export async function sendSetterMail(mail: SetterMail, env: NodeJS.ProcessEnv = process.env): Promise<void> {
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
