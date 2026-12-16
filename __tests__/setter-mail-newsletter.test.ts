import { describe, expect, it } from "vitest";
import { relayUrl } from "@/lib/setter/mail";
import { newsletterMail, newsletterTargets, recentSubscribers, type ReachContact } from "@/lib/setter/newsletter";

describe("setter mail relay", () => {
  it("relays through the app on Railway, where SMTP is blocked", () => {
    const env = { RAILWAY_ENVIRONMENT: "production", NEXTAUTH_URL: "https://app.example", CRON_SECRET: "s" } as unknown as NodeJS.ProcessEnv;
    expect(relayUrl(env)).toBe("https://app.example/api/setter/mail");
  });

  it("sends directly elsewhere (the app itself, local scripts)", () => {
    expect(relayUrl({ NEXTAUTH_URL: "https://app.example", CRON_SECRET: "s" } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(relayUrl({ RAILWAY_ENVIRONMENT: "production", NEXTAUTH_URL: "https://app.example" } as unknown as NodeJS.ProcessEnv)).toBeNull();
  });

  it("honours an explicit relay URL or 'off'", () => {
    const base = { RAILWAY_ENVIRONMENT: "production", NEXTAUTH_URL: "https://app.example", CRON_SECRET: "s" };
    expect(relayUrl({ ...base, SETTER_MAIL_RELAY_URL: "off" } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(relayUrl({ SETTER_MAIL_RELAY_URL: "https://other.example/mail" } as unknown as NodeJS.ProcessEnv)).toBe("https://other.example/mail");
  });
});

describe("newsletter notices", () => {
  const now = new Date("2026-12-16T12:00:00Z");
  const contact = (uuid: string, subscribedAt: string | null, status = "subscribed"): ReachContact => ({
    uuid,
    name: null,
    surname: null,
    email: `${uuid}@example.com`,
    subscription_status: status,
    subscribed_at: subscribedAt,
    source: "form",
  });

  it("finds the targets and their recipient", () => {
    const env = {
      NEWSLETTER_REACH_PROFILE__NAHUMMELGAR: "p1",
      SETTER_ALERT_EMAIL__NAHUMMELGAR: "info@example.com",
      NEWSLETTER_REACH_PROFILE__OTRA: "p2",
    } as unknown as NodeJS.ProcessEnv;
    expect(newsletterTargets(env)).toEqual([{ suffix: "NAHUMMELGAR", profileUuid: "p1", notifyEmail: "info@example.com" }]);
  });

  it("keeps only recent, subscribed contacts, oldest first", () => {
    const list = [
      contact("b", "2026-12-16T11:30:00Z"),
      contact("old", "2026-11-26T04:57:56Z"),
      contact("a", "2026-12-16T10:00:00Z"),
      contact("gone", "2026-12-16T11:00:00Z", "unsubscribed"),
      contact("none", null),
    ];
    expect(recentSubscribers(list, now).map((c) => c.uuid)).toEqual(["a", "b"]);
  });

  it("writes one mail per person, or a summary", () => {
    const one = newsletterMail([contact("a", "2026-12-16T10:00:00Z")], "info@example.com");
    expect(one.subject).toBe("Nueva suscripción a tu newsletter: a@example.com");
    expect(one.text).toContain("formulario de la web");
    const many = newsletterMail([contact("a", "2026-12-16T10:00:00Z"), contact("b", "2026-12-16T11:00:00Z")], "info@example.com");
    expect(many.subject).toBe("2 suscripciones nuevas a tu newsletter");
  });
});
