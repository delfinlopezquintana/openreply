import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { sendSetterMail } from "@/lib/setter/mail";

/**
 * Mail relay for the setter worker. Railway blocks outgoing SMTP, so the worker
 * posts its alerts here over HTTPS and the app sends them with its own SMTP
 * settings (EMAIL_SERVER / EMAIL_FROM). Same auth as the cron routes.
 */

const MailSchema = z.object({
  to: z.string().email().max(254),
  subject: z.string().min(1).max(300),
  text: z.string().max(100_000),
  html: z.string().max(200_000),
});

export async function POST(request: NextRequest) {
  const secret = process.env.CRON_SECRET || process.env.NEXTAUTH_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  const parsed = MailSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: "Invalid mail" }, { status: 400 });
  }

  try {
    // Send directly from here, never back through a relay.
    await sendSetterMail(parsed.data, { ...process.env, SETTER_MAIL_RELAY_URL: "off" });
  } catch (error) {
    console.error("[setter-mail] send failed", error instanceof Error ? error.message : error);
    return NextResponse.json({ success: false, error: "Send failed" }, { status: 502 });
  }

  return NextResponse.json({ success: true });
}
