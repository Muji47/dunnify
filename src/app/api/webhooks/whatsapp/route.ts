import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { db, normalizePhoneDigits } from "@/lib/db";
import { sendWhatsAppDunningMessage } from "@/lib/whatsapp";

function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyMetaSignature(rawBody: string, signatureHeader: string | null): boolean {
  const appSecret = process.env.META_APP_SECRET?.trim();
  // Fail closed in production whenever META_APP_SECRET is not configured
  if (!appSecret) {
    if (process.env.NODE_ENV === "production") {
      console.error("[Meta WhatsApp Webhook] META_APP_SECRET is not configured in production; rejecting webhook.");
      return false;
    }
    return true;
  }
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;

  const expected =
    "sha256=" +
    crypto.createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex");

  return safeCompare(signatureHeader, expected);
}

/**
 * GET Handler: Meta Webhook Verification Handshake
 */
export async function GET(req: NextRequest) {
  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN?.trim();
  const { searchParams } = new URL(req.url);
  const mode = searchParams.get("hub.mode");
  const token = searchParams.get("hub.verify_token");
  const challenge = searchParams.get("hub.challenge");

  if (mode && token) {
    if (!verifyToken) {
      return new Response("Webhook verify token not configured", { status: 500 });
    }
    if (mode === "subscribe" && challenge && safeCompare(token, verifyToken)) {
      console.log("[Meta WhatsApp Webhook] Challenge handshake verified successfully!");
      return new Response(challenge, {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    }
    console.warn("[Meta WhatsApp Webhook] Verification token mismatch.");
    return new Response("Forbidden", { status: 403 });
  }

  return NextResponse.json({ status: "whatsapp_webhook_active" });
}

/**
 * POST Handler: Inbound Message & Delivery Receipt Processing
 * Handles delivery receipts & tenant-scoped "STOP" / opt-out compliance
 */
export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.text();
    const hubSignature = req.headers.get("x-hub-signature-256");

    if (!verifyMetaSignature(rawBody, hubSignature)) {
      console.warn("[Meta WhatsApp Webhook] Rejected invalid X-Hub-Signature-256.");
      return NextResponse.json({ error: "Invalid Meta signature" }, { status: 401 });
    }

    let body: any;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }

    if (body?.object !== "whatsapp_business_account") {
      return NextResponse.json({ error: "Invalid webhook object" }, { status: 400 });
    }

    const appUrl = (process.env.NEXT_PUBLIC_APP_URL || "https://dunnify.vercel.app").replace(/\/$/, "");
    const entries = Array.isArray(body.entry) ? body.entry : [];

    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const change of changes) {
        const val = change?.value;
        if (!val) continue;

        // Resolve tenant merchant from Meta metadata.phone_number_id (if merchant uses dedicated number)
        const receivingPhoneNumberId = val.metadata?.phone_number_id;
        const scopedMerchant = receivingPhoneNumberId
          ? await db.getMerchantByWhatsAppPhoneId(receivingPhoneNumberId)
          : null;
        const scopedMerchantId = scopedMerchant?.id;

        // 1. Process Delivery Status Updates (indexed lookup by external message_id)
        if (Array.isArray(val.statuses)) {
          for (const statusObj of val.statuses) {
            const messageId = statusObj?.id;
            const status = statusObj?.status;
            if (!messageId || !status) continue;

            const matchedMsg = await db.getDunningMessageByExternalId(messageId);
            if (matchedMsg) {
              const mappedStatus =
                status === "read"
                  ? "read"
                  : status === "delivered"
                  ? "delivered"
                  : status === "failed"
                  ? "failed"
                  : "sent";
              await db.updateDunningMessage(matchedMsg.id, { status: mappedStatus });
            }
          }
        }

        // 2. Process Inbound Messages (Customer replies, "STOP", "START")
        if (Array.isArray(val.messages)) {
          for (const msg of val.messages) {
            const senderPhone = typeof msg?.from === "string" ? msg.from.trim() : "";
            const senderDigits = normalizePhoneDigits(senderPhone);
            // Ignore empty/malformed sender numbers (prevents mass opt-out bug)
            if (!senderDigits) continue;

            const messageBody =
              msg.text?.body ||
              msg.button?.text ||
              msg.interactive?.button_reply?.title ||
              "";
            const cleanText = String(messageBody).trim().toUpperCase();

            // OPT-OUT RULE: STOP, UNSUBSCRIBE, CANCEL, HALT, QUIT, END
            const optOutKeywords = ["STOP", "UNSUBSCRIBE", "CANCEL", "HALT", "QUIT", "END"];
            if (optOutKeywords.includes(cleanText)) {
              const optOutResult = await db.optOutCustomerByPhone(senderDigits, scopedMerchantId);
              console.log(
                `[Compliance Action] Opted out ${optOutResult.optedOutCount} event(s), cancelled ${optOutResult.cancelledMessagesCount} pending message(s).`
              );

              await sendWhatsAppDunningMessage({
                recipientPhone: senderDigits,
                customerName: "Subscriber",
                amount: 0,
                currency: "USD",
                planName: "Service",
                actionUrl: appUrl,
                stage: 1,
                invoiceId: "opt_out_ack",
                merchantId: scopedMerchantId,
                customBody:
                  "You have unsubscribed from Dunnify billing updates. We will send any future invoice notices to your email. Reply START at any time to resume WhatsApp notifications.",
              });

              continue;
            }

            // OPT-IN RESUME RULE: START, UNSTOP, RESUBSCRIBE
            if (cleanText === "START" || cleanText === "RESUBSCRIBE" || cleanText === "UNSTOP") {
              const scopedEvents = await db.listRecoveryEvents(
                scopedMerchantId ? { merchant_id: scopedMerchantId } : undefined
              );
              for (const ev of scopedEvents) {
                if (normalizePhoneDigits(ev.customer_phone) === senderDigits) {
                  await db.updateRecoveryEvent(ev.id, {
                    whatsapp_opted_out: false,
                    status: ev.status === "OPTED_OUT" ? "PENDING" : ev.status,
                  });
                }
              }

              await sendWhatsAppDunningMessage({
                recipientPhone: senderDigits,
                customerName: "Subscriber",
                amount: 0,
                currency: "USD",
                planName: "Service",
                actionUrl: appUrl,
                stage: 1,
                invoiceId: "opt_in_ack",
                merchantId: scopedMerchantId,
                customBody:
                  "Welcome back! You have re-subscribed to payment recovery updates via WhatsApp.",
              });

              continue;
            }

            // General customer query handler (exact E.164 match, tenant-scoped)
            const scopedEvents = await db.listRecoveryEvents(
              scopedMerchantId
                ? { merchant_id: scopedMerchantId, status: "PENDING" }
                : { status: "PENDING" }
            );
            const matchedEvent = scopedEvents.find(
              (ev) => normalizePhoneDigits(ev.customer_phone) === senderDigits
            );

            if (matchedEvent) {
              const payLink = matchedEvent.hosted_invoice_url || `${appUrl}/pay/${matchedEvent.pay_token}`;
              await sendWhatsAppDunningMessage({
                recipientPhone: senderDigits,
                customerName: matchedEvent.customer_name,
                amount: matchedEvent.amount,
                currency: matchedEvent.currency,
                planName: matchedEvent.plan_name,
                actionUrl: payLink,
                stage: matchedEvent.current_stage,
                invoiceId: matchedEvent.stripe_invoice_id,
                merchantId: matchedEvent.merchant_id,
                customBody: `Hi ${matchedEvent.customer_name}, we received your message. You can review your subscription invoice and securely settle via Apple Pay or Card here:\n${payLink}\n\nReply STOP to unsubscribe.`,
              });
            }
          }
        }
      }
    }

    return NextResponse.json({ status: "received" });
  } catch (err: any) {
    console.error("[Meta WhatsApp Webhook Error]", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
