import { NextResponse } from "next/server";
import {
  getAuthenticatedMerchant,
  unauthorizedResponse,
  demoReadOnlyResponse,
} from "@/lib/auth";
import { createPolarCustomerPortalSession } from "@/lib/polar";

export async function POST() {
  try {
    const auth = await getAuthenticatedMerchant();
    if (!auth.authenticated || !auth.merchant) {
      return unauthorizedResponse();
    }

    if (auth.isDemo) {
      return demoReadOnlyResponse(
        "Billing portal is disabled in Demo mode. Sign up for a free account to manage subscriptions."
      );
    }

    if (!auth.merchant.polar_customer_id) {
      return NextResponse.json(
        {
          error:
            "No active Polar billing account found yet. Choose a plan to start your subscription first.",
        },
        { status: 400 }
      );
    }

    const { portalUrl } = await createPolarCustomerPortalSession(
      auth.merchant.polar_customer_id
    );

    return NextResponse.json({ success: true, portalUrl });
  } catch (err: any) {
    console.error("[Polar Portal Error]", err);
    return NextResponse.json(
      { error: "Unable to open billing portal right now. Please try again shortly." },
      { status: 500 }
    );
  }
}
