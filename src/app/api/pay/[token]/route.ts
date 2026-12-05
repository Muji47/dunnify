import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { triggerCircuitBreaker } from "@/lib/scheduler";

function isRealStripeHostedInvoice(url?: string | null): boolean {
  return Boolean(url && /^https:\/\/invoice\.stripe\.com\//.test(url));
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  const { token } = await params;
  let event = await db.getRecoveryEventByToken(token);

  // Allow explicit demo tokens for marketing preview
  if (!event) {
    if (token.includes("demo") || token.includes("sim")) {
      event = {
        id: `rec_demo_${token}`,
        stripe_invoice_id: `in_demo_${token}`,
        stripe_customer_id: "cus_demo_user",
        customer_name: "Sarah Jenkins",
        customer_email: "sarah.jenkins@agencyflow.io",
        amount: 249.0,
        currency: "USD",
        status: "PENDING",
        failure_reason: "card_declined (soft_decline)",
        attempt_count: 1,
        hosted_invoice_url: "https://pay.stripe.com/demo",
        pay_token: token,
        current_stage: 1,
        plan_name: "Agency Growth Monthly",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
    } else {
      return NextResponse.json({ error: "Invoice not found or expired" }, { status: 404 });
    }
  }

  const merchant = await db.getMerchant(event.merchant_id);

  // Return only public checkout fields (omit phone number and internal secrets)
  return NextResponse.json({
    event: {
      id: event.id,
      stripe_invoice_id: event.stripe_invoice_id,
      customer_name: event.customer_name,
      amount: event.amount,
      currency: event.currency,
      status: event.status,
      failure_reason: event.failure_reason,
      hosted_invoice_url: event.hosted_invoice_url,
      pay_token: event.pay_token,
      plan_name: event.plan_name,
      recovered_at: event.recovered_at,
    },
    merchant: {
      name: merchant.name,
      company_name: merchant.company_name || "SaaS Partner",
    },
  });
}

// Settle / Clear payment (ONLY allowed for sandbox/simulated invoices; real Stripe invoices require signed webhook)
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  const { token } = await params;
  const event = await db.getRecoveryEventByToken(token);

  if (!event) {
    if (token.includes("demo") || token.includes("sim")) {
      return NextResponse.json({
        success: true,
        message: "Demo payment cleared successfully!",
        recoveredAmount: 249.0,
        status: "RECOVERED",
      });
    }
    return NextResponse.json({ error: "Invoice not found or expired" }, { status: 404 });
  }

  // SECURITY: Prevent payment forgery on real Stripe invoices!
  // Real Stripe invoices MUST be paid on invoice.stripe.com and confirmed via signed invoice.payment_succeeded webhook.
  if (isRealStripeHostedInvoice(event.hosted_invoice_url)) {
    return NextResponse.json(
      {
        error:
          "Direct settlement is disabled for live Stripe invoices. Please complete payment via Stripe Checkout.",
        hostedInvoiceUrl: event.hosted_invoice_url,
      },
      { status: 403 }
    );
  }

  // Simulated/demo test invoice -> trigger circuit breaker & update status to RECOVERED
  const result = await triggerCircuitBreaker(event.stripe_invoice_id, event.amount);

  return NextResponse.json({
    success: true,
    message: "Test payment processed and recovered!",
    recoveredAmount: event.amount,
    status: "RECOVERED",
    circuitBreaker: result,
  });
}
