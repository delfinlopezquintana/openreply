/**
 * AI setter configuration. Everything comes from env vars, so the feature stays
 * off (and out of the way of existing campaigns) until it is switched on, and
 * no account-specific content (prompt, opening message, links) lives in the repo.
 *
 *   SETTER_ENABLED=true                 master switch (default off)
 *   SETTER_ACCOUNT_USERNAMES=a,b        Instagram usernames the setter may answer for
 *   SETTER_DRY_RUN=false                default true: draft replies, never DM anyone
 *   SETTER_PROMPT / SETTER_PROMPT_PATH  system prompt text, or a file with it (required)
 *   SETTER_TEMPLATE_PHRASE=...          phrase that marks the owner's opening message
 *                                       (manual mode only; campaigns can hand over without it)
 *   SETTER_TAKE_NEW_CONVERSATIONS=true  also take conversations a new person starts on their
 *                                       own (a DM or a story reply); default false (see decide)
 *   SETTER_OWNER_NAME / SETTER_CONTACT_LABEL   names used in the transcript
 *   SETTER_CALENDAR_URL=...             replaces [ENLACE_AGENDA] in the prompt
 *   SETTER_LINKS="ENLACE_A=https://… ENLACE_B=https://…"
 *                                       more links, separated by spaces or new lines:
 *                                       [ENLACE_A] in the prompt becomes its link
 *   SETTER_RESOURCES="<automationId>=https://… …"
 *                                       the link each "hand over to the setter" campaign
 *                                       promised (a guide): the worker makes sure it goes out
 *   SETTER_REMINDER_AFTER_LINK / SETTER_REMINDER_NO_REPLY   reminder texts
 *   SETTER_MODEL / SETTER_EFFORT        Claude model and effort
 *   SETTER_DEBOUNCE_MS                  wait for more bubbles before answering (default 60000)
 *   SETTER_REMINDER_MIN_HOURS / _MAX_   reminder window after the person's last message (20 / 22)
 *   SETTER_ALERT_PROVIDER               "log" (default), "email", "telegram" or "callmebot"
 *   SETTER_ALERT_EMAIL / SETTER_DRYRUN_EMAIL   owner / reviewer addresses (provider "email";
 *                                       sent with the app's own mail settings: EMAIL_SERVER or
 *                                       RESEND_API_KEY, and EMAIL_FROM)
 *   SETTER_KNOWLEDGE / SETTER_KNOWLEDGE_PATH   facts the setter may use (programmes, FAQ…),
 *                                       added after the prompt
 *   SETTER_PUBLIC_URL                   web address for the links in emails (default NEXTAUTH_URL)
 *   SETTER_CALENDLY_TOKEN               Calendly token (read only): free slots of the Calendly links
 *   SETTER_TELEGRAM_BOT_TOKEN           Telegram bot from @BotFather
 *   SETTER_ALERT_TELEGRAM_CHAT_ID / SETTER_DRYRUN_TELEGRAM_CHAT_ID   owner / reviewer chats
 *   SETTER_ALERT_PHONE / SETTER_ALERT_CALLMEBOT_KEY     owner's WhatsApp alerts (CallMeBot)
 *   SETTER_DRYRUN_PHONE / SETTER_DRYRUN_CALLMEBOT_KEY   reviewer's WhatsApp (CallMeBot)
 *   ANTHROPIC_API_KEY                   read by the Anthropic SDK
 *   ANTHROPIC_API_KEY__<ACCOUNT>        that account's own Anthropic key, so its usage shows
 *                                       apart in the Anthropic Console (default: the general
 *                                       key). Not a SETTER_ variable: on its own it does not
 *                                       give the account its own block of settings.
 *
 * Per-account settings: the same names with "__" and the account's username in
 * capitals ("." and other symbols become "_"), e.g. SETTER_PROMPT__MY_ACCOUNT.
 * An account with any such variable takes its content (prompt, phrase, names,
 * links, resources, reminder texts, alert chats and emails, knowledge, dry run,
 * taking new conversations) only from its own variables and
 * never from the general ones, so one account's prompt can't leak into
 * another's. Its dry run defaults to true. Model, effort, alert provider, bot
 * token and timings fall back to the general values. SETTER_ENABLED and
 * SETTER_ACCOUNT_USERNAMES are always general. Accounts without their own
 * variables use the general ones exactly as before.
 */

function isOn(value: string | undefined, fallback: boolean): boolean {
  const v = value?.trim().toLowerCase();
  if (!v) return fallback;
  return ["1", "true", "yes", "on"].includes(v);
}

