import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { getDunningMessageCopy } from "@/lib/whatsapp";

const ALLOWED_CURRENCIES = new Set(["USD", "EUR", "GBP", "CAD", "AUD"]);

/**
 * Pure marketing sandbox simulation endpoint for the landing page interactive demo.
 * SECURITY: Never invokes live Meta WhatsApp Cloud API, never writes to production DB,
 * and strictly validates all inputs.
 */
export async function POST(req: NextRequest) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const rawName = typeof body?.customerName === "string" ? body.customerName.trim() : "";
  const customerName = rawName ? rawName.slice(0, 80) : "Sarah Jenkins";

  const parsedAmount =
    body?.amount === undefined || body?.amount === null ? 249 : Number(body.amount);
  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0 || parsedAmount > 100_000) {
    return NextResponse.json(
      { error: "Amount must be a positive number between 0.01 and 100,000." },
      { status: 400 }
    );
  }

  const rawCurrency =
    typeof body?.currency === "string" ? body.currency.trim().toUpperCase() : "USD";
  if (!ALLOWED_CURRENCIES.has(rawCurrency)) {
    return NextResponse.json(
      { error: "Unsupported currency code. Allowed: USD, EUR, GBP, CAD, AUD." },
      { status: 400 }
    );
  }

  const rawPlan = typeof body?.planName === "string" ? body.planName.trim() : "";
  const planName = rawPlan ? rawPlan.slice(0, 80) : "SaaS Pro Monthly";

  const rawPhone = typeof body?.phone === "string" ? body.phone.trim() : "";
  const customerPhone = rawPhone ? rawPhone.slice(0, 32) : "+1 (555) 438-9201";

  const suffix = crypto.randomBytes(6).toString("hex");
  const invoiceId = `in_sim_${suffix}`;
  const payToken = `tok_demo_${suffix}`;
  const appUrl = (process.env.NEXT_PUBLIC_APP_URL || "https://dunnify.vercel.app").replace(/\/$/, "");
  const actionUrl = `${appUrl}/pay/${payToken}`;

  const formattedAmount = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: rawCurrency,
  }).format(parsedAmount);

  const mockPayload = {
    invoiceId,
    customerId: `cus_sim_${suffix}`,
    customerName,
    customerEmail: "demo.subscriber@example.com",
    customerPhone,
    amount: parsedAmount,
    currency: rawCurrency,
    hostedInvoiceUrl: actionUrl,
    pay_token: payToken,
    attemptCount: 1,
    failureReason: "Card expired / Soft decline",
  };

  const dispatchResult = {
    success: true,
    messageId: `wamid.sim_${Date.now()}_stage1`,
    mode: "sandbox_simulation" as const,
    recipient: customerPhone,
    body: getDunningMessageCopy(1, customerName, formattedAmount, planName, actionUrl),
    actionUrl,
    stage: 1 as const,
  };

  return NextResponse.json({
    success: true,
    event: "invoice.payment_failed",
    payload: mockPayload,
    dispatchResult,
    planName,
    timestamp: new Date().toISOString(),
  });
}
