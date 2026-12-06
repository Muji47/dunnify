import { NextRequest, NextResponse } from "next/server";
import {
  getAuthenticatedMerchant,
  unauthorizedResponse,
  demoReadOnlyResponse,
} from "@/lib/auth";
import { createPolarCheckoutSession, PlanTier } from "@/lib/polar";

export async function POST(req: NextRequest) {
  try {
    const auth = await getAuthenticatedMerchant();
    if (!auth.authenticated || !auth.merchant) {
      return unauthorizedResponse("Please sign in to upgrade your plan.");
    }

    if (auth.isDemo) {
      return demoReadOnlyResponse(
        "Billing checkout is disabled in Demo mode. Sign up for a free account to start your 14-day trial and subscribe."
      );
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
      { error: "Unable to initialize billing checkout right now. Please try again shortly." },
      { status: 500 }
    );
  }
}
