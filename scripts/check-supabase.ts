import { createClient } from "@supabase/supabase-js";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");
}

const supabase = createClient(url, key);

async function check() {
  console.log("Checking Supabase tables at:", url);
  const { data, error } = await supabase.from("recovery_events").select("*").limit(1);

  if (error) {
    if (error.code === "PGRST205") {
      console.log("Status: Waiting for SQL migration to be run in Supabase SQL Editor...");
      console.log("Direct link: https://supabase.com/dashboard/project/ytleanepebzqmunjpwnt/sql/new");
    } else {
      console.error("Supabase Error:", error);
    }
    process.exit(1);
  }

  console.log("SUCCESS! recovery_events table is live in Supabase!");
  console.log("Current row count sample:", data?.length);

  // Check merchants table
  const { data: merchants, error: mError } = await supabase.from("merchants").select("*").limit(1);
  console.log("Merchants table check:", { count: merchants?.length, error: mError?.message });

  process.exit(0);
}

check();