function positive(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function clean(value: string | undefined, fallback = ""): string {
  return value?.trim() || fallback;
}

export type SetterEffort = "low" | "medium" | "high" | "xhigh" | "max";

/** A link the prompt refers to as [placeholder]. */
export interface SetterLink {
  placeholder: string;
  url: string;
}

export interface SetterConfig {
  enabled: boolean;
  accountUsernames: string[];
  /** Account whose own variables were used, or null for the general ones. */
  account: string | null;
  dryRun: boolean;
  prompt: string;
  promptPath: string;
  templatePhrase: string;
  /** Also take conversations a new person starts on their own, with no template or campaign. */
  takeNewConversations: boolean;
  ownerName: string;
  contactLabel: string;
  calendarUrl: string;
  /** Every link the prompt can use: [ENLACE_AGENDA] (calendarUrl) first, then SETTER_LINKS. */
  links: SetterLink[];
  /** Link each campaign promised, by Automation.id: the setter makes sure it goes out once. */
  resources: Record<string, string>;
  reminderAfterLink: string;
  reminderNoReply: string;
  model: string;
  effort: SetterEffort;
  debounceMs: number;
  /** Shortest pause before each bubble after the first; 0 turns pauses off. */
  bubbleDelayMs: number;
  /** Typing speed for that pause: a longer bubble waits longer (see typing.ts). */
  typingCharsPerSecond: number;
  /** Longest pause before one bubble. */
  typingMaxMs: number;
  reminderMinHours: number;
  reminderMaxHours: number;
  alertProvider: "log" | "callmebot" | "telegram" | "email";
  alertEmail?: string;
  dryRunEmail?: string;
  /** Facts the setter may use, added to the prompt; or a file with them. */
  knowledge: string;
  knowledgePath: string;
  /** Web app address for links in alerts (review a draft, confirm a call). Empty: no links. */
  publicUrl: string;
  /** Calendly Personal Access Token, to read free slots of the account's Calendly links. */
  calendlyToken?: string;
  /** The account's own Anthropic key (ANTHROPIC_API_KEY__<ACCOUNT>); undefined: the general ANTHROPIC_API_KEY. */
  anthropicApiKey?: string;
  alertPhone?: string;
  alertCallmebotKey?: string;
  dryRunPhone?: string;
  dryRunCallmebotKey?: string;
  telegramBotToken?: string;
  alertTelegramChatId?: string;
  dryRunTelegramChatId?: string;
}

const ALERT_PROVIDERS = ["log", "callmebot", "telegram", "email"] as const;
const EFFORTS: SetterEffort[] = ["low", "medium", "high", "xhigh", "max"];

export function normalizeUsername(username: string): string {
  return username.trim().replace(/^@/, "").toLowerCase();
}

/** Env-name suffix for an account: "nahum.melgar" → "NAHUM_MELGAR". */
export function accountEnvSuffix(username: string): string {
  return normalizeUsername(username).toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

/** True when the account has at least one non-empty SETTER_*__<SUFFIX> variable. */
export function hasAccountSettings(username: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const suffix = `__${accountEnvSuffix(username)}`;
  return Object.keys(env).some((key) => key.startsWith("SETTER_") && key.endsWith(suffix) && Boolean(env[key]?.trim()));
}

type Read = (name: string) => string | undefined;

/** "ENLACE_A=https://… [ENLACE_B]=https://…", separated by spaces or new lines. Other entries are ignored. */
function parseLinks(value: string | undefined): SetterLink[] {
  return (value ?? "")
    .replace(/\\n/g, "\n")
    .split(/\s+/)
    .map((entry) => /^\[?([A-Za-z0-9_]+)\]?=(https?:\/\/\S+)$/.exec(entry))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ placeholder: match[1].toUpperCase(), url: match[2] }));
}

/** "<automationId>=https://…" pairs, separated by spaces or new lines. The first entry for a campaign wins; others are ignored. */
function parseResources(value: string | undefined): Record<string, string> {
  const resources: Record<string, string> = {};
  for (const entry of (value ?? "").replace(/\\n/g, "\n").split(/\s+/)) {
    const match = /^([A-Za-z0-9_-]+)=(https?:\/\/\S+)$/.exec(entry);
    if (match && !Object.hasOwn(resources, match[1])) resources[match[1]] = match[2];
  }
  return resources;
}

function allLinks(calendarUrl: string, more: string | undefined): SetterLink[] {
  const links = [...(calendarUrl ? [{ placeholder: "ENLACE_AGENDA", url: calendarUrl }] : []), ...parseLinks(more)];
  return links.filter((link, i) => links.findIndex((other) => other.placeholder === link.placeholder) === i);
}

/**
 * Setter settings, for one account when `username` is given. Without a
 * username, or for an account without its own variables, the general ones.
 */
