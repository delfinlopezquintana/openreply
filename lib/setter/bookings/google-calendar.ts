import { createSign } from "node:crypto";

/**
 * Read-only Google Calendar access with a service account, for the bookings
 * tracker. The owner shares the calendar with the service account's address
 * ("See all event details"); nothing is ever written to it.
 *
 * GOOGLE_SERVICE_ACCOUNT_JSON holds the account's JSON key, raw or in base64.
 */

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/calendar/v3";
const SCOPE = "https://www.googleapis.com/auth/calendar.readonly";

type Fetch = typeof fetch;

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

export class GoogleCalendarError extends Error {
  constructor(public status: number, message?: string) {
    super(message ?? `google calendar HTTP ${status}`);
  }
}

/** The key from the environment, or null when it is missing or unreadable. */
export function serviceAccountFromEnv(env: NodeJS.ProcessEnv = process.env): ServiceAccountKey | null {
  const raw = env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  if (!raw) return null;
  try {
    const text = raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
    const key = JSON.parse(text) as Partial<ServiceAccountKey>;
    if (!key.client_email || !key.private_key) return null;
    return { client_email: key.client_email, private_key: key.private_key.replace(/\\n/g, "\n") };
  } catch {
    return null;
  }
}

/** Signed JWT assertion for the OAuth token exchange (RS256). */
export function signAssertion(key: ServiceAccountKey, now: Date = new Date()): string {
  const iat = Math.floor(now.getTime() / 1000);
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({ iss: key.client_email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 })}`;
  const signature = createSign("RSA-SHA256").update(body).sign(key.private_key, "base64url");
  return `${body}.${signature}`;
}

let cached: { email: string; token: string; until: number } | null = null;

export async function accessToken(key: ServiceAccountKey, fetchImpl: Fetch = fetch): Promise<string> {
  if (cached && cached.email === key.client_email && cached.until > Date.now()) return cached.token;
  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: signAssertion(key) }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new GoogleCalendarError(res.status, `token HTTP ${res.status}`);
  const json = (await res.json()) as { access_token: string; expires_in?: number };
  cached = { email: key.client_email, token: json.access_token, until: Date.now() + ((json.expires_in ?? 3600) - 120) * 1000 };
  return json.access_token;
}

export interface GoogleEvent {
  id: string;
  status?: string; // confirmed | tentative | cancelled
  summary?: string;
  description?: string;
  created?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  attendees?: { email?: string; displayName?: string; organizer?: boolean; self?: boolean; resource?: boolean; responseStatus?: string }[];
  organizer?: { email?: string };
  creator?: { email?: string };
}

/** Every event (single instances, cancelled ones included) between `timeMin` and `timeMax`. */
export async function listEvents(
  key: ServiceAccountKey,
  calendarId: string,
  { timeMin, timeMax, fetchImpl = fetch }: { timeMin: Date; timeMax: Date; fetchImpl?: Fetch }
): Promise<GoogleEvent[]> {
  const token = await accessToken(key, fetchImpl);
  const out: GoogleEvent[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 20; page++) {
    const url = new URL(`${API}/calendars/${encodeURIComponent(calendarId)}/events`);
    url.searchParams.set("timeMin", timeMin.toISOString());
    url.searchParams.set("timeMax", timeMax.toISOString());
    url.searchParams.set("singleEvents", "true");
    url.searchParams.set("showDeleted", "true");
    url.searchParams.set("maxResults", "250");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new GoogleCalendarError(res.status, res.status === 404 ? `calendar ${calendarId} not shared with ${key.client_email}` : undefined);
    const json = (await res.json()) as { items?: GoogleEvent[]; nextPageToken?: string };
    out.push(...(json.items ?? []));
    pageToken = json.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}

export function forgetGoogleTokenForTests(): void {
  cached = null;
}
