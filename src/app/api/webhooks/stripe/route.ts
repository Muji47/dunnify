import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
import { stripe as defaultStripe, parseFailedInvoice } from "@/lib/stripe";
import { initiateDunningSequence, triggerCircuitBreaker } from "@/lib/scheduler";
import { db } from "@/lib/db";

export async function POST(req: NextRequest) {
  try {
    const body = await req.text();
    const signature = req.headers.get("stripe-signature");

    // Multi-tenant merchant lookup via ?merchant_id=... (from 60-Second Stripe Setup Wizard)
    const { searchParams } = new URL(req.url);
    const merchantIdParam = searchParams.get("merchant_id") || undefined;
    const merchant = await db.getMerchant(
      merchantIdParam && merchantIdParam !== "default" ? merchantIdParam : undefined
    );

    const webhookSecret =
      merchant?.stripe_webhook_secret || process.env.STRIPE_WEBHOOK_SECRET;
    const stripeApiKey =
      merchant?.stripe_restricted_key || process.env.STRIPE_SECRET_KEY;
    const stripeClient = stripeApiKey
      ? new Stripe(stripeApiKey, { apiVersion: "2025-02-24.acacia" as any })
      : defaultStripe;

    let event: any;

    // STRICT SECURITY: When a webhook signing secret is configured (always true in production),
    // require and cryptographically verify the stripe-signature header. Never accept unsigned JSON.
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
      // Local dev only (when no STRIPE_WEBHOOK_SECRET is configured)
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

        // If Stripe invoice omitted phone number, enrich directly from Stripe Customer API
        if (
          !payload.customerPhone &&
          stripeClient &&
          payload.customerId &&
          payload.customerId.startsWith("cus_")
        ) {
          try {
            const customer = await stripeClient.customers.retrieve(payload.customerId);
            if (!("deleted" in customer && customer.deleted)) {
              if (customer.phone) payload.customerPhone = customer.phone;
              if ((!payload.customerName || payload.customerName === "Valued Customer") && customer.name) {
                payload.customerName = customer.name;
              }
              if ((!payload.customerEmail || payload.customerEmail === "customer@example.com") && customer.email) {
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

        console.log(
          `[Dunnify Alert] Payment failed for ${payload.customerName} (${payload.customerEmail}): ${payload.amount} ${payload.currency}`
        );

        const sequenceResult = await initiateDunningSequence({
          merchantId: merchant?.id,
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
        const amount = invoice.amount_paid
          ? invoice.amount_paid / 100
          : invoice.amount_due
          ? invoice.amount_due / 100
          : undefined;

        console.log(
          `[Dunnify Success] Payment succeeded for invoice ${invoice.id}: +$${amount || 0} RECOVERED!`
        );

        const circuitBreakerResult = await triggerCircuitBreaker(invoice.id, amount);

        let savedRecord = await db.getRecoveryEventByInvoiceId(invoice.id);
        if (!savedRecord) {
          savedRecord = await db.createRecoveryEvent({
            merchant_id: merchant?.id,
            stripe_invoice_id: invoice.id,
            stripe_customer_id:
              typeof invoice.customer === "string"
                ? invoice.customer
                : invoice.customer?.id || "cus_default",
            customer_name: invoice.customer_name || "Stripe Subscriber",
            customer_email: invoice.customer_email || "billing@example.com",
            customer_phone: invoice.customer_phone || undefined,
            amount: amount || 149.0,
            currency: (invoice.currency || "USD").toUpperCase(),
            status: "RECOVERED",
            failure_reason: "Resolved",
            attempt_count: 1,
            hosted_invoice_url: invoice.hosted_invoice_url,
            pay_token: `tok_${Math.random().toString(36).substring(2, 10)}`,
            current_stage: 1,
            plan_name: "Monthly Subscription",
            recovered_at: new Date().toISOString(),
          });
        }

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
    console.error("[Dunnify Webhook Error]:", error);
    return NextResponse.json(
      { error: "Internal Server Error", message: error.message },
      { status: 500 }
    );
  }
}
