import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { db, Merchant } from "@/lib/db";

export interface AuthContext {
  authenticated: boolean;
  isDemo: boolean;
  user: any | null;
  merchant: Merchant | null;
}

export interface SanitizedMerchant extends Merchant {
  has_stripe_restricted_key: boolean;
  has_stripe_webhook_secret: boolean;
  has_meta_whatsapp_token: boolean;
  has_slack_webhook_url: boolean;
}

export const MASK_TOKEN = "••••••••";

export function isMaskedSecret(value?: string | null): boolean {
  return Boolean(value && value.includes(MASK_TOKEN));
}

export function maskSecret(value?: string | null): string {
  if (!value || value.trim().length === 0) return "";
  const trimmed = value.trim();
  if (trimmed.length <= 8) return MASK_TOKEN;

  // Preserve recognizable prefix (e.g. sk_test_, rk_live_, whsec_, https://hooks.slack.com/)
  if (trimmed.startsWith("https://hooks.slack.com/")) {
    return `https://hooks.slack.com/${MASK_TOKEN}${trimmed.slice(-4)}`;
  }

  const underscoreIdx = trimmed.indexOf("_");
  if (underscoreIdx > 0 && underscoreIdx <= 8) {
    const secondUnderscore = trimmed.indexOf("_", underscoreIdx + 1);
    const prefixEnd =
      secondUnderscore > 0 && secondUnderscore <= 12
        ? secondUnderscore + 1
        : underscoreIdx + 1;
    return `${trimmed.slice(0, prefixEnd)}${MASK_TOKEN}${trimmed.slice(-4)}`;
  }

  return `${trimmed.slice(0, 4)}${MASK_TOKEN}${trimmed.slice(-4)}`;
}

/**
 * Strips raw API credentials from a Merchant record before returning it to the browser.
 * Demo sessions never receive even masked fragments of real credentials.
 */
export function sanitizeMerchantForClient(
  merchant: Merchant,
  isDemo: boolean = false
): SanitizedMerchant {
  return {
    ...merchant,
    stripe_restricted_key: isDemo ? "" : maskSecret(merchant.stripe_restricted_key),
    stripe_webhook_secret: isDemo ? "" : maskSecret(merchant.stripe_webhook_secret),
    meta_whatsapp_token: isDemo ? "" : maskSecret(merchant.meta_whatsapp_token),
    slack_webhook_url: isDemo ? "" : maskSecret(merchant.slack_webhook_url),
    has_stripe_restricted_key: Boolean(merchant.stripe_restricted_key),
    has_stripe_webhook_secret: Boolean(merchant.stripe_webhook_secret),
    has_meta_whatsapp_token: Boolean(merchant.meta_whatsapp_token),
    has_slack_webhook_url: Boolean(merchant.slack_webhook_url),
  };
}

/**
 * Resolves the authenticated merchant from Supabase Auth (preferred) or Founder Demo cookie.
 * Never falls back to another merchant's record for a real Supabase user.
 */
export async function getAuthenticatedMerchant(): Promise<AuthContext> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (user && user.email) {
    let merchant = await db.getMerchantByEmail(user.email);
    if (!merchant) {
      merchant = await db.createMerchant({
        id: user.id,
        email: user.email,
        name: user.user_metadata?.name || user.email.split("@")[0],
        company_name: user.user_metadata?.company_name || "SaaS Workspace",
        plan_tier: user.user_metadata?.plan_tier || "growth",
      });
    }
    return {
      authenticated: true,
      isDemo: false,
      user,
      merchant,
    };
  }

  // Fallback: Founder Demo Mode (strictly read-only for sensitive credentials)
  const cookieStore = await cookies();
  const isDemo = cookieStore.get("dunnify_demo_session")?.value === "true";
  if (isDemo) {
    const demoMerchant = await db.getMerchant("00000000-0000-0000-0000-000000000001");
    return {
      authenticated: true,
      isDemo: true,
      user: {
        id: demoMerchant.id,
        email: demoMerchant.email,
        user_metadata: {
          name: demoMerchant.name,
          company_name: demoMerchant.company_name,
          plan_tier: demoMerchant.plan_tier,
        },
      },
      merchant: demoMerchant,
    };
  }

  return {
    authenticated: false,
    isDemo: false,
    user: null,
    merchant: null,
  };
}

export function unauthorizedResponse(message = "Authentication required") {
  return NextResponse.json({ error: message }, { status: 401 });
}

export function demoReadOnlyResponse(
  message = "Demo mode is read-only for integration credentials. Sign up for a free account to save live API keys."
) {
  return NextResponse.json({ error: message, isDemoRestricted: true }, { status: 403 });
}

export const QUIET_HOURS_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const META_PHONE_ID_REGEX = /^\d{6,20}$/;

/**
 * Strict SSRF validator for Slack / Discord incoming webhook URLs.
 * Enforces HTTPS, no embedded credentials, no custom ports, exact host, and exact webhook path prefix.
 */
export function validateAlertWebhookUrl(rawUrl: string): { valid: boolean; error?: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { valid: false, error: "Invalid webhook URL format." };
  }

  if (parsed.protocol !== "https:") {
    return { valid: false, error: "Webhook URL must use HTTPS." };
  }
  if (parsed.username || parsed.password || parsed.port) {
    return { valid: false, error: "Webhook URL must not include credentials or custom ports." };
  }

  const host = parsed.hostname.toLowerCase();
  if (host === "hooks.slack.com" && parsed.pathname.startsWith("/services/")) {
    return { valid: true };
  }
  if ((host === "discord.com" || host === "discordapp.com") && parsed.pathname.startsWith("/api/webhooks/")) {
    return { valid: true };
  }

  return {
    valid: false,
    error: "Only official Slack (https://hooks.slack.com/services/...) or Discord (https://discord.com/api/webhooks/...) URLs are allowed.",
  };
}
