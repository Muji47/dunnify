/**
 * Developer / QA tooling switch.
 *
 * Simulation controls (Time-Machine, mock Stripe decline, manual "Settle") are
 * test utilities. They must never be reachable by real merchants in production:
 * Time-Machine fires real Stage 2/3 reminders to real customers early, and mock
 * declines send real WhatsApp messages and pollute revenue/billing figures.
 *
 * Enable only in local/staging by setting NEXT_PUBLIC_DUNNIFY_DEV_TOOLS="true".
 * The NEXT_PUBLIC_ prefix lets the dashboard hide the UI; API routes check the
 * same flag so the endpoints are closed too, not just the buttons.
 */
export const DEV_TOOLS_ENABLED = process.env.NEXT_PUBLIC_DUNNIFY_DEV_TOOLS === "true";

/** Invoice IDs created by the dashboard's mock Stripe decline (merchant test events). */
export const MERCHANT_TEST_INVOICE_PREFIX = "in_test_";

/** Invoice IDs that may be settled without Stripe (merchant tests, landing simulator, demo seed). */
const SIMULATED_INVOICE_REGEX = /^in_(test|sim|demo)_/;

export function isMerchantTestInvoice(invoiceId?: string | null): boolean {
  return Boolean(invoiceId && invoiceId.startsWith(MERCHANT_TEST_INVOICE_PREFIX));
}

export function isSimulatedInvoice(invoiceId?: string | null): boolean {
  return Boolean(invoiceId && SIMULATED_INVOICE_REGEX.test(invoiceId));
}
