import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Signed links for setter emails, so the owner and the reviewer can act from
 * their inbox without signing in to the dashboard:
 *
 *   review   a dry-run draft (approve it or correct it)          id = SetterEvent.id
 *   call     a requested call (booked, or not a fit)             id = SetterConversation.id
 *   lessons  the rules and examples learned for an account      id = InstagramAccount.id
 *
 * The link carries what it is for, the id and an expiry, signed with a key
 * derived from ENCRYPTION_KEY (the web app and the worker share it). Nothing
 * else: whoever opens the page still only sees what that one id allows.
 */

export type SetterLinkAction = "review" | "call" | "lessons";

export interface SetterLinkPayload {
  a: SetterLinkAction;
  id: string;
  /** Expiry, seconds since the epoch. */
  exp: number;
}

const DAY = 86_400;
export const SETTER_LINK_DAYS = 14;
const ACTIONS: SetterLinkAction[] = ["review", "call", "lessons"];

function secret(env: NodeJS.ProcessEnv): string {
  const key = env.ENCRYPTION_KEY;
  if (!key) throw new Error("ENCRYPTION_KEY is required to sign setter links");
  return createHmac("sha256", key).update("openreply-setter-links").digest("hex");
}

function sign(body: string, env: NodeJS.ProcessEnv): string {
  return createHmac("sha256", secret(env)).update(body).digest("base64url");
}

export function createSetterToken(
  action: SetterLinkAction,
  id: string,
  { now = new Date(), days = SETTER_LINK_DAYS, env = process.env }: { now?: Date; days?: number; env?: NodeJS.ProcessEnv } = {}
): string {
  const payload: SetterLinkPayload = { a: action, id, exp: Math.floor(now.getTime() / 1000) + days * DAY };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${sign(body, env)}`;
}

/** The payload, or null when the token is malformed, tampered with or expired. */
export function readSetterToken(
  token: string,
  { now = new Date(), env = process.env }: { now?: Date; env?: NodeJS.ProcessEnv } = {}
): SetterLinkPayload | null {
  const [body, signature, extra] = token.split(".");
  if (!body || !signature || extra !== undefined) return null;
  let expected: string;
  try {
    expected = sign(body, env);
  } catch {
    return null;
  }
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SetterLinkPayload;
    if (!ACTIONS.includes(payload.a) || typeof payload.id !== "string" || !payload.id) return null;
    if (typeof payload.exp !== "number" || payload.exp * 1000 < now.getTime()) return null;
    return payload;
  } catch {
    return null;
  }
}

/** Full link to the page, or null when there is no public address to point at. */
export function setterLink(publicUrl: string, action: SetterLinkAction, id: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!publicUrl || !env.ENCRYPTION_KEY) return null;
  return `${publicUrl}/setter/${createSetterToken(action, id, { env })}`;
}
