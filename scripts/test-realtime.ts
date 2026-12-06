import { createClient } from "@supabase/supabase-js";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !anonKey || !serviceKey) {
  throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, or SUPABASE_SERVICE_ROLE_KEY.");
}

const client = createClient(url, anonKey);
const admin = createClient(url, serviceKey);

console.log("Listening for postgres_changes on recovery_events...");

let received = false;

const channel = client
  .channel("realtime-delivery-test")
  .on(
    "postgres_changes",
    { event: "*", schema: "public", table: "recovery_events" },
    (payload) => {
      console.log("🔥 REALTIME EVENT DELIVERED SUCCESSFULLY:", payload.eventType, (payload.new as any)?.stripe_invoice_id);
      received = true;
      process.exit(0);
    }
  )
  .subscribe(async (status) => {
    if (status === "SUBSCRIBED") {
      console.log("Channel subscribed! Inserting test event to verify replication...");
      const testInvoice = `in_rt_${Date.now()}`;
      const { data, error } = await admin.from("recovery_events").insert({
        stripe_invoice_id: testInvoice,
        stripe_customer_id: "cus_rt_test",
        customer_name: "Realtime Tester",
        customer_email: "rt@test.com",
        amount: 88,
        pay_token: `tok_rt_${Date.now()}`,
      }).select().single();

      if (error) {
        console.error("Admin insert error:", error);
      } else {
        console.log("Inserted test row:", data.stripe_invoice_id);
      }
    }
  });

setTimeout(() => {
  if (!received) {
    console.log("⚠️ Realtime event not received within 6 seconds. Table may need replication publication enabled in Supabase.");
    console.log("Run: ALTER PUBLICATION supabase_realtime ADD TABLE recovery_events;");
  }
  process.exit(received ? 0 : 1);
}, 6000);
