import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  getAuthenticatedMerchant,
  sanitizeMerchantForClient,
  unauthorizedResponse,
} from "@/lib/auth";
import { evaluateMerchantBilling } from "@/lib/polar";
import { DEV_TOOLS_ENABLED } from "@/lib/dev-tools";
import { maskEventForDemo } from "@/lib/demo-mask";

export async function GET() {
  try {
    const auth = await getAuthenticatedMerchant();
    if (!auth.authenticated || !auth.merchant) {
      return unauthorizedResponse();
    }

    const merchantId = auth.merchant.id;
    // Mock-decline test events only show up where dev tools are enabled (local/staging).
    const excludeTestEvents = !DEV_TOOLS_ENABLED;
    const [kpis, rawEvents, monthlyRecovered, merchantScheduledCount] = await Promise.all([
      db.getDashboardKPIs(merchantId, { excludeTestEvents }),
      db.listRecoveryEvents({ merchant_id: merchantId, excludeTestEvents }),
      db.getMonthlyRecoveredVolume(merchantId),
      // Per-merchant count in SQL: no global 100-row cap that other tenants can fill.
      db.countScheduledMessagesForMerchant(merchantId),
    ]);

    const billing = evaluateMerchantBilling(auth.merchant, monthlyRecovered);

    // Mask contact PII when viewing the public Founder Demo workspace
    const events = auth.isDemo ? rawEvents.map(maskEventForDemo) : rawEvents;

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
