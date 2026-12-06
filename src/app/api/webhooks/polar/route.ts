import { NextRequest, NextResponse } from "next/server";
import { db, SubscriptionStatus } from "@/lib/db";
import {
  getPlanConfig,
  PlanTier,
  resolvePlanTierByProductId,
  verifyPolarWebhookSignature,
} from "@/lib/polar";

export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.text();
    const webhookId = req.headers.get("webhook-id");
    const webhookTimestamp = req.headers.get("webhook-timestamp");
    const webhookSignature = req.headers.get("webhook-signature");

    if (!verifyPolarWebhookSignature(rawBody, webhookId, webhookTimestamp, webhookSignature)) {
      console.warn("[Polar Webhook] Rejected invalid Standard Webhooks signature.");
      return NextResponse.json({ error: "Invalid Polar webhook signature" }, { status: 401 });
    }

    let event: any;
    try {
      event = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }

    const eventType: string = event?.type || "";
    const data = event?.data || {};

    console.log(`[Polar Webhook] Verified event: ${eventType}`);

    // Strict merchant lookup: NEVER fall back to Founder Merchant on unknown metadata.merchant_id
    const metadataMerchantId = data.metadata?.merchant_id;
    const customerEmail = data.customer?.email || data.customer_email || data.user?.email;

    let merchant = metadataMerchantId
      ? await db.getMerchantByIdOrNull(metadataMerchantId)
      : null;

    if (!merchant && customerEmail) {
      merchant = await db.getMerchantByEmail(customerEmail);
    }

    if (!merchant) {
      console.warn("[Polar Webhook] No matching Dunnify merchant found for event:", eventType);
      return NextResponse.json({ received: true, matched: false });
    }

    const plans = getPlanConfig();
    const productId = data.product_id || data.product?.id;
    // Always derive plan tier from the verified Polar product_id (never trust caller-supplied metadata)
    const planTier: PlanTier = resolvePlanTierByProductId(productId);
    const planDef = plans[planTier];

    const polarCustomerId = data.customer_id || data.customer?.id || merchant.polar_customer_id;

    switch (eventType) {
      case "subscription.created":
      case "subscription.active":
      case "subscription.updated":
      case "order.paid": {
        let mappedStatus: SubscriptionStatus = "active";
        if (data.status === "past_due" || data.status === "unpaid") {
          mappedStatus = "past_due";
        } else if (data.status === "canceled") {
          mappedStatus = "canceled";
        } else if (data.status === "trialing") {
          mappedStatus = "trialing";
        }

        await db.updateMerchantSettings(merchant.id, {
          plan_tier: planTier,
          subscription_status: mappedStatus,
          polar_customer_id: polarCustomerId,
          polar_subscription_id:
            eventType.startsWith("subscription.")
              ? data.id
              : data.subscription_id || merchant.polar_subscription_id,
          current_period_end: data.current_period_end || merchant.current_period_end,
          monthly_recovery_limit: planDef.monthlyRecoveryLimit,
        });

        console.log(
          `[Polar Webhook] Activated merchant ${merchant.email} -> ${planTier.toUpperCase()} (${mappedStatus})`
        );
        break;
      }

      case "subscription.canceled":
      case "subscription.revoked": {
        await db.updateMerchantSettings(merchant.id, {
          subscription_status: eventType === "subscription.revoked" ? "expired" : "canceled",
          polar_customer_id: polarCustomerId,
        });
        console.log(`[Polar Webhook] Subscription ${eventType} for ${merchant.email}`);
        break;
      }

      default:
        console.log(`[Polar Webhook] Unhandled event type: ${eventType}`);
    }

    return NextResponse.json({ received: true, eventType, merchantId: merchant.id });
  } catch (err: any) {
    console.error("[Polar Webhook Error]", err);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
