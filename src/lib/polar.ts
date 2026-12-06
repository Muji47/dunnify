import crypto from "crypto";
import { Merchant } from "./db";

export type PlanTier = "starter" | "growth" | "scale";

export interface PlanDefinition {
  tier: PlanTier;
  name: string;
  priceMonthly: number;
  monthlyRecoveryLimit: number; // -1 = unlimited
  limitLabel: string;
  productId: string;
}

export function getPolarApiBase(): string {
  const env = (process.env.POLAR_ENV || "sandbox").toLowerCase();
  return env === "production"
    ? "https://api.polar.sh/v1"
    : "https://sandbox-api.polar.sh/v1";
}

export function getPlanConfig(): Record<PlanTier, PlanDefinition> {
  return {
    starter: {
      tier: "starter",
      name: "Dunnify Starter",
      priceMonthly: 79,
      monthlyRecoveryLimit: 10000,
      limitLabel: "Up to $10,000/mo recovered",
      productId:
        process.env.POLAR_PRODUCT_STARTER_ID ||
        "da3cb9cf-2a2d-4493-9a5a-a619477db63a",
    },
    growth: {
      tier: "growth",
      name: "Dunnify Growth",
      priceMonthly: 149,
      monthlyRecoveryLimit: 50000,
      limitLabel: "Up to $50,000/mo recovered",
      productId:
        process.env.POLAR_PRODUCT_GROWTH_ID ||
        "231326a8-2f4f-4adf-94b3-83d4703f3d2b",
    },
    scale: {
      tier: "scale",
      name: "Dunnify Scale",
      priceMonthly: 299,
      monthlyRecoveryLimit: -1,
      limitLabel: "Unlimited monthly recovery",
      productId:
        process.env.POLAR_PRODUCT_SCALE_ID ||
        "7d27fc47-6192-4073-aff7-fd658ad0b877",
    },
  };
}

export function resolvePlanTierByProductId(productId?: string | null): PlanTier {
  if (!productId) return "growth";
  const plans = getPlanConfig();
  if (productId === plans.starter.productId) return "starter";
  if (productId === plans.scale.productId) return "scale";
  return "growth";
}

/**
 * Evaluates whether a merchant currently has active dunning entitlement
 * (active paid subscription OR within their 14-day free trial).
 */
export function evaluateMerchantBilling(
  merchant: Merchant,
  monthlyRecoveredVolume?: number
): {
  canRunAutomation: boolean;
  status: string;
  trialDaysRemaining: number;
  plan: PlanDefinition;
  limitExceeded?: boolean;
} {
  const plans = getPlanConfig();
  const plan = plans[merchant.plan_tier || "growth"] || plans.growth;
  const status = merchant.subscription_status || "trialing";
  const effectiveLimit = merchant.monthly_recovery_limit ?? plan.monthlyRecoveryLimit;
  const limitExceeded =
    typeof monthlyRecoveredVolume === "number" &&
    effectiveLimit > 0 &&
    monthlyRecoveredVolume >= effectiveLimit;

  if (status === "active") {
    return {
      canRunAutomation: !limitExceeded,
      status: limitExceeded ? "limit_reached" : "active",
      trialDaysRemaining: 0,
      plan,
      limitExceeded,
    };
  }

  if (status === "trialing") {
    const createdMs = merchant.created_at ? new Date(merchant.created_at).getTime() : Date.now();
    const safeCreatedMs = Number.isFinite(createdMs) ? createdMs : Date.now();
    const parsedTrialEnd = merchant.trial_ends_at ? new Date(merchant.trial_ends_at).getTime() : NaN;
    const trialEnd = Number.isFinite(parsedTrialEnd)
      ? parsedTrialEnd
      : safeCreatedMs + 14 * 24 * 3600 * 1000;
    const msLeft = trialEnd - Date.now();
    const daysLeft = Math.max(0, Math.ceil(msLeft / (24 * 3600 * 1000)));
    return {
      canRunAutomation: msLeft > 0 && !limitExceeded,
      status: msLeft <= 0 ? "expired" : limitExceeded ? "limit_reached" : "trialing",
      trialDaysRemaining: daysLeft,
      plan,
      limitExceeded,
    };
  }

  return {
    canRunAutomation: false,
    status,
    trialDaysRemaining: 0,
    plan,
    limitExceeded,
  };
}

/**
 * Creates a hosted Polar.sh Checkout Session for a Dunnify monthly SaaS plan.
 */
