import type { DunningMessage, RecoveryEvent } from "./db";

/**
 * PII masking for the public Founder Demo workspace. Anyone can open the demo,
 * so every API that serves demo data must pass rows through these helpers.
 */

export function maskDemoEmail(email?: string | null): string {
  if (!email || !email.includes("@")) return "demo•••@example.com";
  const [local, domain] = email.split("@");
  return `${local.slice(0, Math.min(2, local.length))}•••@${domain}`;
}

export function maskDemoPhone(phone?: string | null): string | undefined {
  if (!phone) return undefined;
  const digits = phone.replace(/[^0-9]/g, "");
  if (digits.length < 4) return "••••••";
  return `+•• ••• ••• ${digits.slice(-4)}`;
}

function maskDemoRecipient(recipient?: string | null): string {
  if (!recipient) return "";
  return recipient.includes("@") ? maskDemoEmail(recipient) : maskDemoPhone(recipient) || "";
}

export function maskEventForDemo<T extends Partial<RecoveryEvent>>(event: T): T {
  return {
    ...event,
    customer_email: maskDemoEmail(event.customer_email),
    customer_phone: maskDemoPhone(event.customer_phone),
    // Stripe-hosted invoice pages show the real customer's billing details.
    hosted_invoice_url: undefined,
  };
}

export function maskMessageForDemo<T extends Partial<DunningMessage>>(message: T): T {
  return {
    ...message,
    recipient: maskDemoRecipient(message.recipient),
  };
}
