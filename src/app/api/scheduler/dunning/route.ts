import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { processDueScheduledMessages } from "@/lib/scheduler";
import { db, DunningStage } from "@/lib/db";
import { sendWhatsAppDunningMessage } from "@/lib/whatsapp";
import { qstashReceiver } from "@/lib/qstash";
import { evaluateMerchantBilling } from "@/lib/polar";
import {
  getAuthenticatedMerchant,
  unauthorizedResponse,
  demoReadOnlyResponse,
} from "@/lib/auth";
import { DEV_TOOLS_ENABLED } from "@/lib/dev-tools";

function hasValidCronSecret(req: NextRequest): boolean {
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (!cronSecret) return false;
  const authHeader = req.headers.get("authorization") || "";
  const expected = `Bearer ${cronSecret}`;
  const a = Buffer.from(authHeader, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function POST(req: NextRequest) {
  try {
    const rawBodyText = await req.text();
    const signature = req.headers.get("upstash-signature");

    let isAuthorizedService = false;
    let scopedMerchantId: string | undefined = undefined;

    // 1. Check Upstash QStash signature
    if (signature && qstashReceiver) {
      const appUrl = (
        process.env.NEXT_PUBLIC_APP_URL || "https://dunnify.vercel.app"
      ).replace(/\/$/, "");
      const canonicalUrl = `${appUrl}/api/scheduler/dunning`;
      try {
        await qstashReceiver.verify({
          signature,
          body: rawBodyText,
          url: canonicalUrl,
        });
        isAuthorizedService = true;
      } catch {
        try {
          await qstashReceiver.verify({
            signature,
            body: rawBodyText,
            url: req.url,
          });
          isAuthorizedService = true;
        } catch (err: any) {
          console.error("[QStash Signature Error] Invalid signature:", err.message);
          return NextResponse.json({ error: "Invalid QStash signature" }, { status: 401 });
        }
      }
    }

    // 2. Check Vercel Cron Bearer secret
    if (!isAuthorizedService && hasValidCronSecret(req)) {
      isAuthorizedService = true;
    }

    // 3. Otherwise require real authenticated merchant session (Demo mode strictly blocked)
    if (!isAuthorizedService) {
      const auth = await getAuthenticatedMerchant();
      if (!auth.authenticated || !auth.merchant) {
        return unauthorizedResponse("Unauthorized scheduler trigger");
      }
      if (auth.isDemo) {
        return demoReadOnlyResponse(
          "Scheduler actions are disabled in Demo mode. Sign up for a free account to run live recovery queues."
        );
      }
      scopedMerchantId = auth.merchant.id;
    }

    // Parse payload strictly (return 400 on malformed JSON instead of falling through)
    let body: any = {};
    if (rawBodyText.trim()) {
      try {
        body = JSON.parse(rawBodyText);
      } catch {
        return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
      }
    }

    const { eventId, stage, dunningMessageId, advanceHours } = (body || {}) as {
      eventId?: string;
      stage?: DunningStage;
      dunningMessageId?: string;
      advanceHours?: number;
    };

    // Mode A: Time-Machine Simulation (scoped strictly to the caller's merchant)
    if (advanceHours !== undefined) {
      // QA-only: it fires real Stage 2/3 reminders early, bypassing the schedule.
      if (!DEV_TOOLS_ENABLED) {
        return NextResponse.json(
          { error: "Time-Machine is a developer tool and is disabled in this environment." },
          { status: 403 }
        );
      }
      const hours = Number(advanceHours);
      if (!Number.isFinite(hours) || hours <= 0 || hours > 720) {
        return NextResponse.json(
          { error: "advanceHours must be a number between 1 and 720." },
          { status: 400 }
        );
      }

      const cutoffIso = new Date(Date.now() + hours * 3600 * 1000).toISOString();
      // Scoped in the query itself, so another tenant's backlog can't crowd this one out.
      const eligibleMessages = await db.listDueScheduledMessages(cutoffIso, {
        merchantId: scopedMerchantId,
        limit: 1000,
      });

      let acceleratedCount = 0;
      for (const msg of eligibleMessages) {
        await db.updateDunningMessage(msg.id, {
          scheduled_for: new Date(Date.now() - 1000).toISOString(),
        });
        acceleratedCount++;
      }

      const processResult = await processDueScheduledMessages(scopedMerchantId);
      return NextResponse.json({
        status: "time_machine_advanced",
        advanceHours: hours,
        acceleratedCount,
        processedCount: processResult.processedCount,
        results: processResult.results,
      });
    }

    // Mode B: Targeted Single Message Dispatch (from QStash delayed job)
    if (eventId && stage !== undefined) {
      if (stage !== 1 && stage !== 2 && stage !== 3) {
        return NextResponse.json({ error: "Invalid stage (must be 1, 2, or 3)." }, { status: 400 });
      }

      const event = await db.getRecoveryEventById(eventId);
      if (!event) {
        return NextResponse.json({ error: "Recovery event not found" }, { status: 404 });
      }
      // Fail-closed multi-tenant check
      if (scopedMerchantId && (!event.merchant_id || event.merchant_id !== scopedMerchantId)) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }

      // Cross-tenant IDOR & duplicate-delivery protection: verify ownership AND scheduled state
      let verifiedMessageId: string | undefined = undefined;
      if (dunningMessageId) {
        const msg = await db.getDunningMessageById(dunningMessageId);
        if (!msg || msg.recovery_event_id !== event.id) {
          return NextResponse.json(
            { error: "dunningMessageId does not belong to the specified recovery event." },
            { status: 403 }
          );
        }
        if (msg.status !== "scheduled") {
          return NextResponse.json({
            status: "already_processed",
            currentStatus: msg.status,
            message: "Message was already delivered, failed, or cancelled.",
          });
        }
        verifiedMessageId = msg.id;
      }

      if (event.status === "RECOVERED" || event.whatsapp_opted_out) {
        if (verifiedMessageId) {
          await db.updateDunningMessage(verifiedMessageId, { status: "cancelled" });
        }
        return NextResponse.json({
          status: "circuit_breaker_active",
          message: "Event already recovered or opted out. Message cancelled.",
        });
      }

      // Enforce billing gate on delayed Stage 1/2/3 dispatches
      if (event.merchant_id) {
        const merchant = await db.getMerchantByIdOrNull(event.merchant_id);
        if (merchant) {
          const monthlyRecovered = await db.getMonthlyRecoveredVolume(merchant.id);
          const billing = evaluateMerchantBilling(merchant, monthlyRecovered);
          if (!billing.canRunAutomation) {
            return NextResponse.json({
              status: "billing_paused",
              reason: billing.status,
              message: "Outbound dispatch paused until subscription is active.",
            });
          }
        }
      }

      if (!event.customer_phone) {
        if (verifiedMessageId) {
          await db.updateDunningMessage(verifiedMessageId, {
            status: "failed",
            error_message: "Missing customer phone number for WhatsApp dispatch.",
          });
        }
        return NextResponse.json(
          { error: "Recovery event has no customer phone number." },
          { status: 400 }
        );
      }

      // Atomic claim: a QStash delivery and a cron sweep can target the same message at once.
      if (verifiedMessageId && !(await db.claimScheduledMessage(verifiedMessageId))) {
        return NextResponse.json({
          status: "already_processed",
          message: "Message was already claimed by another dispatcher.",
        });
      }

      const appUrl = (process.env.NEXT_PUBLIC_APP_URL || "https://dunnify.vercel.app").replace(/\/$/, "");
      const actionUrl = `${appUrl}/pay/${event.pay_token}`;
      const dispatchResult = await sendWhatsAppDunningMessage({
        recipientPhone: event.customer_phone,
        customerName: event.customer_name,
        amount: event.amount,
        currency: event.currency,
        planName: event.plan_name,
        actionUrl,
        stage,
        invoiceId: event.stripe_invoice_id,
        merchantId: event.merchant_id,
      });

      const messageStatus = dispatchResult.success ? "delivered" : "failed";

      if (verifiedMessageId) {
        await db.updateDunningMessage(verifiedMessageId, {
          status: messageStatus,
          sent_at: dispatchResult.success ? new Date().toISOString() : undefined,
          message_id: dispatchResult.messageId,
          error_message: dispatchResult.error,
        });
      } else {
        await db.createDunningMessage({
          recovery_event_id: event.id,
          stage,
          channel: "whatsapp",
          recipient: event.customer_phone,
          status: messageStatus,
          message_id: dispatchResult.messageId,
          scheduled_for: new Date().toISOString(),
          sent_at: dispatchResult.success ? new Date().toISOString() : undefined,
          body: dispatchResult.body,
          action_url: actionUrl,
          error_message: dispatchResult.error,
        });
      }

      // Advance the stage, never move it backwards (e.g. a late Stage 1 after Stage 3).
      if (stage > (event.current_stage ?? 1)) {
        await db.updateRecoveryEvent(event.id, { current_stage: stage });
      }

      return NextResponse.json({
        status: "dispatched",
        eventId,
        stage,
        dispatchResult,
      });
    }

    // Mode C: General Sweeper (scoped to merchant if user-triggered, global if Vercel Cron)
    const result = await processDueScheduledMessages(scopedMerchantId);
    return NextResponse.json({
      status: "batch_processed",
      processedCount: result.processedCount,
      results: result.results,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  const isCron = hasValidCronSecret(req);
  let scopedMerchantId: string | undefined = undefined;

  if (!isCron) {
    const auth = await getAuthenticatedMerchant();
    if (!auth.authenticated || !auth.merchant) {
      return unauthorizedResponse("Unauthorized cron/scheduler access");
    }
    if (auth.isDemo) {
      return demoReadOnlyResponse("Scheduler inspection is disabled in Demo mode.");
    }
    scopedMerchantId = auth.merchant.id;
  }

  const { searchParams } = new URL(req.url);
  const action = searchParams.get("action");

  if (action === "status") {
    const farFuture = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
    // Scoped in the query and counted without a cap, so another tenant's backlog can't zero it.
    const [scheduled, scheduledMessagesCount] = await Promise.all([
      db.listDueScheduledMessages(farFuture, { merchantId: scopedMerchantId, limit: 100 }),
      scopedMerchantId
        ? db.countScheduledMessagesForMerchant(scopedMerchantId)
        : Promise.resolve(undefined),
    ]);
    return NextResponse.json({
      status: "ok",
      scheduledMessagesCount: scheduledMessagesCount ?? scheduled.length,
      scheduled,
    });
  }

  try {
    const result = await processDueScheduledMessages(scopedMerchantId);
    return NextResponse.json({
      status: "batch_processed_via_cron",
      processedCount: result.processedCount,
      results: result.results,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
