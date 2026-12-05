import { NextRequest, NextResponse } from "next/server";
import { db, Merchant } from "@/lib/db";
import {
  getAuthenticatedMerchant,
  isMaskedSecret,
  sanitizeMerchantForClient,
  unauthorizedResponse,
  demoReadOnlyResponse,
} from "@/lib/auth";

export async function POST(req: NextRequest) {
  try {
    const auth = await getAuthenticatedMerchant();
    if (!auth.authenticated || !auth.merchant) {
      return unauthorizedResponse();
    }

    if (auth.isDemo) {
      return demoReadOnlyResponse();
    }

    const body = await req.json();

    // Strict field whitelist (prevents mass-assignment of id, email, plan_tier, etc.)
    const safeUpdates: Partial<Merchant> = {};

    if (typeof body.quiet_hours_enabled === "boolean") {
      safeUpdates.quiet_hours_enabled = body.quiet_hours_enabled;
    }
    if (typeof body.quiet_hours_start === "string") {
      safeUpdates.quiet_hours_start = body.quiet_hours_start;
    }
    if (typeof body.quiet_hours_end === "string") {
      safeUpdates.quiet_hours_end = body.quiet_hours_end;
    }
    if (typeof body.company_name === "string" && body.company_name.trim()) {
      safeUpdates.company_name = body.company_name.trim();
    }
    if (typeof body.meta_whatsapp_phone_number_id === "string") {
      safeUpdates.meta_whatsapp_phone_number_id = body.meta_whatsapp_phone_number_id.trim();
    }

    // Only update secret fields if the user entered a fresh non-masked value
    if (typeof body.stripe_webhook_secret === "string" && !isMaskedSecret(body.stripe_webhook_secret)) {
      safeUpdates.stripe_webhook_secret = body.stripe_webhook_secret.trim();
    }
    if (typeof body.stripe_restricted_key === "string" && !isMaskedSecret(body.stripe_restricted_key)) {
      safeUpdates.stripe_restricted_key = body.stripe_restricted_key.trim();
    }
    if (typeof body.meta_whatsapp_token === "string" && !isMaskedSecret(body.meta_whatsapp_token)) {
      safeUpdates.meta_whatsapp_token = body.meta_whatsapp_token.trim();
    }
    if (typeof body.slack_webhook_url === "string" && !isMaskedSecret(body.slack_webhook_url)) {
      safeUpdates.slack_webhook_url = body.slack_webhook_url.trim();
    }

    const updated = await db.updateMerchantSettings(auth.merchant.id, safeUpdates);
    return NextResponse.json({
      success: true,
      merchant: sanitizeMerchantForClient(updated, false),
    });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
