import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedMerchant, unauthorizedResponse } from "@/lib/auth";
import { createPolarCheckoutSession, PlanTier } from "@/lib/polar";

export async function POST(req: NextRequest) {
  try {
    const auth = await getAuthenticatedMerchant();
    if (!auth.authenticated || !auth.merchant) {
      return unauthorizedResponse("Please sign in to upgrade your plan.");
    }

    const body = await req.json().catch(() => ({}));
    const allowedTiers: PlanTier[] = ["starter", "growth", "scale"];
    const planTier: PlanTier = allowedTiers.includes(body.planTier)
      ? body.planTier
      : auth.merchant.plan_tier || "growth";

    const session = await createPolarCheckoutSession({
      planTier,
      merchantId: auth.merchant.id,
      customerEmail: auth.merchant.email,
      customerName: auth.merchant.name,
    });

    return NextResponse.json({
      success: true,
      planTier,
      checkoutUrl: session.checkoutUrl,
      checkoutId: session.checkoutId,
    });
  } catch (err: any) {
    console.error("[Polar Checkout Error]", err);
    return NextResponse.json(
      { error: err.message || "Failed to initialize checkout" },
      { status: 500 }
    );
  }
}
