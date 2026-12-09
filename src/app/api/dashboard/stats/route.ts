import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  getAuthenticatedMerchant,
  sanitizeMerchantForClient,
  unauthorizedResponse,
} from "@/lib/auth";
import { evaluateMerchantBilling } from "@/lib/polar";
import { DEV_TOOLS_ENABLED } from "@/lib/dev-tools";

function maskDemoEmail(email?: string | null): string {
  if (!email || !email.includes("@")) return "demo•••@example.com";
  const [local, domain] = email.split("@");
  return `${local.slice(0, Math.min(2, local.length))}•••@${domain}`;
}

function maskDemoPhone(phone?: string | null): string | undefined {
  if (!phone) return undefined;
  const digits = phone.replace(/[^0-9]/g, "");
  if (digits.length < 4) return "••••••";
  return `+•• ••• ••• ${digits.slice(-4)}`;
}

export async function GET() {
  try {
    const auth = await getAuthenticatedMerchant();
    if (!auth.authenticated || !auth.merchant) {
      return unauthorizedResponse();
    }

    const merchantId = auth.merchant.id;
    // Mock-decline test events only show up where dev tools are enabled (local/staging).
    const excludeTestEvents = !DEV_TOOLS_ENABLED;
    const [kpis, rawEvents, monthlyRecovered] = await Promise.all([
      db.getDashboardKPIs(merchantId, { excludeTestEvents }),
      db.listRecoveryEvents({ merchant_id: merchantId, excludeTestEvents }),
      db.getMonthlyRecoveredVolume(merchantId),
    ]);

    const eventIds = new Set(rawEvents.map((e) => e.id));
    const farFuture = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
    const dueScheduled = await db.listDueScheduledMessages(farFuture);
    const merchantScheduledCount = dueScheduled.filter((m) =>
      eventIds.has(m.recovery_event_id)
    ).length;

    const billing = evaluateMerchantBilling(auth.merchant, monthlyRecovered);

    // Mask contact PII when viewing the public Founder Demo workspace
    const events = auth.isDemo
      ? rawEvents.map((ev) => ({
          ...ev,
          customer_email: maskDemoEmail(ev.customer_email),
          customer_phone: maskDemoPhone(ev.customer_phone),
        }))
      : rawEvents;

    return NextResponse.json({
      kpis,
      events,
      merchant: sanitizeMerchantForClient(auth.merchant, auth.isDemo),
      billing,
      user: auth.user,
      isDemo: auth.isDemo,
      scheduledMessagesCount: merchantScheduledCount,
    });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
