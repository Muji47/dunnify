/**
 * Stage 1 Security & Multi-Tenancy Verification Suite
 * Tests against TEST_BASE_URL (defaults to http://localhost:3000).
 *
 * Refuses to run against a non-local host unless ALLOW_REMOTE_TARGET=1 is set,
 * so it can never hit production by accident.
 */
const BASE_URL = (process.env.TEST_BASE_URL || "http://localhost:3000").replace(/\/$/, "");

{
  const { hostname } = new URL(BASE_URL);
  const isLocal = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(hostname);
  if (!isLocal && process.env.ALLOW_REMOTE_TARGET !== "1") {
    console.error(
      `[ABORT] Refusing to run security checks against non-local host "${hostname}". ` +
        `Set ALLOW_REMOTE_TARGET=1 to target it deliberately.`
    );
    process.exit(1);
  }
}

async function assertStatus(label: string, res: Response, expected: number | number[]) {
  const allowed = Array.isArray(expected) ? expected : [expected];
  if (!allowed.includes(res.status)) {
    const body = await res.text().catch(() => "");
    throw new Error(`[FAIL] ${label}: expected HTTP ${allowed.join("/")}, got ${res.status} (${body.slice(0, 200)})`);
  }
  console.log(`  [PASS] ${label} -> HTTP ${res.status}`);
}

async function run() {
  console.log("===============================================================");
  console.log(`  DUNNIFY STAGE 1 SECURITY AUDIT AGAINST ${BASE_URL}`);
  console.log("===============================================================\n");

  // 1. Unauthenticated requests to ALL dashboard & scheduler routes MUST return 401
  console.log("[1] Verifying unauthenticated access is blocked (401)...");
  await assertStatus("GET /api/dashboard/stats (no auth)", await fetch(`${BASE_URL}/api/dashboard/stats`), 401);
  await assertStatus("GET /api/dashboard/export/csv (no auth)", await fetch(`${BASE_URL}/api/dashboard/export/csv`), 401);
  await assertStatus(
    "POST /api/dashboard/settings (no auth)",
    await fetch(`${BASE_URL}/api/dashboard/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stripe_restricted_key: "rk_hacked" }),
    }),
    401
  );
  await assertStatus(
    "POST /api/dashboard/trigger-test (no auth)",
    await fetch(`${BASE_URL}/api/dashboard/trigger-test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customerName: "Attacker" }),
    }),
    401
  );
  await assertStatus(
    "POST /api/dashboard/stripe/test-connection (no auth)",
    await fetch(`${BASE_URL}/api/dashboard/stripe/test-connection`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stripeRestrictedKey: "rk_test_dunnify_demo" }),
    }),
    401
  );
  await assertStatus(
    "POST /api/dashboard/slack/test-ping (no auth)",
    await fetch(`${BASE_URL}/api/dashboard/slack/test-ping`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slackWebhookUrl: "https://hooks.slack.com/services/T/B/X" }),
    }),
    401
  );
  await assertStatus(
    "POST /api/scheduler/dunning Time-Machine (no auth)",
    await fetch(`${BASE_URL}/api/scheduler/dunning`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ advanceHours: 96 }),
    }),
    401
  );
  await assertStatus(
    "GET /api/scheduler/dunning (no CRON_SECRET)",
    await fetch(`${BASE_URL}/api/scheduler/dunning`),
    401
  );

  // 2. Unsigned Stripe Webhook MUST be rejected (401)
  console.log("\n[2] Verifying unsigned Stripe webhook bypass is closed...");
  await assertStatus(
    "POST /api/webhooks/stripe (missing stripe-signature)",
    await fetch(`${BASE_URL}/api/webhooks/stripe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "invoice.payment_succeeded", data: { object: { id: "in_forged" } } }),
    }),
    401
  );

  // 3. Payment Forgery on real Stripe invoice MUST be blocked (403)
  console.log("\n[3] Verifying live Stripe invoice payment forgery is blocked (403)...");
  await assertStatus(
    "POST /api/pay/tok_qp8epdja_mx7h8ngv (real Stripe hosted invoice)",
    await fetch(`${BASE_URL}/api/pay/tok_qp8epdja_mx7h8ngv`, { method: "POST" }),
    403
  );

  // 4. Demo Mode MUST hide raw secrets and block credential writes (403)
  console.log("\n[4] Verifying Founder Demo Mode hides raw secrets & blocks writes...");
  const demoLoginRes = await fetch(`${BASE_URL}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ isDemo: true }),
  });
  await assertStatus("POST /api/auth/login (demo)", demoLoginRes, 200);
  const demoJson = await demoLoginRes.json();
  if (
    (demoJson.merchant?.stripe_restricted_key || "").includes("sk_test_") ||
    (demoJson.merchant?.meta_whatsapp_token || "").includes("EAG") ||
    (demoJson.merchant?.slack_webhook_url || "").includes("hooks.slack.com/services")
  ) {
    throw new Error("[FAIL] Demo login leaked raw production secrets!");
  }
  console.log("  [PASS] Demo login merchant payload contains ZERO raw secrets");

  const setCookie = demoLoginRes.headers.get("set-cookie") || "";
  const demoCookieHeader = setCookie.split(";")[0];

  const demoStatsRes = await fetch(`${BASE_URL}/api/dashboard/stats`, {
    headers: { Cookie: demoCookieHeader },
  });
  await assertStatus("GET /api/dashboard/stats (demo cookie)", demoStatsRes, 200);
  const demoStats = await demoStatsRes.json();
  if (
    demoStats.merchant?.stripe_restricted_key !== "" ||
    demoStats.merchant?.meta_whatsapp_token !== "" ||
    demoStats.merchant?.slack_webhook_url !== ""
  ) {
    throw new Error("[FAIL] Demo stats leaked masked/raw production secrets!");
  }
  console.log("  [PASS] Demo stats payload hides all production credentials");

  await assertStatus(
    "POST /api/dashboard/settings (demo write blocked)",
    await fetch(`${BASE_URL}/api/dashboard/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: demoCookieHeader },
      body: JSON.stringify({ stripe_restricted_key: "rk_overwrite_attempt" }),
    }),
    403
  );

  // 5. Legal Pages MUST return 200 OK
  console.log("\n[5] Verifying live Legal & Compliance pages...");
  await assertStatus("GET /privacy", await fetch(`${BASE_URL}/privacy`), 200);
  await assertStatus("GET /terms", await fetch(`${BASE_URL}/terms`), 200);
  await assertStatus("GET /refund-policy", await fetch(`${BASE_URL}/refund-policy`), 200);

  console.log("\n===============================================================");
  console.log("  ALL STAGE 1 SECURITY & COMPLIANCE CHECKS PASSED (100%)!      ");
  console.log("===============================================================");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
