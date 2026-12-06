import { DunningStage, db } from "./db";

export interface SendWhatsAppOptions {
  recipientPhone: string;
  customerName: string;
  amount: number;
  currency: string;
  planName?: string;
  actionUrl: string;
  stage: DunningStage;
  invoiceId: string;
  customBody?: string;
  merchantId?: string;
  metaToken?: string;
  metaPhoneNumberId?: string;
}

export interface WhatsAppMessageResult {
  success: boolean;
  messageId?: string;
  error?: string;
  mode: "production" | "sandbox_simulation";
  recipient: string;
  body: string;
  actionUrl: string;
  stage: DunningStage;
  scheduledDispatchTime?: string;
}

function parseHHMM(timeStr: string, fallbackH: number, fallbackM: number): { h: number; m: number } {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec((timeStr || "").trim());
  if (!match) return { h: fallbackH, m: fallbackM };
  return { h: Number(match[1]), m: Number(match[2]) };
}

function formatCurrencySafe(amount: number, currency?: string): string {
  const safeAmount = Number.isFinite(amount) ? amount : 0;
  const safeCurrency = /^[A-Z]{3}$/.test((currency || "USD").toUpperCase())
    ? (currency || "USD").toUpperCase()
    : "USD";
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: safeCurrency,
    }).format(safeAmount);
  } catch {
    return `$${safeAmount.toFixed(2)}`;
  }
}

/**
 * Checks if the current or target time falls within quiet hours (default: 22:00 - 08:00 UTC).
 * Safely handles malformed strings and both overnight (22:00-08:00) and daytime (12:00-15:00) windows.
 */
export function calculateDeliveryTime(
  quietHoursEnabled: boolean = true,
  startHourStr: string = "22:00",
  endHourStr: string = "08:00",
  baseDate: Date = new Date()
): { isQuietHours: boolean; scheduledTime: Date } {
  const safeBase = Number.isFinite(baseDate.getTime()) ? baseDate : new Date();
  if (!quietHoursEnabled) {
    return { isQuietHours: false, scheduledTime: safeBase };
  }

  const currentMinutes = safeBase.getUTCHours() * 60 + safeBase.getUTCMinutes();
  const start = parseHHMM(startHourStr, 22, 0);
  const end = parseHHMM(endHourStr, 8, 0);
  const startMinutes = start.h * 60 + start.m;
  const endMinutes = end.h * 60 + end.m;

  if (startMinutes === endMinutes) {
    return { isQuietHours: false, scheduledTime: safeBase };
  }

  const crossesMidnight = startMinutes > endMinutes;
  const inQuietHours = crossesMidnight
    ? currentMinutes >= startMinutes || currentMinutes < endMinutes
    : currentMinutes >= startMinutes && currentMinutes < endMinutes;

  if (inQuietHours) {
    const scheduled = new Date(safeBase);
    // Only advance to tomorrow when quiet hours cross midnight and we are past startMinutes (e.g. 23:00)
    if (crossesMidnight && currentMinutes >= startMinutes) {
      scheduled.setUTCDate(scheduled.getUTCDate() + 1);
    }
    scheduled.setUTCHours(end.h, end.m, 0, 0);
    return { isQuietHours: true, scheduledTime: scheduled };
  }

  return { isQuietHours: false, scheduledTime: safeBase };
}

/**
 * Generates the official compliant text body based on the dunning stage.
 */
export function getDunningMessageCopy(
  stage: DunningStage,
  customerName: string,
  formattedAmount: string,
  planName: string = "your subscription",
  actionUrl: string
): string {
  switch (stage) {
    case 1:
      // Stage 1: Instant Nudge (Day 0 / <60s)
      return `Hi ${customerName}, your recent payment of ${formattedAmount} for ${planName} couldn't be processed due to a temporary bank decline.\n\nTap below to securely update your card in 10 seconds with Apple Pay or credit card to keep your subscription uninterrupted:\n${actionUrl}\n\nReply STOP to unsubscribe.`;

    case 2:
      // Stage 2: Gentle Reminder (Day 2 / +48h)
      return `Hi ${customerName}, quick reminder: We're holding your ${planName} subscription active for you. Please update your payment method to avoid any service disruption.\n\n1-Click Update: ${actionUrl}\n\nReply STOP to unsubscribe.`;

    case 3:
      // Stage 3: Final Urgent Notice (Day 4 / +96h)
      return `FINAL NOTICE: Hi ${customerName}, your ${planName} subscription is scheduled for cancellation in 24 hours. Tap below to keep your active workspace and benefits:\n\nSettle in 1-Click: ${actionUrl}\n\nReply STOP to unsubscribe.`;
  }
}

/**
 * Dispatches an automated WhatsApp dunning message using Meta WhatsApp Cloud API.
 * Uses official template `dunnify_payment_failed_alert` with dynamic button action URL.
 */
