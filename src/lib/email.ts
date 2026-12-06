import nodemailer from "nodemailer";

export interface EmailDispatchOptions {
  to: string;
  customerName: string;
  amount: number;
  currency: string;
  planName: string;
  payUrl: string;
  invoiceId: string;
  reason?: string;
  replyTo?: string;
}

export interface EmailDispatchResult {
  success: boolean;
  messageId?: string;
  recipient: string;
  mode: "production" | "sandbox_simulation";
  provider?: "resend" | "smtp" | "sandbox";
  error?: string;
  subject: string;
  html: string;
}

function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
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
 * Emergency Fallback Dunning Email Dispatcher
 * Triggered automatically when customer has no phone number on file.
 */
export async function sendEmergencyDunningEmail(
  options: EmailDispatchOptions
): Promise<EmailDispatchResult> {
  const formattedAmount = formatCurrencySafe(options.amount, options.currency);
  const safePlanName = escapeHtml(options.planName);
  const safeCustomerName = escapeHtml(options.customerName);
  const safeReason = options.reason ? escapeHtml(options.reason) : "";
  const safeInvoiceId = escapeHtml(options.invoiceId);
  const safePayUrl = /^https?:\/\//i.test(options.payUrl) ? escapeHtml(options.payUrl) : "#";

  const subject = `Renewal reminder for your ${options.planName.replace(/[\r\n]+/g, " ")} subscription`;

  const html = `<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8">
  </head>
  <body style="margin:0;padding:32px 16px;background-color:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0F172A;">
    <div style="max-width:540px;margin:0 auto;background-color:#FFFFFF;border:1px solid #E2E8F0;border-radius:12px;padding:32px;">
      <div style="font-size:16px;font-weight:700;color:#0F172A;margin-bottom:20px;">Dunnify Billing</div>
      <p style="font-size:15px;line-height:1.6;color:#334155;margin:0 0 16px;">Hi ${safeCustomerName},</p>
      <p style="font-size:15px;line-height:1.6;color:#334155;margin:0 0 20px;">
        We were unable to process your latest renewal of <strong>${formattedAmount}</strong> for <strong>${safePlanName}</strong>${safeReason ? ` (${safeReason})` : ""}.
      </p>
      <p style="font-size:15px;line-height:1.6;color:#334155;margin:0 0 24px;">
        To keep your subscription active without interruption, please review your invoice and update your card details below:
      </p>
      <div style="margin:24px 0;">
        <a href="${safePayUrl}" style="display:inline-block;background-color:#10B981;color:#FFFFFF;font-size:14px;font-weight:600;text-decoration:none;padding:12px 24px;border-radius:8px;">Review Invoice</a>
      </div>
      <p style="font-size:13px;line-height:1.5;color:#64748B;margin:24px 0 0;border-top:1px solid #F1F5F9;padding-top:16px;">
        Invoice ID: ${safeInvoiceId}<br>
        If you have already updated your payment details, you can safely ignore this note or reply directly to this email for help.
      </p>
    </div>
  </body>
</html>`;

  const resendApiKey = process.env.RESEND_API_KEY?.trim();
  const resendFromEmail =
    process.env.RESEND_FROM_EMAIL?.trim() || "Dunnify Billing Guard <onboarding@resend.dev>";
  const hasVerifiedResendDomain =
    Boolean(resendApiKey) && !resendFromEmail.toLowerCase().includes("onboarding@resend.dev");

  const smtpUser = process.env.SMTP_USER?.trim();
  const smtpAppPassword = process.env.SMTP_APP_PASSWORD?.replace(/\s+/g, "").trim();
  const hasSmtp = Boolean(smtpUser && smtpAppPassword);

  const sendViaResend = async (fromAddress: string): Promise<EmailDispatchResult> => {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: fromAddress,
          to: [options.to],
          reply_to: options.replyTo || undefined,
          subject,
          html,
        }),
      });

      const data: any = await res.json().catch(() => ({}));
      if (res.ok) {
        console.log(`[Dunnify Emergency Email] Resend delivered to ${options.to} (id: ${data.id})`);
        return {
          success: true,
          messageId: data.id,
          recipient: options.to,
          mode: "production",
          provider: "resend",
          subject,
          html,
        };
      }

      const errorMessage =
        data?.message || data?.name || `Resend API rejected request (HTTP ${res.status})`;
      console.error("[Dunnify Emergency Email] Resend rejected:", res.status, errorMessage);
      return {
        success: false,
        recipient: options.to,
        mode: "production",
        provider: "resend",
        error: errorMessage,
        subject,
        html,
      };
    } catch (err: any) {
      const errorMessage = err?.message || "Resend API network error";
      console.error("[Dunnify Emergency Email] Resend API error:", errorMessage);
      return {
        success: false,
        recipient: options.to,
        mode: "production",
        provider: "resend",
        error: errorMessage,
        subject,
        html,
      };
    }
  };

  const sendViaSmtp = async (): Promise<EmailDispatchResult> => {
    try {
      const smtpHost = process.env.SMTP_HOST?.trim() || "smtp.gmail.com";
      const smtpPort = Number(process.env.SMTP_PORT || "465");
      const fromName = process.env.SMTP_FROM_NAME?.trim() || "Dunnify Billing Guard";

      const transporter = nodemailer.createTransport({
        host: smtpHost,
        port: smtpPort,
        secure: smtpPort === 465,
        auth: {
          user: smtpUser,
          pass: smtpAppPassword,
        },
      });

      const resolvedReplyTo = options.replyTo || process.env.SMTP_REPLY_TO?.trim();
      const info = await transporter.sendMail({
        from: `"${fromName}" <${smtpUser}>`,
        to: options.to,
        ...(resolvedReplyTo && resolvedReplyTo.toLowerCase() !== smtpUser?.toLowerCase()
          ? { replyTo: resolvedReplyTo }
          : {}),
        subject,
        html,
        text: `Hi ${options.customerName},\n\nWe were unable to process your latest renewal of ${formattedAmount} for ${options.planName}${options.reason ? ` (${options.reason})` : ""}.\n\nPlease review your invoice here: ${options.payUrl}\n\nInvoice ID: ${options.invoiceId}`,
      });

      console.log(`[Dunnify Emergency Email] SMTP delivered to ${options.to} (id: ${info.messageId})`);
      return {
        success: true,
        messageId: info.messageId,
        recipient: options.to,
        mode: "production",
        provider: "smtp",
        subject,
        html,
      };
    } catch (err: any) {
      const errorMessage = err?.message || "SMTP delivery failed";
      console.error("[Dunnify Emergency Email] SMTP error:", errorMessage);
      return {
        success: false,
        recipient: options.to,
        mode: "production",
        provider: "smtp",
        error: errorMessage,
        subject,
        html,
      };
    }
  };

  // Priority 1: Verified custom-domain Resend (auto-used once custom domain is verified)
  if (hasVerifiedResendDomain) {
    const resendResult = await sendViaResend(resendFromEmail);
    if (resendResult.success || !hasSmtp) {
      return resendResult;
    }
    console.warn("[Dunnify Emergency Email] Custom-domain Resend failed, falling back to SMTP...");
  }

  // Priority 2: Gmail / Custom SMTP (delivers to any external recipient worldwide with $0 domain cost)
  if (hasSmtp) {
    return await sendViaSmtp();
  }

  // Priority 3: Resend sandbox sender (onboarding@resend.dev — only reaches owner email)
  if (resendApiKey) {
    return await sendViaResend(resendFromEmail);
  }

  // Sandbox simulation mode (only when no live email provider is configured)
  console.log(`[Dunnify Emergency Email Fallback] To: ${options.to}`);
  console.log(`Subject: ${subject}`);
  console.log(`Action Link: ${options.payUrl}`);

  return {
    success: true,
    messageId: `email_sim_${Date.now()}`,
    recipient: options.to,
    mode: "sandbox_simulation",
    provider: "sandbox",
    subject,
    html,
  };
}
