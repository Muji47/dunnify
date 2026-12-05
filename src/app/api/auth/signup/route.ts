import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { db } from "@/lib/db";
import { cookies } from "next/headers";
import { sanitizeMerchantForClient } from "@/lib/auth";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { email, password, name, companyName, planTier } = body;

    if (!email || !password || !name) {
      return NextResponse.json(
        { error: "Email, password, and founder name are required" },
        { status: 400 }
      );
    }

    const allowedTiers = ["starter", "growth", "scale"] as const;
    const safeTier = allowedTiers.includes(planTier) ? planTier : "growth";

    const supabase = await createClient();
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: {
          name,
          company_name: companyName || `${name}'s Company`,
          plan_tier: safeTier,
        },
      },
    });

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }

    // Provision dedicated multi-tenant merchant record in database
    const merchant = await db.createMerchant({
      id: data.user?.id,
      email,
      name,
      company_name: companyName || `${name}'s Company`,
      plan_tier: safeTier,
    });

    // Clear demo cookie if a real Supabase session was issued
    const cookieStore = await cookies();
    if (data.session) {
      cookieStore.delete("dunnify_demo_session");
    }

    return NextResponse.json({
      success: true,
      requiresEmailConfirmation: !data.session,
      user: data.user,
      merchant: sanitizeMerchantForClient(merchant, false),
      session: data.session,
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || "Signup failed" },
      { status: 500 }
    );
  }
}
