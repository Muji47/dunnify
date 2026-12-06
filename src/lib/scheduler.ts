import crypto from "crypto";
import { db, DunningStage, RecoveryEvent } from "./db";
import {
  sendWhatsAppDunningMessage,
  calculateDeliveryTime,
  WhatsAppMessageResult,
} from "./whatsapp";
import { sendEmergencyDunningEmail } from "./email";
import { scheduleDunningMessageWithQStash } from "./qstash";
import { notifySlackPaymentFailed, notifySlackPaymentRecovered } from "./slack";
import { evaluateMerchantBilling } from "./polar";

export interface ScheduleSequenceParams {
  merchantId?: string;
  stripeInvoiceId: string;
  stripeCustomerId: string;
  customerName: string;
  customerEmail: string;
  customerPhone?: string;
  amount: number;
  currency: string;
  failureReason?: string;
  hostedInvoiceUrl?: string;
  planName?: string;
}

export interface ScheduledSequenceResult {
  recoveryEvent: RecoveryEvent;
  stage1Dispatched: boolean;
  channelUsed: "whatsapp" | "email";
  dispatchResult: any;
  stagesScheduled: number;
}

/**
 * Initiates the 3-Stage Dunning Sequence (Day 0, Day 2, Day 4).
 * Handles quiet hours check, missing phone fallback, and idempotent duplicate prevention.
 */
