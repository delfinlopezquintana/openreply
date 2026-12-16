import { createDMWorker } from "@/lib/queue/dm-worker";
import { recordWorkerHeartbeat } from "@/lib/ops/worker-health";
import { reconcileComments } from "@/lib/polling/comment-reconciler";
import { attachPendingNextReels } from "@/lib/automation/attach-next-reel";
import os from "node:os";

const worker = createDMWorker();
const startedAt = new Date().toISOString();
const HEARTBEAT_INTERVAL_MS = 30_000;
// Polling safety net for comments that webhooks miss. Runs in the worker because
// it must fire every few minutes and Vercel's free crons only run once a day.
const POLL_INTERVAL_MS = Number(
  process.env.COMMENT_POLL_INTERVAL_MS ?? 5 * 60_000
);

console.log("[DM Worker] Started");

// Setter v2: registers its runtime only when SETTER_V2_ENABLED=true (off by default).
if (process.env.SETTER_V2_ENABLED === "true") {
  void import("@/lib/setter/engine/wire")
    .then(({ installSetterV2Runtime }) => installSetterV2Runtime())
    .catch((error) => console.error("[setter-v2] runtime not installed:", error instanceof Error ? error.message : error));
}

async function heartbeat() {
  try {
    await recordWorkerHeartbeat({
      pid: process.pid,
      hostname: os.hostname(),
      startedAt,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Heartbeat failed:", message);
  }
}

void heartbeat();
const heartbeatTimer = setInterval(() => void heartbeat(), HEARTBEAT_INTERVAL_MS);

async function poll() {
  try {
    const attached = await attachPendingNextReels();
    if (attached.bound > 0 || attached.failedAccounts > 0) {
      console.log("[DM Worker] Next-reel attachment:", attached);
    }
    await reconcileComments();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Comment reconciliation failed:", message);
  }
}

// Kick off one sweep shortly after boot, then on a fixed interval.
setTimeout(() => void poll(), 10_000);
const pollTimer = setInterval(() => void poll(), POLL_INTERVAL_MS);

// Setter bookings: mirror each tracked account's calendar (read-only) and attribute the calls.
// Off unless GOOGLE_SERVICE_ACCOUNT_JSON is set and an account has a booking calendar.
const BOOKINGS_INTERVAL_MS = Number(process.env.SETTER_BOOKINGS_INTERVAL_MS ?? 15 * 60_000);
async function syncBookings() {
  if (!process.env.GOOGLE_SERVICE_ACCOUNT_JSON) return;
  try {
    const { syncAllBookings } = await import("@/lib/setter/bookings/sync");
    for (const s of await syncAllBookings()) {
      if (s.error) console.error("[bookings]", s.account, s.error);
      else if (s.newlyBooked > 0) console.log("[bookings]", s.account, `${s.calls} calls, ${s.attributed} attributed, ${s.newlyBooked} newly booked`);
    }
  } catch (error) {
    console.error("[bookings] sync failed:", error instanceof Error ? error.message : error);
  }
}
setTimeout(() => void syncBookings(), 60_000);
const bookingsTimer = setInterval(() => void syncBookings(), BOOKINGS_INTERVAL_MS);

// Pre-call brief: an e-mail to the owner an hour before each booked call.
// Off unless an account has preCallEmail and the mail provider is configured.
const PRECALL_INTERVAL_MS = Number(process.env.SETTER_PRECALL_INTERVAL_MS ?? 5 * 60_000);
let precallRunning = false;
async function sendPreCallBriefs() {
  if (precallRunning) return;
  precallRunning = true;
  try {
    const { runPreCallBriefs } = await import("@/lib/setter/bookings/precall-run");
    const s = await runPreCallBriefs();
    if (s.sent || s.failed) console.log("[precall]", s);
  } catch (error) {
    console.error("[precall] run failed:", error instanceof Error ? error.message : error);
  } finally {
    precallRunning = false;
  }
}
setTimeout(() => void sendPreCallBriefs(), 90_000);
const precallTimer = setInterval(() => void sendPreCallBriefs(), PRECALL_INTERVAL_MS);

// New newsletter subscribers (Hostinger Reach) → an e-mail to the owner.
// Off unless HOSTINGER_API_TOKEN and a NEWSLETTER_REACH_PROFILE__<CUENTA> are set.
const NEWSLETTER_INTERVAL_MS = Number(process.env.NEWSLETTER_NOTICE_INTERVAL_MS ?? 10 * 60_000);
let newsletterRunning = false;
async function sendNewsletterNotices() {
  if (newsletterRunning || !process.env.HOSTINGER_API_TOKEN) return;
  newsletterRunning = true;
  try {
    const { runNewsletterNotices } = await import("@/lib/setter/newsletter");
    for (const s of await runNewsletterNotices()) {
      if (s.error) console.error("[newsletter]", s.suffix, s.error);
      else if (s.announced) console.log("[newsletter]", s.suffix, `${s.announced} announced`);
    }
  } catch (error) {
    console.error("[newsletter] run failed:", error instanceof Error ? error.message : error);
  } finally {
    newsletterRunning = false;
  }
}
setTimeout(() => void sendNewsletterNotices(), 120_000);
const newsletterTimer = setInterval(() => void sendNewsletterNotices(), NEWSLETTER_INTERVAL_MS);

async function shutdown(signal: string) {
  console.log(`[DM Worker] ${signal} received, closing worker`);
  clearInterval(heartbeatTimer);
  clearInterval(pollTimer);
  clearInterval(bookingsTimer);
  clearInterval(precallTimer);
  clearInterval(newsletterTimer);
  await worker.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
