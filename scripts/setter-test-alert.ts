/**
 * Send one test WhatsApp through CallMeBot, to check an activation works.
 *
 *   npx tsx scripts/setter-test-alert.ts            → reviewer (SETTER_DRYRUN_*)
 *   npx tsx scripts/setter-test-alert.ts owner      → owner (SETTER_ALERT_*)
 *
 * Reads ~/.secrets/callmebot.env when the variables are not set. Prints only the result.
 */
import { loadLocalSecrets } from "./local-secrets";

loadLocalSecrets("callmebot");
process.env.SETTER_ALERT_PROVIDER = "callmebot";

const target = process.argv[2] === "owner" ? "owner" : "reviewer";
const phone = target === "owner" ? process.env.SETTER_ALERT_PHONE : process.env.SETTER_DRYRUN_PHONE;
const key = target === "owner" ? process.env.SETTER_ALERT_CALLMEBOT_KEY : process.env.SETTER_DRYRUN_CALLMEBOT_KEY;
if (!phone || !key) {
  console.error(`Faltan las variables de ${target === "owner" ? "SETTER_ALERT_PHONE / SETTER_ALERT_CALLMEBOT_KEY" : "SETTER_DRYRUN_PHONE / SETTER_DRYRUN_CALLMEBOT_KEY"}.`);
  process.exit(1);
}

const url = new URL("https://api.callmebot.com/whatsapp.php");
url.searchParams.set("phone", phone);
url.searchParams.set("text", "Prueba del setter: si lees esto, los avisos por WhatsApp funcionan.");
url.searchParams.set("apikey", key);

fetch(url, { signal: AbortSignal.timeout(20_000) })
  .then(async (res) => {
    const body = (await res.text()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
    console.log(`HTTP ${res.status}: ${body}`);
    process.exit(res.ok ? 0 : 1);
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
