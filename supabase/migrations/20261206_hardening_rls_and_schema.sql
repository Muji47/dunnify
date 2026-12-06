-- =============================================================================
-- Dunnify Security Hardening Migration (2026-12-06)
-- 1. Ensures all merchant & recovery_events columns and OPTED_OUT check exist
-- 2. Re-enables strict Supabase Row-Level Security (RLS) on all tables
--    so the public browser anon key CANNOT dump merchant secrets or PII.
--    Server API routes use SUPABASE_SERVICE_ROLE_KEY (which bypasses RLS).
-- =============================================================================

-- 1. Schema completeness
ALTER TABLE IF EXISTS public.merchants
  ADD COLUMN IF NOT EXISTS stripe_restricted_key TEXT,
  ADD COLUMN IF NOT EXISTS slack_webhook_url TEXT,
  ADD COLUMN IF NOT EXISTS subscription_status TEXT DEFAULT 'trialing',
  ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS polar_customer_id TEXT,
  ADD COLUMN IF NOT EXISTS polar_subscription_id TEXT,
  ADD COLUMN IF NOT EXISTS current_period_end TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS monthly_recovery_limit NUMERIC(10, 2) DEFAULT 50000;

ALTER TABLE IF EXISTS public.recovery_events
  ADD COLUMN IF NOT EXISTS whatsapp_opted_out BOOLEAN DEFAULT false;

-- Ensure OPTED_OUT is permitted in status check constraint
ALTER TABLE IF EXISTS public.recovery_events
  DROP CONSTRAINT IF EXISTS recovery_events_status_check;

ALTER TABLE IF EXISTS public.recovery_events
  ADD CONSTRAINT recovery_events_status_check
  CHECK (status IN ('PENDING', 'RECOVERED', 'CHURNED', 'PHONE_MISSING', 'OPTED_OUT'));

-- Helpful performance indexes for indexed queries (avoids 1,000-row table scans)
CREATE INDEX IF NOT EXISTS idx_recovery_events_merchant_status ON public.recovery_events(merchant_id, status);
CREATE INDEX IF NOT EXISTS idx_recovery_events_merchant_phone ON public.recovery_events(merchant_id, customer_phone);
CREATE INDEX IF NOT EXISTS idx_dunning_messages_status_scheduled ON public.dunning_messages(status, scheduled_for);
CREATE INDEX IF NOT EXISTS idx_dunning_messages_external_id ON public.dunning_messages(message_id);

-- 2. Strict Row-Level Security (RLS)
ALTER TABLE public.merchants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.recovery_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dunning_messages ENABLE ROW LEVEL SECURITY;

-- Drop any legacy permissive policies if present
DROP POLICY IF EXISTS "merchants_self_select" ON public.merchants;
DROP POLICY IF EXISTS "recovery_events_tenant_select" ON public.recovery_events;
DROP POLICY IF EXISTS "dunning_messages_tenant_select" ON public.dunning_messages;

-- Authenticated Supabase users can only read their own tenant rows (and NEVER write directly from client;
-- all writes go through authenticated Next.js API routes using service_role).
-- Note: Even for SELECT on merchants, we do NOT grant anon/authenticated direct access to raw secrets
-- (API routes serve sanitized merchants via service_role). Only recovery_events & dunning_messages
-- need authenticated tenant-scoped SELECT so Supabase Realtime WebSockets work securely per tenant.
CREATE POLICY "recovery_events_tenant_select"
  ON public.recovery_events
  FOR SELECT
  TO authenticated
  USING (merchant_id = auth.uid());

CREATE POLICY "dunning_messages_tenant_select"
  ON public.dunning_messages
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.recovery_events re
      WHERE re.id = dunning_messages.recovery_event_id
        AND re.merchant_id = auth.uid()
    )
  );

NOTIFY pgrst, 'reload schema';
