import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { initiateDunningSequence } from "@/lib/scheduler";
import {
  getAuthenticatedMerchant,
  unauthorizedResponse,
  demoReadOnlyResponse,
} from "@/lib/auth";
import { DEV_TOOLS_ENABLED } from "@/lib/dev-tools";

export async function POST(req: NextRequest) {
  // Mock Stripe declines are a QA tool: closed unless dev tools are explicitly enabled.
  if (!DEV_TOOLS_ENABLED) {
    return NextResponse.json({ error: "Not found." }, { status: 404 });
  }

  try {
    const auth = await getAuthenticatedMerchant();
    if (!auth.authenticated || !auth.merchant) {
      return unauthorizedResponse();
    }

    if (auth.isDemo) {
      return demoReadOnlyResponse(
        "Demo mode is read-only and cannot trigger live database writes or outbound messages. Create a free account to run live tests."
      );
    }

    let body: any;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
    }

    const {
      customerName,
      customerEmail,
      customerPhone,
      amount,
      planName,
      failureReason,
    } = body || {};

    const parsedAmount = amount === undefined || amount === null ? 249.0 : Number(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0 || parsedAmount > 1_000_000) {
      return NextResponse.json(
        { error: "Amount must be a positive number between 0.01 and 1,000,000." },
        { status: 400 }
      );
    }

    const randomSuffix = crypto.randomBytes(6).toString("hex");
    const invoiceId = `in_test_${randomSuffix}`;
    const customerId = `cus_test_${randomSuffix}`;

    const sequenceResult = await initiateDunningSequence({
      merchantId: auth.merchant.id,
      stripeInvoiceId: invoiceId,
      stripeCustomerId: customerId,
      customerName: typeof customerName === "string" && customerName.trim() ? customerName.trim().slice(0, 120) : "Alex Sterling",
      customerEmail: typeof customerEmail === "string" && customerEmail.trim() ? customerEmail.trim().slice(0, 160) : "alex@sterlinggrowth.io",
      customerPhone: typeof customerPhone === "string" && customerPhone.trim() ? customerPhone.trim().slice(0, 32) : undefined,
      amount: parsedAmount,
      currency: "USD",
      planName: typeof planName === "string" && planName.trim() ? planName.trim().slice(0, 120) : "SaaS Growth Monthly",
      failureReason: typeof failureReason === "string" && failureReason.trim() ? failureReason.trim().slice(0, 160) : "Card expired / soft decline",
      hostedInvoiceUrl: `https://pay.stripe.com/invoice/${invoiceId}`,
    });

    return NextResponse.json({
      success: true,
      event: sequenceResult.recoveryEvent,
      channelUsed: sequenceResult.channelUsed,
      stage1Dispatched: sequenceResult.stage1Dispatched,
      stagesScheduled: sequenceResult.stagesScheduled,
      dispatchResult: sequenceResult.dispatchResult,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
