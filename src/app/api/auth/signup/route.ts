import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { db } from "@/lib/db";
import { cookies } from "next/headers";
import { sanitizeMerchantForClient } from "@/lib/auth";

export async function POST(req: NextRequest) {
  try {
    let body: any;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }
    const { email, password, name, companyName, planTier } = body || {};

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

    // Prevent duplicate/already-registered email signup from overwriting existing merchant record
    const isDuplicateEmail =
      Array.isArray(data.user?.identities) && data.user.identities.length === 0;
    if (isDuplicateEmail) {
      return NextResponse.json(
        { error: "An account with this email already exists. Please sign in instead." },
        { status: 409 }
      );
    }

    // Provision dedicated multi-tenant merchant record (never overwrites existing email)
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
      user: data.user ? { id: data.user.id, email: data.user.email } : null,
      merchant: sanitizeMerchantForClient(merchant, false),
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || "Signup failed" },
      { status: 500 }
    );
  }
}
