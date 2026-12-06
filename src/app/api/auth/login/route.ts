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
    const { email, password, isDemo } = body || {};

    const cookieStore = await cookies();

    // 1-Click Founder Demo Login (strictly read-only for integration secrets)
    if (isDemo) {
      cookieStore.set("dunnify_demo_session", "true", {
        path: "/",
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 60 * 60 * 24 * 7, // 7 days
      });

      const founder = await db.getMerchant("00000000-0000-0000-0000-000000000001");
      return NextResponse.json({
        success: true,
        isDemo: true,
        merchant: sanitizeMerchantForClient(founder, true),
      });
    }

    if (!email || !password) {
      return NextResponse.json(
        { error: "Email and password are required" },
        { status: 400 }
      );
    }

    // Clear any lingering demo cookie when logging in as a real merchant
    cookieStore.delete("dunnify_demo_session");

    const supabase = await createClient();
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 401 });
    }

    // Resolve or provision merchant record strictly for this user
    let merchant = await db.getMerchantByEmail(email);
    if (!merchant && data.user) {
      merchant = await db.createMerchant({
        id: data.user.id,
        email: data.user.email || email,
        name: data.user.user_metadata?.name || email.split("@")[0],
        company_name: data.user.user_metadata?.company_name || "SaaS Company",
        plan_tier: data.user.user_metadata?.plan_tier || "growth",
      });
    }

    return NextResponse.json({
      success: true,
      user: data.user,
      merchant: merchant ? sanitizeMerchantForClient(merchant, false) : null,
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || "Login failed" },
      { status: 500 }
    );
  }
}
