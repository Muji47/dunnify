import { NextRequest, NextResponse } from "next/server";
import { processDueScheduledMessages } from "@/lib/scheduler";
import { db, DunningStage } from "@/lib/db";
import { sendWhatsAppDunningMessage } from "@/lib/whatsapp";
import { qstashReceiver } from "@/lib/qstash";
import { getAuthenticatedMerchant, unauthorizedResponse } from "@/lib/auth";

function hasValidCronSecret(req: NextRequest): boolean {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return false;
  const authHeader = req.headers.get("authorization");
  return authHeader === `Bearer ${cronSecret}`;
}

export async function POST(req: NextRequest) {
  try {
    const rawBodyText = await req.text();
    const signature = req.headers.get("upstash-signature");

    let isAuthorizedService = false;
    let scopedMerchantId: string | undefined = undefined;

    // 1. Check Upstash QStash signature
    if (signature && qstashReceiver) {
      try {
        await qstashReceiver.verify({
          signature,
          body: rawBodyText,
          url: req.url,
        });
        isAuthorizedService = true;
        console.log("[QStash Inbound] Verified signature successfully.");
      } catch (err: any) {
        console.error("[QStash Signature Error] Invalid signature:", err.message);
        return NextResponse.json({ error: "Invalid QStash signature" }, { status: 401 });
      }
    }

    // 2. Check Vercel Cron Bearer secret
    if (!isAuthorizedService && hasValidCronSecret(req)) {
      isAuthorizedService = true;
    }

    // 3. Otherwise require authenticated merchant session (strictly scoped to their tenant!)
    if (!isAuthorizedService) {
      const auth = await getAuthenticatedMerchant();
      if (!auth.authenticated || !auth.merchant) {
        return unauthorizedResponse("Unauthorized scheduler trigger");
      }
      scopedMerchantId = auth.merchant.id;
    }

    // Parse payload
    let body: any = {};
    if (rawBodyText) {
      try {
        body = JSON.parse(rawBodyText);
      } catch {
        // empty body
      }
    }

    const { eventId, stage, dunningMessageId, advanceHours } = body as {
      eventId?: string;
      stage?: DunningStage;
      dunningMessageId?: string;
      advanceHours?: number;
    };

    // Mode A: Time-Machine Simulation (scoped strictly to the caller's merchant if user-triggered)
    if (advanceHours && advanceHours > 0) {
      const allMessages = await db.listAllMessages();
      const allowedEventIds = scopedMerchantId
        ? new Set(
            (await db.listRecoveryEvents({ merchant_id: scopedMerchantId })).map((e) => e.id)
          )
        : null;

      const cutoffTime = new Date(Date.now() + advanceHours * 3600 * 1000);
      let acceleratedCount = 0;

      for (const msg of allMessages) {
        if (allowedEventIds && !allowedEventIds.has(msg.recovery_event_id)) {
          continue;
        }
        if (msg.status === "scheduled" && new Date(msg.scheduled_for) <= cutoffTime) {
          await db.updateDunningMessage(msg.id, {
            scheduled_for: new Date(Date.now() - 1000).toISOString(),
          });
          acceleratedCount++;
        }
      }

      const processResult = await processDueScheduledMessages(scopedMerchantId);
      return NextResponse.json({
        status: "time_machine_advanced",
        advanceHours,
        acceleratedCount,
        processedCount: processResult.processedCount,
        results: processResult.results,
      });
    }

    // Mode B: Targeted Single Message Dispatch (from QStash delayed job)
    if (eventId && stage) {
      const event = await db.getRecoveryEventById(eventId);
      if (!event) {
        return NextResponse.json({ error: "Recovery event not found" }, { status: 404 });
      }
      if (scopedMerchantId && event.merchant_id && event.merchant_id !== scopedMerchantId) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }

      if (event.status === "RECOVERED" || event.whatsapp_opted_out) {
        if (dunningMessageId) {
          await db.updateDunningMessage(dunningMessageId, { status: "cancelled" });
        }
        return NextResponse.json({
          status: "circuit_breaker_active",
          message: "Event already recovered or opted out. Message cancelled.",
        });
      }

      const appUrl = (process.env.NEXT_PUBLIC_APP_URL || "https://dunnify.vercel.app").replace(/\/$/, "");
      const actionUrl = `${appUrl}/pay/${event.pay_token}`;
      const dispatchResult = await sendWhatsAppDunningMessage({
        recipientPhone: event.customer_phone || "+1 (555) 019-2834",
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

      if (dunningMessageId) {
        await db.updateDunningMessage(dunningMessageId, {
          status: messageStatus,
          sent_at: new Date().toISOString(),
          message_id: dispatchResult.messageId,
          error_message: dispatchResult.error,
        });
      } else {
        await db.createDunningMessage({
          recovery_event_id: event.id,
          stage,
          channel: "whatsapp",
          recipient: event.customer_phone || "Customer",
          status: messageStatus,
          message_id: dispatchResult.messageId,
          scheduled_for: new Date().toISOString(),
          sent_at: new Date().toISOString(),
          body: dispatchResult.body,
          action_url: actionUrl,
          error_message: dispatchResult.error,
        });
      }

      await db.updateRecoveryEvent(event.id, { current_stage: stage });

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
  // Require either Vercel Cron Authorization header OR authenticated merchant session
  const isCron = hasValidCronSecret(req);
  let scopedMerchantId: string | undefined = undefined;

  if (!isCron) {
    const auth = await getAuthenticatedMerchant();
    if (!auth.authenticated || !auth.merchant) {
      return unauthorizedResponse("Unauthorized cron/scheduler access");
    }
    scopedMerchantId = auth.merchant.id;
  }

  const { searchParams } = new URL(req.url);
  const action = searchParams.get("action");

  if (action === "status") {
    const allMessages = await db.listAllMessages();
    let scheduled = allMessages.filter((m) => m.status === "scheduled");
    if (scopedMerchantId) {
      const allowedEventIds = new Set(
        (await db.listRecoveryEvents({ merchant_id: scopedMerchantId })).map((e) => e.id)
      );
      scheduled = scheduled.filter((m) => allowedEventIds.has(m.recovery_event_id));
    }
    return NextResponse.json({
      status: "ok",
      scheduledMessagesCount: scheduled.length,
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