export async function initiateDunningSequence(
  params: ScheduleSequenceParams
): Promise<ScheduledSequenceResult> {
  // 1. Idempotency Check: Don't schedule duplicate events for the same Stripe invoice
  const existingEvent = await db.getRecoveryEventByInvoiceId(params.stripeInvoiceId);
  if (existingEvent) {
    console.log(
      `[Dunnify Scheduler] Idempotent: Invoice ${params.stripeInvoiceId} already tracked (${existingEvent.status}).`
    );
    const messages = await db.getDunningMessagesForEvent(existingEvent.id);
    return {
      recoveryEvent: existingEvent,
      stage1Dispatched: messages.some((m) => m.stage === 1 && m.status !== "scheduled"),
      channelUsed: existingEvent.customer_phone ? "whatsapp" : "email",
      dispatchResult: { idempotent: true, eventId: existingEvent.id },
      stagesScheduled: messages.length,
    };
  }

  const merchant = await db.getMerchant(params.merchantId);
  const payToken = `tok_${crypto.randomBytes(18).toString("base64url")}`;
  const appUrl = (process.env.NEXT_PUBLIC_APP_URL || "https://dunnify.vercel.app").replace(/\/$/, "");
  const actionUrl = `${appUrl}/pay/${payToken}`;

  const isOptedOut = params.customerPhone
    ? await db.isCustomerOptedOut(params.customerPhone, merchant.id)
    : false;
  const hasPhone = Boolean(params.customerPhone && params.customerPhone.trim().length > 5 && !isOptedOut);

  // 2. Atomically create the Recovery Event (eliminates parallel duplicate webhook race conditions)
  const { event: recoveryEvent, created } = await db.createRecoveryEventIfNotExists({
    merchant_id: merchant.id,
    stripe_invoice_id: params.stripeInvoiceId,
    stripe_customer_id: params.stripeCustomerId,
    customer_name: params.customerName,
    customer_email: params.customerEmail,
    customer_phone: params.customerPhone,
    whatsapp_opted_out: isOptedOut,
    amount: params.amount,
    currency: params.currency.toUpperCase(),
    status: isOptedOut ? "OPTED_OUT" : (hasPhone ? "PENDING" : "PHONE_MISSING"),
    failure_reason: params.failureReason || "Card declined / Soft decline",
    attempt_count: 1,
    hosted_invoice_url: params.hostedInvoiceUrl,
    pay_token: payToken,
    current_stage: 1,
    plan_name: params.planName || "Monthly Subscription",
  });

  if (!created) {
    console.log(
      `[Dunnify Scheduler] Atomic idempotency: Invoice ${params.stripeInvoiceId} already tracked (${recoveryEvent.status}).`
    );
    const messages = await db.getDunningMessagesForEvent(recoveryEvent.id);
    return {
      recoveryEvent,
      stage1Dispatched: messages.some((m) => m.stage === 1 && m.status !== "scheduled"),
      channelUsed: recoveryEvent.customer_phone ? "whatsapp" : "email",
      dispatchResult: { idempotent: true, eventId: recoveryEvent.id },
      stagesScheduled: messages.length,
    };
  }

  // Billing Gate: Pause automated outbound WhatsApp/Email dispatches if merchant trial/plan expired or monthly limit reached
  const monthlyRecovered = await db.getMonthlyRecoveredVolume(merchant.id);
  const billingState = evaluateMerchantBilling(merchant, monthlyRecovered);
  if (!billingState.canRunAutomation) {
    console.warn(
      `[Dunnify Billing Gate] Merchant ${merchant.email} subscription is ${billingState.status}. Event recorded, outbound automation paused until plan upgrade.`
    );
    return {
      recoveryEvent,
      stage1Dispatched: false,
      channelUsed: hasPhone ? "whatsapp" : "email",
      dispatchResult: {
        paused: true,
        reason: "subscription_inactive",
        subscriptionStatus: billingState.status,
      },
      stagesScheduled: 0,
    };
  }

  // Edge Case 1: Missing Customer Phone Number or Opted-out -> Fallback to emergency email dunning
  if (!hasPhone) {
    console.warn(
      `[Dunnify Guard] ${isOptedOut ? "Customer opted out of WhatsApp" : "Phone missing"} for ${params.customerName}. Executing emergency email dunning fallback.`
    );

    // Prefer Stripe's official hosted invoice URL directly in emails so customers
    // see https://invoice.stripe.com/... instead of vercel.app
    const emailPayUrl = params.hostedInvoiceUrl || actionUrl;

    const emailResult = await sendEmergencyDunningEmail({
      to: params.customerEmail,
      customerName: params.customerName,
      amount: params.amount,
      currency: params.currency,
      planName: recoveryEvent.plan_name,
      payUrl: emailPayUrl,
      invoiceId: params.stripeInvoiceId,
      reason: params.failureReason,
      replyTo: merchant.email,
    });

    await db.createDunningMessage({
      recovery_event_id: recoveryEvent.id,
      stage: 1,
      channel: "email",
      recipient: params.customerEmail,
      status: emailResult.success ? "delivered" : "failed",
      message_id: emailResult.messageId,
      scheduled_for: new Date().toISOString(),
      sent_at: emailResult.success ? new Date().toISOString() : undefined,
      body: emailResult.subject,
      action_url: emailPayUrl,
      error_message: emailResult.error,
    });

    return {
      recoveryEvent,
      stage1Dispatched: emailResult.success,
      channelUsed: "email",
      dispatchResult: emailResult,
      stagesScheduled: 1,
    };
  }

  // 3. Compute Quiet Hours compliance for Stage 1
  const now = new Date();
  const stage1Delivery = calculateDeliveryTime(
    merchant.quiet_hours_enabled,
    merchant.quiet_hours_start,
    merchant.quiet_hours_end,
    now
  );

  let stage1DispatchResult: WhatsAppMessageResult | null = null;
  let stage1Status: "delivered" | "scheduled" = "scheduled";
  let stage1SentAt: string | undefined = undefined;

  // If not currently in quiet hours, dispatch Stage 1 immediately (<60s)
  if (!stage1Delivery.isQuietHours) {
    stage1DispatchResult = await sendWhatsAppDunningMessage({
      recipientPhone: params.customerPhone!,
      customerName: params.customerName,
      amount: params.amount,
      currency: params.currency,
      planName: recoveryEvent.plan_name,
      actionUrl,
      stage: 1,
      invoiceId: params.stripeInvoiceId,
      merchantId: merchant.id,
    });

    stage1Status = stage1DispatchResult.success ? "delivered" : ("failed" as any);
    stage1SentAt = stage1DispatchResult.success ? new Date().toISOString() : undefined;
  }

  // Record Stage 1
  const msg1 = await db.createDunningMessage({
    recovery_event_id: recoveryEvent.id,
    stage: 1,
    channel: "whatsapp",
    recipient: params.customerPhone!,
    status: stage1Status,
    message_id: stage1DispatchResult?.messageId,
    scheduled_for: stage1Delivery.scheduledTime.toISOString(),
    sent_at: stage1SentAt,
    body: stage1DispatchResult?.body || `Stage 1 WhatsApp alert queued for ${stage1Delivery.scheduledTime.toISOString()}`,
    action_url: actionUrl,
    error_message: stage1DispatchResult?.error,
  });

  // 4. Schedule Stage 2: Gentle Reminder (Day 2 / +48h)
  const day2Base = new Date(now.getTime() + 48 * 3600 * 1000);
  const stage2Delivery = calculateDeliveryTime(
    merchant.quiet_hours_enabled,
    merchant.quiet_hours_start,
    merchant.quiet_hours_end,
    day2Base
  );

  const msg2 = await db.createDunningMessage({
    recovery_event_id: recoveryEvent.id,
    stage: 2,
    channel: "whatsapp",
    recipient: params.customerPhone!,
    status: "scheduled",
    scheduled_for: stage2Delivery.scheduledTime.toISOString(),
    body: `Hi ${params.customerName}, quick reminder: We're holding your ${recoveryEvent.plan_name} subscription active. Please update payment.`,
    action_url: actionUrl,
  });

  // 5. Schedule Stage 3: Final Urgent Notice (Day 4 / +96h)
  const day4Base = new Date(now.getTime() + 96 * 3600 * 1000);
  const stage3Delivery = calculateDeliveryTime(
    merchant.quiet_hours_enabled,
    merchant.quiet_hours_start,
    merchant.quiet_hours_end,
    day4Base
  );

  const msg3 = await db.createDunningMessage({
    recovery_event_id: recoveryEvent.id,
    stage: 3,
    channel: "whatsapp",
    recipient: params.customerPhone!,
    status: "scheduled",
    scheduled_for: stage3Delivery.scheduledTime.toISOString(),
    body: `FINAL NOTICE: Hi ${params.customerName}, your ${recoveryEvent.plan_name} subscription will cancel in 24 hours. Tap to settle.`,
    action_url: actionUrl,
  });

  // Schedule delayed serverless jobs in Upstash QStash queue (including Stage 1 if deferred by quiet hours)
  const qstashJobs: Promise<any>[] = [
    scheduleDunningMessageWithQStash({
      eventId: recoveryEvent.id,
      stage: 2,
      scheduledFor: stage2Delivery.scheduledTime,
      dunningMessageId: msg2.id,
    }),
    scheduleDunningMessageWithQStash({
      eventId: recoveryEvent.id,
      stage: 3,
      scheduledFor: stage3Delivery.scheduledTime,
      dunningMessageId: msg3.id,
    }),
  ];

  if (stage1Delivery.isQuietHours) {
    qstashJobs.unshift(
      scheduleDunningMessageWithQStash({
        eventId: recoveryEvent.id,
        stage: 1,
        scheduledFor: stage1Delivery.scheduledTime,
        dunningMessageId: msg1.id,
      })
    );
  }

  await Promise.all(qstashJobs);

  // Fire real-time alert into merchant's Slack (awaited so Vercel serverless does not drop it)
  await notifySlackPaymentFailed({
    amount: params.amount,
    currency: params.currency,
    customerName: params.customerName,
    customerEmail: params.customerEmail,
    planName: recoveryEvent.plan_name,
    failureReason: recoveryEvent.failure_reason,
    channelUsed: "whatsapp",
    stage: 1,
    payToken,
    merchantId: merchant.id,
  }).catch(() => {});

  return {
    recoveryEvent,
    stage1Dispatched: stage1Status === "delivered",
    channelUsed: "whatsapp",
    dispatchResult: stage1DispatchResult,
    stagesScheduled: 3,
  };
}

