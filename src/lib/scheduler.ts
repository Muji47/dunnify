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
 * Thrown when a Stripe invoice ID is already tracked by a different merchant.
 * stripe_invoice_id is globally unique, so this only happens when one tenant replays
 * or forges another tenant's invoice ID. Callers must not reveal the existing event.
 */
export class InvoiceOwnershipConflictError extends Error {
  constructor(invoiceId: string) {
    super(`Invoice ${invoiceId} is already tracked by another workspace.`);
    this.name = "InvoiceOwnershipConflictError";
  }
}

function assertSameMerchant(event: RecoveryEvent, merchantId: string, invoiceId: string) {
  if (event.merchant_id !== merchantId) {
    console.warn(
      `[Dunnify Scheduler] Cross-tenant invoice collision on ${invoiceId}: requested by ${merchantId}, owned by ${event.merchant_id ?? "none"}.`
    );
    throw new InvoiceOwnershipConflictError(invoiceId);
  }
}

/**
 * Initiates the 3-Stage Dunning Sequence (Day 0, Day 2, Day 4).
 * Handles quiet hours check, missing phone fallback, and idempotent duplicate prevention.
 */
export async function initiateDunningSequence(
  params: ScheduleSequenceParams
): Promise<ScheduledSequenceResult> {
  const merchant = await db.getMerchant(params.merchantId);

  // 1. Idempotency Check: Don't schedule duplicate events for the same Stripe invoice.
  // The lookup is global (invoice IDs are unique), so verify the existing event belongs
  // to this merchant before returning it, or another tenant's PII would leak back.
  const existingEvent = await db.getRecoveryEventByInvoiceId(params.stripeInvoiceId);
  if (existingEvent) {
    assertSameMerchant(existingEvent, merchant.id, params.stripeInvoiceId);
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
    // Lost a race with a parallel insert: same ownership rule as the check above.
    assertSameMerchant(recoveryEvent, merchant.id, params.stripeInvoiceId);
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

/** Queue page size, and the most reminders one sweep will dispatch (keeps a run inside serverless time limits). */
const SWEEP_PAGE_SIZE = 200;
const SWEEP_MAX_DISPATCHES = 100;
const SWEEP_MAX_PAGES = 50;

/**
 * Processes scheduled messages that are due for delivery.
 *
 * - Pages through the whole due queue instead of reading only the first 100 rows,
 *   so messages that must stay queued (billing-paused tenants) can't starve everyone else.
 * - With `merchantId`, the query itself is scoped to that tenant.
 * - Each message is claimed atomically before sending, so overlapping sweeps
 *   (cron + QStash + a manual click) never send the same reminder twice.
 * - Merchant billing state is evaluated once per merchant per sweep, not per message.
 */
export async function processDueScheduledMessages(merchantId?: string): Promise<{
  processedCount: number;
  results: any[];
}> {
  const nowIso = new Date().toISOString();
  const results: any[] = [];
  const eventCache = new Map<string, RecoveryEvent | null>();
  const billingOkCache = new Map<string, boolean>();

  const getEvent = async (id: string) => {
    if (!eventCache.has(id)) eventCache.set(id, await db.getRecoveryEventById(id));
    return eventCache.get(id) ?? null;
  };

  const isBillingActive = async (id: string) => {
    if (!billingOkCache.has(id)) {
      const merchant = await db.getMerchantByIdOrNull(id);
      let ok = true;
      if (merchant) {
        const monthlyRecovered = await db.getMonthlyRecoveredVolume(merchant.id);
        const billing = evaluateMerchantBilling(merchant, monthlyRecovered);
        ok = billing.canRunAutomation;
        if (!ok) {
          console.warn(
            `[Dunnify Billing Gate] Holding scheduled reminders for ${merchant.email} (${billing.status}).`
          );
        }
      }
      billingOkCache.set(id, ok);
    }
    return billingOkCache.get(id)!;
  };

  // Rows we leave untouched stay "scheduled" and keep their place in the ordering;
  // rows we claim or close drop out. So the next page starts after the rows we left.
  // Page cap guards against looping on a row whose status update keeps failing.
  let offset = 0;
  for (let pageNo = 0; pageNo < SWEEP_MAX_PAGES && results.length < SWEEP_MAX_DISPATCHES; pageNo++) {
    const page = await db.listDueScheduledMessages(nowIso, {
      merchantId,
      offset,
      limit: SWEEP_PAGE_SIZE,
    });
    if (page.length === 0) break;

    let leftInQueue = 0;
    for (const msg of page) {
      if (results.length >= SWEEP_MAX_DISPATCHES) break;

      const event = await getEvent(msg.recovery_event_id);
      if (!event) {
        await db.updateDunningMessage(msg.id, { status: "cancelled" });
        continue;
      }

      // Fail-closed multi-tenant isolation (defence in depth; the query is already scoped)
      if (merchantId && event.merchant_id !== merchantId) {
        leftInQueue++;
        continue;
      }

      if (event.status === "RECOVERED" || event.whatsapp_opted_out) {
        await db.updateDunningMessage(msg.id, { status: "cancelled" });
        continue;
      }

      // Billing-paused: keep it queued so it resumes after an upgrade, and move on.
      if (event.merchant_id && !(await isBillingActive(event.merchant_id))) {
        leftInQueue++;
        continue;
      }

      // Only WhatsApp reminders are dispatched by the sweep. Anything else would sit
      // in the queue forever, so close it out with a reason instead.
      if (msg.channel !== "whatsapp" || !event.customer_phone) {
        await db.updateDunningMessage(msg.id, {
          status: "failed",
          error_message:
            msg.channel !== "whatsapp"
              ? `Scheduled ${msg.channel} reminders are not dispatched by the sweep.`
              : "Missing customer phone number for WhatsApp dispatch.",
        });
        continue;
      }

      // Atomic claim: if another sweep or a QStash delivery got here first, skip it.
      if (!(await db.claimScheduledMessage(msg.id))) {
        continue;
      }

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

      await db.updateDunningMessage(msg.id, {
        status: dispatchResult.success ? "delivered" : "failed",
        sent_at: dispatchResult.success ? new Date().toISOString() : undefined,
        message_id: dispatchResult.messageId,
        error_message: dispatchResult.error,
      });

      // Advance the event's stage, never move it backwards.
      if (msg.stage > (event.current_stage ?? 1)) {
        await db.updateRecoveryEvent(event.id, { current_stage: msg.stage });
        event.current_stage = msg.stage;
      }

      results.push({ messageId: msg.id, result: dispatchResult });
    }

    if (page.length < SWEEP_PAGE_SIZE) break;
    offset += leftInQueue;
  }

  return {
    processedCount: results.length,
    results,
  };
}
