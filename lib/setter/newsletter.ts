import { prisma } from "@/lib/db/client";
import { escapeHtml, mailConfigured, sendSetterMail } from "./mail";

/**
 * New newsletter subscribers → an e-mail to the owner (Delfín, 16/12/2026: "avísale
 * también de la gente que se suscriba a la newsletter").
 *
 * The newsletters live in Hostinger Reach, whose embedded form says nothing about who
 * signed up, so the worker reads the profile's contacts through the Hostinger API and
 * e-mails each one it has not announced yet. Each notice is stored as a SetterEvent
 * (kind NEWSLETTER_NOTICE, participantId = the Reach contact uuid), so nobody is
 * announced twice.
 *
 * Configuration (worker environment):
 *   HOSTINGER_API_TOKEN                      token of the Hostinger account that owns the Reach profiles
 *   NEWSLETTER_REACH_PROFILE__<CUENTA>       Reach profile uuid of that account (e.g. __NAHUMMELGAR)
 *   NEWSLETTER_NOTIFY_EMAIL__<CUENTA>        where the notice goes; default SETTER_ALERT_EMAIL__<CUENTA>
 * Without the token or a profile it does nothing.
 */

const API = "https://developers.hostinger.com/api/reach/v1";
const KIND = "NEWSLETTER_NOTICE";
/** Only people who signed up this recently are announced (the first run must not announce the whole list). */
export const NEWSLETTER_WINDOW_MS = 6 * 60 * 60_000;
const PER_PAGE = 100;
const MAX_PAGES = 30;
/** More new subscribers than this in one run go out as a single summary e-mail. */
const MAX_SINGLE_MAILS = 5;

export interface ReachContact {
  uuid: string;
  name: string | null;
  surname: string | null;
  email: string;
  subscription_status: string;
  subscribed_at: string | null;
  source: string | null;
}

export interface NewsletterTarget {
  suffix: string;
  profileUuid: string;
  notifyEmail: string;
}

export function newsletterTargets(env: NodeJS.ProcessEnv = process.env): NewsletterTarget[] {
  const out: NewsletterTarget[] = [];
  for (const [key, value] of Object.entries(env)) {
    const match = /^NEWSLETTER_REACH_PROFILE__([A-Z0-9_]+)$/.exec(key);
    const profileUuid = value?.trim();
    if (!match || !profileUuid) continue;
    const suffix = match[1];
    const notifyEmail = (env[`NEWSLETTER_NOTIFY_EMAIL__${suffix}`] || env[`SETTER_ALERT_EMAIL__${suffix}`] || "").trim();
    if (notifyEmail) out.push({ suffix, profileUuid, notifyEmail });
  }
  return out;
}

/** Subscribed contacts that signed up inside the window, oldest first. */
export function recentSubscribers(contacts: ReachContact[], now: Date, windowMs = NEWSLETTER_WINDOW_MS): ReachContact[] {
  const since = now.getTime() - windowMs;
  return contacts
    .filter((c) => c.subscription_status === "subscribed" || c.subscription_status === "confirmed")
    .filter((c) => {
      const at = c.subscribed_at ? Date.parse(c.subscribed_at) : NaN;
      return Number.isFinite(at) && at >= since && at <= now.getTime() + 60_000;
    })
    .sort((a, b) => Date.parse(a.subscribed_at!) - Date.parse(b.subscribed_at!));
}

async function fetchContacts(profileUuid: string, token: string): Promise<ReachContact[]> {
  const all: ReachContact[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `${API}/profiles/${encodeURIComponent(profileUuid)}/contacts?per_page=${PER_PAGE}&page=${page}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`Reach HTTP ${res.status}`);
    const body = (await res.json()) as { data?: ReachContact[] };
    const data = body.data ?? [];
    all.push(...data);
    if (data.length < PER_PAGE) break;
  }
  return all;
}

function sourceLabel(source: string | null): string {
  if (source === "form") return "formulario de la web";
  if (source === "api") return "alta automática (por ejemplo, al comprar una guía)";
  return source || "desconocido";
}

function whenLabel(iso: string | null): string {
  if (!iso) return "";
  return new Intl.DateTimeFormat("es-ES", { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Madrid" }).format(new Date(iso)) + " (hora de España)";
}

function contactLines(c: ReachContact): string[] {
  const name = [c.name, c.surname].filter(Boolean).join(" ");
  return [`Correo: ${c.email}`, ...(name ? [`Nombre: ${name}`] : []), `Cuándo: ${whenLabel(c.subscribed_at)}`, `Desde: ${sourceLabel(c.source)}`];
}

export function newsletterMail(contacts: ReachContact[], to: string) {
  const single = contacts.length === 1;
  const subject = single ? `Nueva suscripción a tu newsletter: ${contacts[0].email}` : `${contacts.length} suscripciones nuevas a tu newsletter`;
  const intro = single ? "Alguien se acaba de suscribir a tu newsletter." : `Se han suscrito ${contacts.length} personas a tu newsletter.`;
  const blocks = contacts.map(contactLines);
  const text = [intro, "", ...blocks.map((b) => b.join("\n")).join("\n\n").split("\n")].join("\n");
  const html =
    `<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:15px;line-height:1.5;color:#111827;max-width:560px">` +
    `<p style="margin:0 0 14px">${escapeHtml(intro)}</p>` +
    blocks.map((b) => `<p style="margin:0 0 14px">${b.map(escapeHtml).join("<br>")}</p>`).join("") +
    `</div>`;
  return { to, subject, text, html };
}

export interface NewsletterRunSummary {
  suffix: string;
  announced: number;
  error?: string;
}

export async function runNewsletterNotices(env: NodeJS.ProcessEnv = process.env, now = new Date()): Promise<NewsletterRunSummary[]> {
  const token = env.HOSTINGER_API_TOKEN?.trim();
  if (!token || !mailConfigured(env)) return [];
  const out: NewsletterRunSummary[] = [];
  for (const target of newsletterTargets(env)) {
    try {
      const fresh = recentSubscribers(await fetchContacts(target.profileUuid, token), now);
      if (!fresh.length) {
        out.push({ suffix: target.suffix, announced: 0 });
        continue;
      }
      const seen = await prisma.setterEvent.findMany({
        where: { kind: KIND, instagramAccountId: `reach:${target.profileUuid}`, participantId: { in: fresh.map((c) => c.uuid) } },
        select: { participantId: true },
      });
      const seenIds = new Set(seen.map((s) => s.participantId));
      const pending = fresh.filter((c) => !seenIds.has(c.uuid));
      if (!pending.length) {
        out.push({ suffix: target.suffix, announced: 0 });
        continue;
      }
      const batches = pending.length > MAX_SINGLE_MAILS ? [pending] : pending.map((c) => [c]);
      for (const batch of batches) {
        await sendSetterMail(newsletterMail(batch, target.notifyEmail), env);
        await prisma.setterEvent.createMany({
          data: batch.map((c) => ({
            instagramAccountId: `reach:${target.profileUuid}`,
            participantId: c.uuid,
            kind: KIND,
            detail: { subscribedAt: c.subscribed_at, source: c.source },
          })),
        });
      }
      out.push({ suffix: target.suffix, announced: pending.length });
    } catch (error) {
      out.push({ suffix: target.suffix, announced: 0, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return out;
}
