import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
import { db } from "@/lib/db";
import {
  getAuthenticatedMerchant,
  isMaskedSecret,
  unauthorizedResponse,
  demoReadOnlyResponse,
} from "@/lib/auth";

export async function POST(req: NextRequest) {
  try {
    const auth = await getAuthenticatedMerchant();
    if (!auth.authenticated || !auth.merchant) {
      return unauthorizedResponse();
    }

    const body = await req.json().catch(() => ({}));
    const merchant = auth.merchant;

    if (auth.isDemo) {
      return demoReadOnlyResponse(
        "Demo mode is read-only. Create a free account to test and connect your live Stripe keys."
      );
    }

    // If user didn't edit the masked field, test their already-stored merchant key
    const submittedKey =
      typeof body.stripeRestrictedKey === "string" && !isMaskedSecret(body.stripeRestrictedKey)
        ? body.stripeRestrictedKey.trim()
        : "";

    const restrictedKey = submittedKey || merchant.stripe_restricted_key || "";

    if (!restrictedKey) {
      return NextResponse.json(
        {
          success: false,
          error: "Please provide a Stripe Restricted Key (rk_live_... or rk_test_...)",
        },
        { status: 400 }
      );
    }

    // Support simulated sandbox testing key
    if (restrictedKey === "rk_test_dunnify_demo" || restrictedKey.startsWith("rk_mock_")) {
      return NextResponse.json({
        success: true,
        status: "connected",
        mode: "test",
        message: "Stripe connection verified successfully (Sandbox Simulation Mode).",
        verifiedAt: new Date().toISOString(),
      });
    }

    // Live Stripe API Verification
    try {
      const stripe = new Stripe(restrictedKey, {
        apiVersion: "2025-02-24.acacia" as any,
      });

      const invoiceTest = await stripe.invoices.list({ limit: 1 });
      const isLiveMode = restrictedKey.startsWith("rk_live_") || restrictedKey.startsWith("sk_live_");

      if (body.saveKey && !auth.isDemo) {
        const updates: any = { stripe_restricted_key: restrictedKey };
        if (
          typeof body.stripeWebhookSecret === "string" &&
          body.stripeWebhookSecret.trim() &&
          !isMaskedSecret(body.stripeWebhookSecret)
        ) {
          updates.stripe_webhook_secret = body.stripeWebhookSecret.trim();
        }
        await db.updateMerchantSettings(merchant.id, updates);
      }

      return NextResponse.json({
        success: true,
        status: "connected",
        mode: isLiveMode ? "live" : "test",
        message: `Stripe connection verified successfully! Read access confirmed for ${isLiveMode ? "Production (Live)" : "Sandbox (Test)"}.`,
        sampleInvoiceCount: invoiceTest.data.length,
        verifiedAt: new Date().toISOString(),
      });
    } catch (stripeErr: any) {
      return NextResponse.json(
        {
          success: false,
          error: stripeErr.message || "Failed to authenticate with Stripe using provided key.",
          code: stripeErr.code,
        },
        { status: 400 }
      );
    }
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
