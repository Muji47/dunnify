import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { triggerCircuitBreaker } from "@/lib/scheduler";

const EXPLICIT_TEST_INVOICE_REGEX = /^in_(test|sim|demo)_/;
const EXPLICIT_DEMO_TOKEN_REGEX = /^tok_(demo|sarah)_[a-zA-Z0-9_-]{3,48}$/;

function maskEmail(email?: string | null): string | undefined {
  if (!email || !email.includes("@")) return undefined;
  const [local, domain] = email.split("@");
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}•••@${domain}`;
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  const { token } = await params;
  let event = await db.getRecoveryEventByToken(token);

  // Only allow explicit marketing preview tokens (never arbitrary substrings)
  if (!event) {
    if (EXPLICIT_DEMO_TOKEN_REGEX.test(token)) {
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

  const merchant = event.merchant_id
    ? await db.getMerchantByIdOrNull(event.merchant_id)
    : null;

  // Return only public checkout fields (omit raw phone/email and internal secrets)
  return NextResponse.json({
    event: {
      id: event.id,
      stripe_invoice_id: event.stripe_invoice_id,
      customer_name: event.customer_name,
      customer_email_masked: maskEmail(event.customer_email),
      amount: event.amount,
      currency: event.currency,
      status: event.status,
      failure_reason: event.failure_reason,
      hosted_invoice_url: event.hosted_invoice_url,
      pay_token: event.pay_token,
      plan_name: event.plan_name,
      recovered_at: event.recovered_at,
      is_test_invoice: EXPLICIT_TEST_INVOICE_REGEX.test(event.stripe_invoice_id),
    },
    merchant: {
      name: merchant?.name || "Dunnify Partner",
      company_name: merchant?.company_name || "SaaS Partner",
    },
  });
}

// Settle / Clear payment (ONLY allowed for explicit test/sim/demo invoices; all real Stripe invoices require signed webhook)
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  const { token } = await params;
  const event = await db.getRecoveryEventByToken(token);

  if (!event) {
    if (EXPLICIT_DEMO_TOKEN_REGEX.test(token)) {
      return NextResponse.json({
        success: true,
        message: "Demo payment cleared successfully!",
        recoveredAmount: 249.0,
        status: "RECOVERED",
      });
    }
    return NextResponse.json({ error: "Invoice not found or expired" }, { status: 404 });
  }

  // SECURITY: Strict allowlist — ONLY explicit test/sim/demo invoice IDs may be settled via this endpoint.
  // All real Stripe invoices MUST be paid via Stripe Checkout and confirmed by signed invoice.payment_succeeded webhook.
  if (!EXPLICIT_TEST_INVOICE_REGEX.test(event.stripe_invoice_id)) {
    return NextResponse.json(
      {
        error:
          "Direct settlement is disabled for live Stripe invoices. Please complete payment via Stripe Checkout.",
        hostedInvoiceUrl: event.hosted_invoice_url,
      },
      { status: 403 }
    );
  }

  // Idempotent short-circuit if already recovered
  if (event.status === "RECOVERED") {
    return NextResponse.json({
      success: true,
      alreadyRecovered: true,
      message: "Invoice has already been settled.",
      recoveredAmount: event.amount,
      status: "RECOVERED",
    });
  }

  const result = await triggerCircuitBreaker(
    event.stripe_invoice_id,
    event.amount,
    event.merchant_id,
    "card"
  );

  return NextResponse.json({
    success: true,
    message: "Test payment processed and recovered!",
    recoveredAmount: event.amount,
    status: "RECOVERED",
    circuitBreaker: result,
  });
}