/**
 * The Circuit Breaker:
 * Automatically called when Stripe fires `invoice.payment_succeeded`.
 * Cancels all remaining scheduled reminders (Stage 2, Stage 3).
 */
export async function triggerCircuitBreaker(
  stripeInvoiceId: string,
  recoveredAmount?: number,
  merchantId?: string,
  paymentMethod?: string
) {
  const event = await db.getRecoveryEventByInvoiceId(stripeInvoiceId, merchantId);
  if (!event) {
    console.warn(`[Circuit Breaker] No recovery event found for invoice ${stripeInvoiceId}`);
    return { success: false, reason: "event_not_found" };
  }

  // Idempotent short-circuit: do not re-fire Slack alerts on already-recovered invoices
  if (event.status === "RECOVERED") {
    return {
      success: true,
      alreadyRecovered: true,
      cancelledMessagesCount: 0,
      recoveryEvent: event,
    };
  }

  // Cancel any scheduled messages
  const cancelledCount = await db.cancelPendingDunningMessages(event.id);

  // Update recovery event to RECOVERED
  const updatedEvent = await db.updateRecoveryEvent(event.id, {
    status: "RECOVERED",
    recovered_at: new Date().toISOString(),
    amount: recoveredAmount !== undefined ? recoveredAmount : event.amount,
  });

  console.log(
    `[Circuit Breaker Activated] Invoice ${stripeInvoiceId} RECOVERED! Cancelled ${cancelledCount} pending dunning message(s).`
  );

  // Fire real-time celebration to merchant's Slack channel (awaited for Vercel serverless)
  await notifySlackPaymentRecovered({
    amount: recoveredAmount !== undefined ? recoveredAmount : event.amount,
    currency: event.currency,
    customerName: event.customer_name,
    customerEmail: event.customer_email,
    planName: event.plan_name,
    paymentMethod: paymentMethod || "card",
    payToken: event.pay_token,
    merchantId: event.merchant_id,
    recoveredAt: new Date().toISOString(),
  }).catch(() => {});

  return {
    success: true,
    cancelledMessagesCount: cancelledCount,
    recoveryEvent: updatedEvent,
  };
}

