import { NextResponse } from "next/server";
import { getAuthenticatedMerchant, unauthorizedResponse } from "@/lib/auth";
import { createPolarCustomerPortalSession } from "@/lib/polar";

export async function POST() {
  try {
    const auth = await getAuthenticatedMerchant();
    if (!auth.authenticated || !auth.merchant) {
      return unauthorizedResponse();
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
    return NextResponse.json(
      { error: err.message || "Unable to open billing portal" },
      { status: 500 }
    );
  }
}