export async function createPolarCheckoutSession(params: {
  planTier: PlanTier;
  merchantId: string;
  customerEmail: string;
  customerName?: string;
  successUrl?: string;
}): Promise<{ checkoutUrl: string; checkoutId: string }> {
  const token = process.env.POLAR_ACCESS_TOKEN;
  if (!token) {
    throw new Error("POLAR_ACCESS_TOKEN is not configured.");
  }

  const plans = getPlanConfig();
  const plan = plans[params.planTier] || plans.growth;
  const appUrl = (
    process.env.NEXT_PUBLIC_APP_URL || "https://dunnify.vercel.app"
  ).replace(/\/$/, "");

  const payload: Record<string, any> = {
    products: [plan.productId],
    success_url:
      params.successUrl ||
      `${appUrl}/dashboard?billing=success&plan=${plan.tier}&checkout_id={CHECKOUT_ID}`,
    metadata: {
      merchant_id: params.merchantId,
      plan_tier: plan.tier,
    },
  };

  if (params.customerName) {
    payload.customer_name = params.customerName;
  }
  if (params.customerEmail) {
    payload.customer_email = params.customerEmail;
  }

  let res = await fetch(`${getPolarApiBase()}/checkouts/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  let data = await res.json().catch(() => ({}));

  // Polar performs DNS MX validation on customer_email; if a demo/unverified domain fails 422,
  // retry without prefilling customer_email so the buyer enters their email directly on Checkout.
  if (res.status === 422 && payload.customer_email) {
    delete payload.customer_email;
    res = await fetch(`${getPolarApiBase()}/checkouts/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    data = await res.json().catch(() => ({}));
  }

  if (!res.ok || !data.url) {
    const detailMsg = Array.isArray(data.detail)
      ? data.detail.map((d: any) => d.msg || JSON.stringify(d)).join("; ")
      : data.detail;
    throw new Error(
      detailMsg || data.error_description || "Failed to create Polar checkout session."
    );
  }

  return {
    checkoutUrl: data.url,
    checkoutId: data.id,
  };
}

/**
 * Creates a Polar.sh Customer Portal session so paying clients can manage cards,
 * upgrade/downgrade plans, cancel, or download VAT invoices.
 */
export async function createPolarCustomerPortalSession(
  polarCustomerId: string
): Promise<{ portalUrl: string }> {
  const token = process.env.POLAR_ACCESS_TOKEN;
  if (!token) {
    throw new Error("POLAR_ACCESS_TOKEN is not configured.");
  }

  const res = await fetch(`${getPolarApiBase()}/customer-sessions/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      customer_id: polarCustomerId,
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.customer_portal_url) {
    throw new Error(
      data.detail || "Unable to open Polar Customer Billing Portal."
    );
  }

  return { portalUrl: data.customer_portal_url };
}

/**
 * Cryptographically verifies Polar Standard Webhooks HMAC-SHA256 signature.
 * Spec: HMAC-SHA256(secret, `${webhook-id}.${webhook-timestamp}.${rawBody}`)
 */
export function verifyPolarWebhookSignature(
  rawBody: string,
  webhookId: string | null,
  webhookTimestamp: string | null,
  webhookSignature: string | null
): boolean {
  const secret = process.env.POLAR_WEBHOOK_SECRET;
  if (!secret || !webhookId || !webhookTimestamp || !webhookSignature) {
    return false;
  }

  // Reject replay attacks older than 5 minutes
  const ts = parseInt(webhookTimestamp, 10);
  if (Number.isNaN(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) {
    return false;
  }

  // Standard Webhooks supports both raw base64 secrets (with optional whsec_ prefix)
  const rawSecretPart = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const candidateKeys = [
    Buffer.from(rawSecretPart, "base64"),
    Buffer.from(secret, "utf8"),
    Buffer.from(rawSecretPart, "utf8"),
  ];

  const signedContent = `${webhookId}.${webhookTimestamp}.${rawBody}`;
  const providedSigs = webhookSignature
    .split(" ")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => (part.startsWith("v1,") ? part.slice(3) : part));

  for (const keyBuf of candidateKeys) {
    const expectedSig = crypto
      .createHmac("sha256", keyBuf)
      .update(signedContent, "utf8")
      .digest("base64");

    for (const provided of providedSigs) {
      const a = Buffer.from(provided, "utf8");
      const b = Buffer.from(expectedSig, "utf8");
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        return true;
      }
    }
  }

  return false;
}
