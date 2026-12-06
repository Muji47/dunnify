import { NextRequest, NextResponse } from "next/server";
import { db, Merchant } from "@/lib/db";
import {
  getAuthenticatedMerchant,
  isMaskedSecret,
  sanitizeMerchantForClient,
  unauthorizedResponse,
  demoReadOnlyResponse,
  validateAlertWebhookUrl,
  QUIET_HOURS_REGEX,
  META_PHONE_ID_REGEX,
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

    let body: any;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
    }

    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
    }

    // Strict field whitelist (prevents mass-assignment of id, email, plan_tier, etc.)
    const safeUpdates: Partial<Merchant> = {};

    if (typeof body.quiet_hours_enabled === "boolean") {
      safeUpdates.quiet_hours_enabled = body.quiet_hours_enabled;
    }
    if (typeof body.quiet_hours_start === "string") {
      const val = body.quiet_hours_start.trim();
      if (!QUIET_HOURS_REGEX.test(val)) {
        return NextResponse.json(
          { error: "quiet_hours_start must use valid 24h HH:MM format (e.g. 22:00)." },
          { status: 400 }
        );
      }
      safeUpdates.quiet_hours_start = val;
    }
    if (typeof body.quiet_hours_end === "string") {
      const val = body.quiet_hours_end.trim();
      if (!QUIET_HOURS_REGEX.test(val)) {
        return NextResponse.json(
          { error: "quiet_hours_end must use valid 24h HH:MM format (e.g. 08:00)." },
          { status: 400 }
        );
      }
      safeUpdates.quiet_hours_end = val;
    }
    if (typeof body.company_name === "string" && body.company_name.trim()) {
      safeUpdates.company_name = body.company_name.trim().slice(0, 120);
    }
    if (typeof body.meta_whatsapp_phone_number_id === "string") {
      const phoneId = body.meta_whatsapp_phone_number_id.trim();
      if (phoneId && !META_PHONE_ID_REGEX.test(phoneId)) {
        return NextResponse.json(
          { error: "Meta Phone Number ID must be a 6-20 digit numeric ID." },
          { status: 400 }
        );
      }
      safeUpdates.meta_whatsapp_phone_number_id = phoneId;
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
      const webhookUrl = body.slack_webhook_url.trim();
      if (webhookUrl) {
        const check = validateAlertWebhookUrl(webhookUrl);
        if (!check.valid) {
          return NextResponse.json({ error: check.error }, { status: 400 });
        }
      }
      safeUpdates.slack_webhook_url = webhookUrl;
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
