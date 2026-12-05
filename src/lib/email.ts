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

/**
 * Emergency Fallback Dunning Email Dispatcher
 * Triggered automatically when customer has no phone number on file.
 */
export async function sendEmergencyDunningEmail(
  options: EmailDispatchOptions
): Promise<EmailDispatchResult> {
  const formattedAmount = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: options.currency,
  }).format(options.amount);

  const subject = `Action Required: Payment issue for your ${options.planName} subscription (${formattedAmount})`;

  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #080F1C; color: #F8FAFC; padding: 40px 20px; }
          .container { max-width: 560px; margin: 0 auto; background-color: #111C2E; border: 1px solid rgba(255,255,255,0.08); border-radius: 16px; padding: 32px; }
          .logo { font-size: 20px; font-weight: 800; color: #10B981; margin-bottom: 24px; letter-spacing: -0.5px; }
          .title { font-size: 22px; font-weight: 700; margin-bottom: 16px; color: #F8FAFC; }
          .amount-box { background-color: rgba(244, 63, 94, 0.1); border: 1px solid rgba(244, 63, 94, 0.3); border-radius: 12px; padding: 16px; margin: 20px 0; }
          .amount-text { font-size: 28px; font-weight: 800; color: #FB7185; }
          .desc { font-size: 15px; color: #94A3B8; line-height: 1.6; margin-bottom: 28px; }
          .cta-btn { display: inline-block; background-color: #10B981; color: #080F1C; font-size: 15px; font-weight: 700; text-decoration: none; padding: 14px 28px; border-radius: 10px; }
          .footer { margin-top: 32px; font-size: 12px; color: #64748B; border-top: 1px solid rgba(255,255,255,0.06); padding-top: 20px; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="logo">Dunnify Billing Guard</div>
          <div class="title">Your Subscription Payment Needs Attention</div>
          <p class="desc">
            Hi ${options.customerName},<br><br>
            Your scheduled renewal payment for <strong>${options.planName}</strong> was temporarily declined by your bank card issuer (${options.reason || "Soft decline / Card update required"}).
          </p>
          <div class="amount-box">
            <div style="font-size: 12px; text-transform: uppercase; color: #94A3B8; margin-bottom: 4px;">Declined Amount</div>
            <div class="amount-text">${formattedAmount}</div>
          </div>
          <p class="desc">
            To prevent any interruption to your service, please tap below to update your payment method in under 10 seconds via Apple Pay, Google Pay, or card.
          </p>
          <div style="text-align: center; margin: 30px 0;">
            <a href="${options.payUrl}" class="cta-btn">Update Payment Method (1-Click)</a>
          </div>
          <div class="footer">
            Invoice reference: ${options.invoiceId} • Protected by 256-bit bank encryption via Stripe
          </div>
        </div>
      </body>
    </html>
  `;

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

      const info = await transporter.sendMail({
        from: `"${fromName}" <${smtpUser}>`,
        to: options.to,
        replyTo: options.replyTo || process.env.SMTP_REPLY_TO?.trim() || smtpUser,
        subject,
        html,
        text: `Hi ${options.customerName},\n\nYour scheduled renewal payment of ${formattedAmount} for ${options.planName} was declined (${options.reason || "Card update required"}).\n\nUpdate your payment method here: ${options.payUrl}\n\nInvoice reference: ${options.invoiceId}`,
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
