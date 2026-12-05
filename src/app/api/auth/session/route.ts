import { NextResponse } from "next/server";
import {
  getAuthenticatedMerchant,
  sanitizeMerchantForClient,
} from "@/lib/auth";

export async function GET() {
  try {
    const auth = await getAuthenticatedMerchant();

    if (auth.authenticated && auth.merchant) {
      return NextResponse.json({
        authenticated: true,
        user: auth.user,
        merchant: sanitizeMerchantForClient(auth.merchant, auth.isDemo),
        isDemo: auth.isDemo,
      });
    }

    return NextResponse.json({
      authenticated: false,
      user: null,
      merchant: null,
      isDemo: false,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