export async function sendWhatsAppDunningMessage(
  options: SendWhatsAppOptions
): Promise<WhatsAppMessageResult> {
  // Resolve credentials as an all-or-nothing pair (never mix tenant phone_number_id with platform token)
  let token = options.metaToken?.trim();
  let phoneNumberId = options.metaPhoneNumberId?.trim();

  if ((!token || !phoneNumberId) && options.merchantId) {
    try {
      const merchant = await db.getMerchantByIdOrNull(options.merchantId);
      if (merchant?.meta_whatsapp_token && merchant?.meta_whatsapp_phone_number_id) {
        token = merchant.meta_whatsapp_token.trim();
        phoneNumberId = merchant.meta_whatsapp_phone_number_id.trim();
      }
    } catch {
      // ignore DB lookup error, fall back to platform env vars
    }
  }

  if (!token || !phoneNumberId) {
    token = process.env.META_WHATSAPP_TOKEN?.trim();
    phoneNumberId = (
      process.env.META_PHONE_NUMBER_ID ||
      process.env.META_WHATSAPP_PHONE_NUMBER_ID ||
      ""
    ).trim();
  }

  // Strict digits-only validation prevents Graph API path injection
  if (phoneNumberId && !/^\d{6,20}$/.test(phoneNumberId)) {
    phoneNumberId = undefined;
  }

  const targetPhone = options.recipientPhone || "+1 (555) 019-2834";
  const formattedAmount = formatCurrencySafe(options.amount, options.currency);

  const planName = options.planName || "Subscription";
  const messageBody =
    options.customBody ||
    getDunningMessageCopy(
      options.stage,
      options.customerName,
      formattedAmount,
      planName,
      options.actionUrl
    );

  // If live Meta Cloud API credentials are provided
  if (token && phoneNumberId) {
    try {
      // Clean phone number to digits only (E.164 without '+')
      const cleanPhone = targetPhone.replace(/[^0-9]/g, "");
      const graphEndpoint = `https://graph.facebook.com/v22.0/${phoneNumberId}/messages`;

      // If customBody is explicitly provided (e.g. STOP ack / reply), send direct text first
      if (!options.customBody) {
        const templateName =
          options.stage === 1
            ? "dunnify_payment_failed_alert_v1"
            : options.stage === 2
            ? "dunnify_payment_reminder_v1"
            : "dunnify_final_notice_v1";

        const payPathSuffix = options.actionUrl.replace(/^https?:\/\/[^\/]+\/pay\//, "");

        const bodyParameters =
          options.stage === 1
            ? [
                { type: "text", text: options.customerName },
                { type: "text", text: formattedAmount },
                { type: "text", text: planName },
              ]
            : [
                { type: "text", text: options.customerName },
                { type: "text", text: planName },
              ];

        const components: any[] = [
          {
            type: "body",
            parameters: bodyParameters,
          },
          {
            type: "button",
            sub_type: "url",
            index: "0",
            parameters: [{ type: "text", text: payPathSuffix }],
          },
        ];

        const templatePayload = {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: cleanPhone,
          type: "template",
          template: {
            name: templateName,
            language: { code: "en_US" },
            components,
          },
        };

        const response = await fetch(graphEndpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(templatePayload),
        });

        const data = await response.json();
        if (response.ok) {
          console.log(`[Meta Cloud API] Template ${templateName} delivered to ${cleanPhone}`);
          return {
            success: true,
            messageId: data.messages?.[0]?.id,
            mode: "production",
            recipient: targetPhone,
            body: messageBody,
            actionUrl: options.actionUrl,
            stage: options.stage,
          };
        }

        console.warn(
          `[Meta Cloud API] Template ${templateName} unavailable (${data.error?.message}). Falling back to direct text.`
        );
      }

      // Direct text message (works within 24h customer-service window or for replies)
      const textPayload = {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: cleanPhone,
        type: "text",
        text: {
          preview_url: true,
          body: messageBody,
        },
      };

      const textResponse = await fetch(graphEndpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(textPayload),
      });

      const textData = await textResponse.json();
      if (textResponse.ok) {
        console.log(`[Meta Cloud API] Direct WhatsApp message delivered to ${cleanPhone}.`);
        return {
          success: true,
          messageId: textData.messages?.[0]?.id,
          mode: "production",
          recipient: targetPhone,
          body: messageBody,
          actionUrl: options.actionUrl,
          stage: options.stage,
        };
      }

      return {
        success: false,
        error: textData.error?.message || "WhatsApp API error",
        mode: "production",
        recipient: targetPhone,
        body: messageBody,
        actionUrl: options.actionUrl,
        stage: options.stage,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err.message,
        mode: "production",
        recipient: targetPhone,
        body: messageBody,
        actionUrl: options.actionUrl,
        stage: options.stage,
      };
    }
  }

  // Developer / Sandbox Simulation Mode (Runs without requiring live Meta tokens)
  console.log(
    `[Dunnify WhatsApp Meta API Simulator] Stage ${options.stage} -> To: ${targetPhone}`
  );
  console.log(`Body:\n${messageBody}`);
  console.log(`1-Click Link: ${options.actionUrl}`);

  return {
    success: true,
    messageId: `wamid.sim_${Date.now()}_stage${options.stage}`,
    mode: "sandbox_simulation",
    recipient: targetPhone,
    body: messageBody,
    actionUrl: options.actionUrl,
    stage: options.stage,
  };
}

// Backward-compatible helper for initial endpoint
export async function sendWhatsAppDunningAlert(payload: any): Promise<WhatsAppMessageResult> {
  const appUrl = (process.env.NEXT_PUBLIC_APP_URL || "https://dunnify.vercel.app").replace(/\/$/, "");
  const actionUrl = payload.hostedInvoiceUrl || `${appUrl}/pay/${payload.pay_token || payload.invoiceId}`;
  return sendWhatsAppDunningMessage({
    recipientPhone: payload.customerPhone || "+1 (555) 019-2834",
    customerName: payload.customerName || "Customer",
    amount: Number.isFinite(Number(payload.amount)) ? Number(payload.amount) : 149,
    currency: payload.currency || "USD",
    planName: payload.planName || "Monthly Subscription",
    actionUrl,
    stage: 1,
    invoiceId: payload.invoiceId,
  });
}