/**
 * Processes scheduled messages that are due for delivery using an indexed SQL query.
 */
export async function processDueScheduledMessages(merchantId?: string): Promise<{
  processedCount: number;
  results: any[];
}> {
  const dueMessages = await db.listDueScheduledMessages(new Date().toISOString());
  const results: any[] = [];

  for (const msg of dueMessages) {
    const event = await db.getRecoveryEventById(msg.recovery_event_id);
    if (!event) {
      await db.updateDunningMessage(msg.id, { status: "cancelled" });
      continue;
    }

    // Fail-closed multi-tenant isolation
    if (merchantId && (!event.merchant_id || event.merchant_id !== merchantId)) {
      continue;
    }

    if (event.status === "RECOVERED" || event.whatsapp_opted_out) {
      await db.updateDunningMessage(msg.id, { status: "cancelled" });
      continue;
    }

    // Enforce merchant billing gate on Stage 2 / Stage 3 dispatches
    if (event.merchant_id) {
      const merchant = await db.getMerchantByIdOrNull(event.merchant_id);
      if (merchant) {
        const monthlyRecovered = await db.getMonthlyRecoveredVolume(merchant.id);
        const billing = evaluateMerchantBilling(merchant, monthlyRecovered);
        if (!billing.canRunAutomation) {
          console.warn(
            `[Dunnify Billing Gate] Skipping scheduled msg ${msg.id} for ${merchant.email} (${billing.status}).`
          );
          continue;
        }
      }
    }

    if (msg.channel === "whatsapp" && event.customer_phone) {
      const dispatchResult = await sendWhatsAppDunningMessage({
        recipientPhone: event.customer_phone,
        customerName: event.customer_name,
        amount: event.amount,
        currency: event.currency,
        planName: event.plan_name,
        actionUrl: msg.action_url,
        stage: msg.stage,
        invoiceId: event.stripe_invoice_id,
        merchantId: event.merchant_id,
      });

      const sentStatus = dispatchResult.success ? "delivered" : "failed";
      await db.updateDunningMessage(msg.id, {
        status: sentStatus,
        sent_at: dispatchResult.success ? new Date().toISOString() : undefined,
        message_id: dispatchResult.messageId,
        error_message: dispatchResult.error,
      });

      // Update current stage on the event
      await db.updateRecoveryEvent(event.id, {
        current_stage: msg.stage,
      });

      results.push({ messageId: msg.id, result: dispatchResult });
    }
  }

  return {
    processedCount: results.length,
    results,
  };
}
