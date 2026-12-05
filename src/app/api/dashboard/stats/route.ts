import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  getAuthenticatedMerchant,
  sanitizeMerchantForClient,
  unauthorizedResponse,
} from "@/lib/auth";
import { evaluateMerchantBilling } from "@/lib/polar";

export async function GET() {
  try {
    const auth = await getAuthenticatedMerchant();
    if (!auth.authenticated || !auth.merchant) {
      return unauthorizedResponse();
    }

    const merchantId = auth.merchant.id;
    const kpis = await db.getDashboardKPIs(merchantId);
    const events = await db.listRecoveryEvents({ merchant_id: merchantId });
    const eventIds = new Set(events.map((e) => e.id));
    const allMessages = await db.listAllMessages();
    const merchantScheduledCount = allMessages.filter(
      (m) => m.status === "scheduled" && eventIds.has(m.recovery_event_id)
    ).length;
    const billing = evaluateMerchantBilling(auth.merchant);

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
