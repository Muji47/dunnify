import { db } from "./db";
import { validateAlertWebhookUrl } from "./auth";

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

export interface SlackRecoveryPayload {
  amount: number;
  currency: string;
  customerName: string;
  customerEmail: string;
  planName?: string;
  paymentMethod?: string;
  payToken?: string;
  merchantId?: string;
  recoveredAt?: string;
}

export interface SlackFailedPayload {
  amount: number;
  currency: string;
  customerName: string;
  customerEmail: string;
  planName?: string;
  failureReason?: string;
  channelUsed: "whatsapp" | "email";
  stage: number;
  payToken?: string;
  merchantId?: string;
}

async function getSlackWebhookUrl(merchantId?: string): Promise<string | null> {
  // Multi-tenant isolation: never leak another tenant's events into the founder/global Slack channel.
  if (merchantId) {
    const merchant = await db.getMerchantByIdOrNull(merchantId);
    const url = merchant?.slack_webhook_url?.trim();
    if (!url) return null;
    return validateAlertWebhookUrl(url).valid ? url : null;
  }

  const envUrl = process.env.SLACK_WEBHOOK_URL?.trim();
  if (envUrl && validateAlertWebhookUrl(envUrl).valid) return envUrl;
  return null;
}

/**
 * Fires a celebration alert into the merchant's Slack channel upon payment recovery.
 */
export async function notifySlackPaymentRecovered(
  payload: SlackRecoveryPayload
): Promise<boolean> {
  const webhookUrl = await getSlackWebhookUrl(payload.merchantId);
  if (!webhookUrl) return false;

  const formattedAmount = formatCurrencySafe(payload.amount, payload.currency);
  const retainedARR = formatCurrencySafe(payload.amount * 12, payload.currency);

  const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://dunnify.vercel.app";
  const method = payload.paymentMethod === "apple_pay" ? " Apple Pay" : payload.paymentMethod === "google_pay" ? "Google Pay" : "Card Checkout";

  const message = {
    text: `🎉 *Payment Recovered!* ${formattedAmount} from ${payload.customerName} via ${method}`,
    blocks: [
      {
        type: "header",
        text: {
          type: "plain_text",
          text: `🎉 Payment Recovered: ${formattedAmount}`,
          emoji: true,
        },
      },
      {
        type: "section",
        fields: [
          {
            type: "mrkdwn",
            text: `*Customer:*\n${payload.customerName} (${payload.customerEmail})`,
          },
          {
            type: "mrkdwn",
            text: `*Plan:*\n${payload.planName || "Subscription"}`,
          },
          {
            type: "mrkdwn",
            text: `*Payment Method:*\n1-Click ${method}`,
          },
          {
            type: "mrkdwn",
            text: `*Retained Annual ARR:*\n*+${retainedARR}/yr* 🚀`,
          },
        ],
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: {
              type: "plain_text",
              text: "View Live Dashboard ↗",
              emoji: true,
            },
            url: `${appUrl}/dashboard`,
            style: "primary",
          },
        ],
      },
    ],
  };

  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(message),
      redirect: "error",
    });
    return res.ok;
  } catch (err) {
    console.warn("[Slack Webhook Error]", err);
    return false;
  }
}

/**
 * Fires an alert into Slack when an invoice declines and dunning starts.
 */
export async function notifySlackPaymentFailed(
  payload: SlackFailedPayload
): Promise<boolean> {
  const webhookUrl = await getSlackWebhookUrl(payload.merchantId);
  if (!webhookUrl) return false;

  const formattedAmount = formatCurrencySafe(payload.amount, payload.currency);

  const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://dunnify.vercel.app";
  const payUrl = payload.payToken ? `${appUrl}/pay/${payload.payToken}` : appUrl;

  const message = {
    text: `⚠️ *Payment Declined:* ${formattedAmount} for ${payload.customerName}. Dunning sequence initiated.`,
    blocks: [
      {
        type: "header",
        text: {
          type: "plain_text",
          text: `⚠️ Invoice Declined: ${formattedAmount}`,
          emoji: true,
        },
      },
      {
        type: "section",
        fields: [
          {
            type: "mrkdwn",
            text: `*Customer:*\n${payload.customerName}`,
          },
          {
            type: "mrkdwn",
            text: `*Plan:*\n${payload.planName || "Monthly Subscription"}`,
          },
          {
            type: "mrkdwn",
            text: `*Reason:*\n${payload.failureReason || "Soft decline"}`,
          },
          {
            type: "mrkdwn",
            text: `*Immediate Action:*\n${payload.channelUsed === "whatsapp" ? "📱 WhatsApp Nudge (<60s)" : "✉️ Emergency Email Nudge"}`,
          },
        ],
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: {
              type: "plain_text",
              text: "Preview 1-Click Pay Page ↗",
              emoji: true,
            },
            url: payUrl,
          },
        ],
      },
    ],
  };

  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(message),
      redirect: "error",
    });
    return res.ok;
  } catch (err) {
    console.warn("[Slack Webhook Error]", err);
    return false;
  }
}

/**
 * Test handshake ping for Settings modal
 */
export async function sendSlackTestPing(webhookUrl: string): Promise<{ success: boolean; error?: string }> {
  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "⚡ *Dunnify Slack Integration Active!* Your payment recovery channel is connected and ready to receive real-time recovery alerts.",
      }),
      redirect: "error",
    });
    if (res.ok) {
      return { success: true };
    }
    const text = await res.text();
    return { success: false, error: text || "Slack returned an error status." };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}
