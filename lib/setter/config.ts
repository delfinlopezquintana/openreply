/**
 * AI setter configuration. Everything comes from env vars, so the feature stays
 * off (and out of the way of existing campaigns) until it is switched on, and
 * no account-specific content (prompt, opening message, links) lives in the repo.
 *
 *   SETTER_ENABLED=true                 master switch (default off)
 *   SETTER_ACCOUNT_USERNAMES=a,b        Instagram usernames the setter may answer for
 *   SETTER_DRY_RUN=false                default true: draft replies, never DM anyone
 *   SETTER_PROMPT / SETTER_PROMPT_PATH  system prompt text, or a file with it (required)
 *   SETTER_TEMPLATE_PHRASE=...          phrase that marks the owner's opening message (required)
 *   SETTER_OWNER_NAME / SETTER_CONTACT_LABEL   names used in the transcript
 *   SETTER_CALENDAR_URL=...             replaces [ENLACE_AGENDA] in the prompt
 *   SETTER_REMINDER_AFTER_LINK / SETTER_REMINDER_NO_REPLY   reminder texts
 *   SETTER_MODEL / SETTER_EFFORT        Claude model and effort
 *   SETTER_DEBOUNCE_MS                  wait for more bubbles before answering (default 60000)
 *   SETTER_REMINDER_MIN_HOURS / _MAX_   reminder window after the person's last message (20 / 22)
 *   SETTER_ALERT_PROVIDER               "log" (default), "telegram" or "callmebot"
 *   SETTER_TELEGRAM_BOT_TOKEN           Telegram bot from @BotFather
 *   SETTER_ALERT_TELEGRAM_CHAT_ID / SETTER_DRYRUN_TELEGRAM_CHAT_ID   owner / reviewer chats
 *   SETTER_ALERT_PHONE / SETTER_ALERT_CALLMEBOT_KEY     owner's WhatsApp alerts (CallMeBot)
 *   SETTER_DRYRUN_PHONE / SETTER_DRYRUN_CALLMEBOT_KEY   reviewer's WhatsApp (CallMeBot)
 *   ANTHROPIC_API_KEY                   read by the Anthropic SDK
 */

function flag(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  return ["1", "true", "yes", "on"].includes(value);
}

function num(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function text(name: string, fallback = ""): string {
  return process.env[name]?.trim() || fallback;
}

export type SetterEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface SetterConfig {
  enabled: boolean;
  accountUsernames: string[];
  dryRun: boolean;
  prompt: string;
  promptPath: string;
  templatePhrase: string;
  ownerName: string;
  contactLabel: string;
  calendarUrl: string;
  reminderAfterLink: string;
  reminderNoReply: string;
  model: string;
  effort: SetterEffort;
  debounceMs: number;
  /** Pause between bubbles of one reply (plus up to the same again at random). */
  bubbleDelayMs: number;
  reminderMinHours: number;
  reminderMaxHours: number;
  alertProvider: "log" | "callmebot" | "telegram";
  alertPhone?: string;
  alertCallmebotKey?: string;
  dryRunPhone?: string;
  dryRunCallmebotKey?: string;
  telegramBotToken?: string;
  alertTelegramChatId?: string;
  dryRunTelegramChatId?: string;
}

const ALERT_PROVIDERS = ["log", "callmebot", "telegram"] as const;
const EFFORTS: SetterEffort[] = ["low", "medium", "high", "xhigh", "max"];

export function getSetterConfig(): SetterConfig {
  const effort = text("SETTER_EFFORT", "medium") as SetterEffort;
  const minHours = num("SETTER_REMINDER_MIN_HOURS", 20);
  const maxHours = Math.max(minHours, num("SETTER_REMINDER_MAX_HOURS", 22));
  return {
    enabled: flag("SETTER_ENABLED", false),
    accountUsernames: text("SETTER_ACCOUNT_USERNAMES")
      .split(",")
      .map((u) => u.trim().replace(/^@/, "").toLowerCase())
      .filter(Boolean),
    dryRun: flag("SETTER_DRY_RUN", true),
    // Railway and Vercel store multi-line values as typed; also accept "\n" escapes.
    prompt: (process.env.SETTER_PROMPT ?? "").replace(/\\n/g, "\n").trim(),
    promptPath: text("SETTER_PROMPT_PATH"),
    templatePhrase: text("SETTER_TEMPLATE_PHRASE"),
    ownerName: text("SETTER_OWNER_NAME", "la cuenta"),
    contactLabel: text("SETTER_CONTACT_LABEL", "Persona"),
    calendarUrl: text("SETTER_CALENDAR_URL"),
    reminderAfterLink: text("SETTER_REMINDER_AFTER_LINK", "¿pudiste ver algún hueco? sin prisa"),
    reminderNoReply: text("SETTER_REMINDER_NO_REPLY", "¿todo bien? sin prisa, cuando te apetezca me cuentas"),
    model: text("SETTER_MODEL", "claude-opus-5-5"),
    effort: EFFORTS.includes(effort) ? effort : "medium",
    debounceMs: num("SETTER_DEBOUNCE_MS", 60_000),
    bubbleDelayMs: process.env.SETTER_BUBBLE_DELAY_MS === "0" ? 0 : num("SETTER_BUBBLE_DELAY_MS", 2_500),
    reminderMinHours: Math.min(minHours, 23),
    reminderMaxHours: Math.min(maxHours, 23),
    alertProvider: ALERT_PROVIDERS.find((p) => p === text("SETTER_ALERT_PROVIDER").toLowerCase()) ?? "log",
    alertPhone: text("SETTER_ALERT_PHONE") || undefined,
    alertCallmebotKey: text("SETTER_ALERT_CALLMEBOT_KEY") || undefined,
    dryRunPhone: text("SETTER_DRYRUN_PHONE") || undefined,
    dryRunCallmebotKey: text("SETTER_DRYRUN_CALLMEBOT_KEY") || undefined,
    telegramBotToken: text("SETTER_TELEGRAM_BOT_TOKEN") || undefined,
    alertTelegramChatId: text("SETTER_ALERT_TELEGRAM_CHAT_ID") || undefined,
    dryRunTelegramChatId: text("SETTER_DRYRUN_TELEGRAM_CHAT_ID") || undefined,
  };
}

/**
 * True when the setter may act for this Instagram account. A setter without a
 * prompt or a template phrase never acts, so a half-done setup stays harmless.
 */
export function setterEnabledFor(
  username: string | null | undefined,
  config: SetterConfig = getSetterConfig()
): boolean {
  if (!config.enabled || !username) return false;
  if (!config.templatePhrase || !(config.prompt || config.promptPath)) return false;
  return config.accountUsernames.includes(username.replace(/^@/, "").toLowerCase());
}