export function getSetterConfig(username?: string | null): SetterConfig {
  const general: Read = (name) => process.env[name];
  const own = Boolean(username) && hasAccountSettings(username as string);
  const suffix = own ? accountEnvSuffix(username as string) : "";
  // Content: the account's own variables only. Shared: the account's, else the general one.
  const content: Read = own ? (name) => process.env[`${name}__${suffix}`] : general;
  const shared: Read = own ? (name) => process.env[`${name}__${suffix}`]?.trim() || general(name) : general;

  const effort = clean(shared("SETTER_EFFORT"), "medium") as SetterEffort;
  const minHours = positive(shared("SETTER_REMINDER_MIN_HOURS"), 20);
  const maxHours = Math.max(minHours, positive(shared("SETTER_REMINDER_MAX_HOURS"), 22));
  const bubbleDelay = shared("SETTER_BUBBLE_DELAY_MS");
  const typingSpeed = shared("SETTER_TYPING_CHARS_PER_SEC");
  const calendarUrl = clean(content("SETTER_CALENDAR_URL"));
  // Read whether or not the account has its own block: a key alone must not change its content.
  const anthropicApiKey = username ? clean(process.env[`ANTHROPIC_API_KEY__${accountEnvSuffix(username)}`]) : "";
  return {
    enabled: isOn(general("SETTER_ENABLED"), false),
    accountUsernames: clean(general("SETTER_ACCOUNT_USERNAMES"))
      .split(",")
      .map(normalizeUsername)
      .filter(Boolean),
    account: own ? normalizeUsername(username as string) : null,
    dryRun: isOn(content("SETTER_DRY_RUN"), true),
    // Railway and Vercel store multi-line values as typed; also accept "\n" escapes.
    prompt: (content("SETTER_PROMPT") ?? "").replace(/\\n/g, "\n").trim(),
    promptPath: clean(content("SETTER_PROMPT_PATH")),
    templatePhrase: clean(content("SETTER_TEMPLATE_PHRASE")),
    takeNewConversations: isOn(content("SETTER_TAKE_NEW_CONVERSATIONS"), false),
    ownerName: clean(content("SETTER_OWNER_NAME"), "la cuenta"),
    contactLabel: clean(content("SETTER_CONTACT_LABEL"), "Persona"),
    calendarUrl,
    links: allLinks(calendarUrl, content("SETTER_LINKS")),
    resources: parseResources(content("SETTER_RESOURCES")),
    reminderAfterLink: clean(content("SETTER_REMINDER_AFTER_LINK"), "¿pudiste ver algún hueco? sin prisa"),
    reminderNoReply: clean(content("SETTER_REMINDER_NO_REPLY"), "¿todo bien? sin prisa, cuando te apetezca me cuentas"),
    model: clean(shared("SETTER_MODEL"), "claude-opus-5-5"),
    effort: EFFORTS.includes(effort) ? effort : "medium",
    debounceMs: positive(shared("SETTER_DEBOUNCE_MS"), 60_000),
    bubbleDelayMs: bubbleDelay?.trim() === "0" ? 0 : positive(bubbleDelay, 2_500),
    typingCharsPerSecond: typingSpeed?.trim() === "0" ? 0 : positive(typingSpeed, 5),
    typingMaxMs: positive(shared("SETTER_TYPING_MAX_MS"), 40_000),
    reminderMinHours: Math.min(minHours, 23),
    reminderMaxHours: Math.min(maxHours, 23),
    alertProvider: ALERT_PROVIDERS.find((p) => p === clean(shared("SETTER_ALERT_PROVIDER")).toLowerCase()) ?? "log",
    alertEmail: clean(content("SETTER_ALERT_EMAIL")) || undefined,
    dryRunEmail: clean(content("SETTER_DRYRUN_EMAIL")) || undefined,
    knowledge: (content("SETTER_KNOWLEDGE") ?? "").replace(/\\n/g, "\n").trim(),
    knowledgePath: clean(content("SETTER_KNOWLEDGE_PATH")),
    publicUrl: clean(general("SETTER_PUBLIC_URL"), clean(general("NEXTAUTH_URL"))).replace(/\/+$/, ""),
    calendlyToken: clean(content("SETTER_CALENDLY_TOKEN")) || undefined,
    anthropicApiKey: anthropicApiKey || undefined,
    alertPhone: clean(content("SETTER_ALERT_PHONE")) || undefined,
    alertCallmebotKey: clean(content("SETTER_ALERT_CALLMEBOT_KEY")) || undefined,
    dryRunPhone: clean(content("SETTER_DRYRUN_PHONE")) || undefined,
    dryRunCallmebotKey: clean(content("SETTER_DRYRUN_CALLMEBOT_KEY")) || undefined,
    telegramBotToken: clean(shared("SETTER_TELEGRAM_BOT_TOKEN")) || undefined,
    alertTelegramChatId: clean(content("SETTER_ALERT_TELEGRAM_CHAT_ID")) || undefined,
    dryRunTelegramChatId: clean(content("SETTER_DRYRUN_TELEGRAM_CHAT_ID")) || undefined,
  };
}

function listed(username: string | null | undefined, config: SetterConfig): username is string {
  return config.enabled && Boolean(username) && config.accountUsernames.includes(normalizeUsername(username as string));
}

/**
 * The webhook (web) side: whether to queue setter jobs for this account. Only
 * the switch and the account list are needed there; the worker checks the rest.
 */
export function setterListedFor(username: string | null | undefined, config: SetterConfig = getSetterConfig(username)): boolean {
  return listed(username, config);
}

/**
 * The worker side: whether the setter may answer for this account. A setter
 * without a prompt never acts, so a half-done setup stays harmless. Taking on
 * a conversation by hand additionally needs the template phrase, and one a new
 * person starts on their own needs takeNewConversations (see decide).
 */
export function setterActiveFor(username: string | null | undefined, config: SetterConfig = getSetterConfig(username)): boolean {
  return listed(username, config) && Boolean(config.prompt || config.promptPath);
}
