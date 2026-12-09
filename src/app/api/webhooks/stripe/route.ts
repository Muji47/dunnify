import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
import { stripe as defaultStripe, parseFailedInvoice } from "@/lib/stripe";
import {
  initiateDunningSequence,
  triggerCircuitBreaker,
  InvoiceOwnershipConflictError,
} from "@/lib/scheduler";
import { db, UUID_REGEX } from "@/lib/db";
import { DEV_TOOLS_ENABLED } from "@/lib/dev-tools";

const DEMO_MERCHANT_ID = "00000000-0000-0000-0000-000000000001";

export async function POST(req: NextRequest) {
  try {
    const body = await req.text();
    const signature = req.headers.get("stripe-signature");

    // Multi-tenant merchant lookup via ?merchant_id=... (strict UUID validation; never falls back to founder merchant)
    const { searchParams } = new URL(req.url);
    const merchantIdParam = searchParams.get("merchant_id")?.trim();

    let merchant = null;
    let webhookSecret: string | undefined;
    let stripeApiKey: string | undefined;

    const isPlatformFallback =
      !merchantIdParam || merchantIdParam === "default" || merchantIdParam === DEMO_MERCHANT_ID;

    // Events without a tenant used to be filed under the public Founder Demo workspace,
    // which anyone can open: real customers' contact details leaked there. Every merchant
    // is given a ?merchant_id=… URL in Settings, so reject the fallback in production.
    if (isPlatformFallback && !DEV_TOOLS_ENABLED) {
      return NextResponse.json(
        {
          error:
            "merchant_id is required. Use the webhook URL shown in your Dunnify Settings (…/api/webhooks/stripe?merchant_id=<your id>).",
        },
        { status: 400 }
      );
    }

    if (!isPlatformFallback) {
      if (!UUID_REGEX.test(merchantIdParam)) {
        return NextResponse.json({ error: "Invalid merchant_id parameter." }, { status: 400 });
      }
      merchant = await db.getMerchantByIdOrNull(merchantIdParam);
      if (!merchant) {
        return NextResponse.json({ error: "Merchant workspace not found." }, { status: 404 });
      }
      // Strict multi-tenant isolation: tenant webhooks MUST verify against their own stored signing secret
      webhookSecret = merchant.stripe_webhook_secret?.trim();
      stripeApiKey = merchant.stripe_restricted_key?.trim();
      if (!webhookSecret) {
        return NextResponse.json(
          { error: "Stripe webhook signing secret is not configured for this merchant workspace." },
          { status: 400 }
        );
      }
    } else {
      // Local/staging only (dev tools enabled): legacy single-tenant fallback for repo scripts.
      merchant = await db.getMerchant();
      webhookSecret = merchant?.stripe_webhook_secret || process.env.STRIPE_WEBHOOK_SECRET;
      stripeApiKey = merchant?.stripe_restricted_key || process.env.STRIPE_SECRET_KEY;
    }

    const stripeClient = stripeApiKey
      ? new Stripe(stripeApiKey, { apiVersion: "2025-02-24.acacia" as any })
      : defaultStripe;

    let event: any;

    if (webhookSecret) {
      if (!signature) {
        console.warn("[Dunnify Webhook] Rejected unsigned request (missing stripe-signature header).");
        return NextResponse.json(
          { error: "Missing stripe-signature header" },
          { status: 401 }
        );
      }

      const verifier = stripeClient || new Stripe("sk_test_verifier_placeholder");
      try {
        event = verifier.webhooks.constructEvent(body, signature, webhookSecret);
        console.log("[Dunnify Webhook] Stripe signature cryptographically verified!");
      } catch (err: any) {
        console.error(`[Dunnify] Webhook signature verification failed: ${err.message}`);
        return NextResponse.json({ error: "Invalid Stripe signature" }, { status: 400 });
      }
    } else if (process.env.NODE_ENV === "production") {
      return NextResponse.json(
        { error: "Stripe webhook signing secret is not configured for this workspace." },
        { status: 500 }
      );
    } else {
      try {
        event = JSON.parse(body);
      } catch {
        return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
      }
    }

    console.log(`[Dunnify Webhook Ingestion] Stripe Event: ${event.type}`);

    switch (event.type) {
      case "invoice.payment_failed": {
        const invoice = event.data?.object || event.invoice || event;
        const payload = parseFailedInvoice(invoice);

        // If Stripe invoice omitted phone/name/email, enrich directly from Stripe Customer API
        if (
          stripeClient &&
          payload.customerId &&
          payload.customerId.startsWith("cus_") &&
          (!payload.customerPhone ||
            payload.customerName === "Stripe Subscriber" ||
            payload.customerEmail.endsWith("@billing.example.com"))
        ) {
          try {
            const customer = await stripeClient.customers.retrieve(payload.customerId);
            if (!("deleted" in customer && customer.deleted)) {
              if (!payload.customerPhone && customer.phone) payload.customerPhone = customer.phone;
              if (
                (!payload.customerName || payload.customerName === "Stripe Subscriber") &&
                customer.name
              ) {
                payload.customerName = customer.name;
              }
              if (
                (!payload.customerEmail || payload.customerEmail.endsWith("@billing.example.com")) &&
                customer.email
              ) {
                payload.customerEmail = customer.email;
              }
            }
          } catch (custErr: any) {
            console.warn(
              `[Dunnify Webhook] Could not enrich customer ${payload.customerId}:`,
              custErr.message
            );
          }
        }

        const sequenceResult = await initiateDunningSequence({
          merchantId: merchant.id,
          stripeInvoiceId: payload.invoiceId,
          stripeCustomerId: payload.customerId,
          customerName: payload.customerName,
          customerEmail: payload.customerEmail,
          customerPhone: payload.customerPhone,
          amount: payload.amount,
          currency: payload.currency,
          failureReason: payload.failureReason,
          hostedInvoiceUrl: payload.hostedInvoiceUrl,
          planName: payload.planName,
        });

        const savedRecord = await db.getRecoveryEventById(sequenceResult.recoveryEvent.id);

        return NextResponse.json({
          status: "processed",
          event: "invoice.payment_failed",
          savedInDatabase: true,
          recoveryEvent: savedRecord || sequenceResult.recoveryEvent,
        });
      }

      case "invoice.payment_succeeded": {
        const invoice = event.data?.object || event.invoice || event;
        const amount =
          typeof invoice.amount_paid === "number"
            ? invoice.amount_paid / 100
            : typeof invoice.amount_due === "number"
            ? invoice.amount_due / 100
            : undefined;

        // Only count as RECOVERED if this invoice was previously tracked as a failed payment for this merchant!
        // Ordinary healthy subscription renewals must NOT inflate Recovered Cash / ARR KPIs.
        const existingEvent = await db.getRecoveryEventByInvoiceId(invoice.id, merchant.id);
        if (!existingEvent) {
          return NextResponse.json({
            status: "ignored_healthy_invoice",
            event: "invoice.payment_succeeded",
            invoiceId: invoice.id,
          });
        }

        const circuitBreakerResult = await triggerCircuitBreaker(
          invoice.id,
          amount,
          merchant.id,
          "card"
        );

        const savedRecord = await db.getRecoveryEventById(existingEvent.id);

        return NextResponse.json({
          status: "processed",
          event: "invoice.payment_succeeded",
          savedInDatabase: true,
          recoveredAmount: amount,
          recoveryEvent: savedRecord,
          circuitBreaker: circuitBreakerResult,
        });
      }

      default:
        return NextResponse.json({ status: "ignored", eventType: event.type });
    }
  } catch (error: any) {
    if (error instanceof InvoiceOwnershipConflictError) {
      // Never echo the other tenant's event back; just refuse.
      return NextResponse.json(
        { error: "This invoice is already tracked by another workspace." },
        { status: 409 }
      );
    }
    console.error("[Dunnify Webhook Error]:", error);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 }
    );
  }
}
