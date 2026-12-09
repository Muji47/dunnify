import { createClient, SupabaseClient } from "@supabase/supabase-js";
import path from "path";
import fs from "fs";
import { isMerchantTestInvoice } from "./dev-tools";

// PostgREST LIKE pattern for merchant test invoices ("in_test_…"), with "_" escaped.
const MERCHANT_TEST_INVOICE_LIKE = "in\\_test\\_%";

export type RecoveryStatus = "PENDING" | "RECOVERED" | "CHURNED" | "PHONE_MISSING" | "OPTED_OUT";
export type MessageChannel = "whatsapp" | "email" | "sms";
export type MessageStatus = "scheduled" | "sent" | "delivered" | "read" | "failed" | "cancelled";
export type DunningStage = 1 | 2 | 3;

export type SubscriptionStatus = "trialing" | "active" | "past_due" | "canceled" | "expired";

export interface Merchant {
  id: string;
  name: string;
  email: string;
  company_name?: string;
  stripe_account_id?: string;
  stripe_webhook_secret?: string;
  stripe_restricted_key?: string;
  meta_whatsapp_phone_number_id?: string;
  meta_whatsapp_token?: string;
  slack_webhook_url?: string;
  plan_tier: "starter" | "growth" | "scale";
  subscription_status?: SubscriptionStatus;
  trial_ends_at?: string;
  polar_customer_id?: string;
  polar_subscription_id?: string;
  current_period_end?: string;
  monthly_recovery_limit?: number;
  quiet_hours_enabled: boolean;
  quiet_hours_start: string;
  quiet_hours_end: string;
  created_at: string;
  updated_at: string;
}

export interface RecoveryEvent {
  id: string;
  merchant_id?: string;
  stripe_invoice_id: string;
  stripe_customer_id: string;
  customer_name: string;
  customer_email: string;
  customer_phone?: string;
  whatsapp_opted_out?: boolean;
  amount: number;
  currency: string;
  status: RecoveryStatus;
  failure_reason: string;
  attempt_count: number;
  hosted_invoice_url?: string;
  pay_token: string;
  current_stage: DunningStage;
  plan_name: string;
  recovered_at?: string;
  created_at: string;
  updated_at: string;
}

export interface DunningMessage {
  id: string;
  recovery_event_id: string;
  stage: DunningStage;
  channel: MessageChannel;
  recipient: string;
  status: MessageStatus;
  message_id?: string;
  scheduled_for: string;
  sent_at?: string;
  body: string;
  action_url: string;
  error_message?: string;
  created_at: string;
}

export interface DashboardKPIs {
  totalRecoveredCash: number;
  recoveryRate: number;
  retainedARR: number;
  activePipelines: number;
  totalFailedVolume: number;
  totalAtRiskCustomers: number;
}

// -------------------------------------------------------------
// Persistent Disk Storage (dunnify_db.json)
// -------------------------------------------------------------
interface LocalDatabaseFile {
  merchants: Record<string, Merchant>;
  recovery_events: Record<string, RecoveryEvent>;
  dunning_messages: Record<string, DunningMessage>;
}

const defaultMerchant: Merchant = {
  id: "00000000-0000-0000-0000-000000000001",
  name: "Marcus Vance",
  email: "marcus@vancegrowth.io",
  company_name: "Vance Growth Media",
  plan_tier: "growth",
  quiet_hours_enabled: true,
  quiet_hours_start: "22:00",
  quiet_hours_end: "08:00",
  created_at: new Date(Date.now() - 30 * 86400000).toISOString(),
  updated_at: new Date().toISOString(),
};

const DB_FILE_PATH = path.resolve(process.cwd(), "dunnify_db.json");

function readDiskDb(): LocalDatabaseFile {
  try {
    if (fs.existsSync(DB_FILE_PATH)) {
      const content = fs.readFileSync(DB_FILE_PATH, "utf-8");
      return JSON.parse(content);
    }
  } catch (err) {
    console.warn("[Dunnify DB] Error reading disk DB, using fresh store:", err);
  }

  const initialDb: LocalDatabaseFile = {
    merchants: { [defaultMerchant.id]: defaultMerchant },
    recovery_events: {},
    dunning_messages: {},
  };
  writeDiskDb(initialDb);
  return initialDb;
}

function writeDiskDb(data: LocalDatabaseFile): void {
  try {
    fs.writeFileSync(DB_FILE_PATH, JSON.stringify(data, null, 2), "utf-8");
  } catch (err) {
    console.error("[Dunnify DB] Error persisting disk DB:", err);
  }
}

// Check if live Supabase is configured
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

export const supabase: SupabaseClient | null =
  supabaseUrl && supabaseKey ? createClient(supabaseUrl, supabaseKey) : null;

export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizePhoneDigits(phone?: string | null): string {
  if (!phone) return "";
  const digits = phone.replace(/[^0-9]/g, "");
  return digits.length >= 7 ? digits : "";
}

// -------------------------------------------------------------
// Database Access Layer (Unified API for Supabase / PostgreSQL / Disk DB)
// -------------------------------------------------------------
export const db = {
  // Merchant operations
  async getMerchantByIdOrNull(id?: string | null): Promise<Merchant | null> {
    if (!id || !UUID_REGEX.test(id)) return null;

    if (supabase) {
      const { data, error } = await supabase
        .from("merchants")
        .select("*")
        .eq("id", id)
        .maybeSingle();
      if (error) {
        console.error("[Dunnify DB] getMerchantByIdOrNull error:", error.message);
        return null;
      }
      return (data as Merchant) || null;
    }

    const disk = readDiskDb();
    return disk.merchants[id] || null;
  },

  async getMerchantByWhatsAppPhoneId(phoneNumberId?: string | null): Promise<Merchant | null> {
    if (!phoneNumberId || !/^\d{6,20}$/.test(phoneNumberId)) return null;

    if (supabase) {
      const { data, error } = await supabase
        .from("merchants")
        .select("*")
        .eq("meta_whatsapp_phone_number_id", phoneNumberId)
        .limit(1)
        .maybeSingle();
      if (!error && data) return data as Merchant;
      return null;
    }

    const disk = readDiskDb();
    for (const m of Object.values(disk.merchants)) {
      if (m.meta_whatsapp_phone_number_id === phoneNumberId) return m;
    }
    return null;
  },

  async getMerchant(id: string = defaultMerchant.id): Promise<Merchant> {
    const found = await this.getMerchantByIdOrNull(id);
    if (found) return found;

    if (supabase && id === defaultMerchant.id) {
      return defaultMerchant;
    }

    const disk = readDiskDb();
    return disk.merchants[id] || defaultMerchant;
  },

  async getMerchantByEmail(email: string): Promise<Merchant | null> {
    const normalized = email.trim().toLowerCase();
    if (!normalized) return null;

    if (supabase) {
      const { data, error } = await supabase
        .from("merchants")
        .select("*")
        .eq("email", normalized)
        .maybeSingle();
      if (!error && data) return data as Merchant;
      return null;
    }

    const disk = readDiskDb();
    for (const m of Object.values(disk.merchants)) {
      if (m.email.toLowerCase() === normalized) return m;
    }
    return null;
  },

  async createMerchant(merchantData: Partial<Merchant> & { email: string; name: string }): Promise<Merchant> {
    const normalizedEmail = merchantData.email.trim().toLowerCase();

    // Prevent duplicate signup from overwriting an existing merchant's plan/trial/credentials
    const existing = await this.getMerchantByEmail(normalizedEmail);
    if (existing) {
      return existing;
    }

    const id = merchantData.id || (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : defaultMerchant.id);
    const now = new Date().toISOString();

    const tier = merchantData.plan_tier || "growth";
    const defaultLimit = tier === "starter" ? 10000 : tier === "scale" ? -1 : 50000;
    const trialEnds =
      merchantData.trial_ends_at ||
      new Date(Date.now() + 14 * 24 * 3600 * 1000).toISOString();

    const newMerchant: Merchant = {
      id,
      name: merchantData.name,
      email: normalizedEmail,
      company_name: merchantData.company_name || `${merchantData.name}'s Company`,
      plan_tier: tier,
      subscription_status: merchantData.subscription_status || "trialing",
      trial_ends_at: trialEnds,
      monthly_recovery_limit: merchantData.monthly_recovery_limit ?? defaultLimit,
      quiet_hours_enabled: merchantData.quiet_hours_enabled ?? true,
      quiet_hours_start: merchantData.quiet_hours_start || "22:00",
      quiet_hours_end: merchantData.quiet_hours_end || "08:00",
      stripe_account_id: merchantData.stripe_account_id,
      stripe_webhook_secret: merchantData.stripe_webhook_secret,
      meta_whatsapp_phone_number_id: merchantData.meta_whatsapp_phone_number_id,
      meta_whatsapp_token: merchantData.meta_whatsapp_token,
      created_at: now,
      updated_at: now,
    };

    if (supabase) {
      const { data, error } = await supabase
        .from("merchants")
        .insert(newMerchant)
        .select()
        .single();
      if (!error && data) return data as Merchant;
      // Handle race condition on unique email gracefully without overwriting
      if (error?.code === "23505") {
        const raced = await this.getMerchantByEmail(normalizedEmail);
        if (raced) return raced;
      }
      throw new Error(`Failed to provision merchant record: ${error?.message || "unknown error"}`);
    }

    const disk = readDiskDb();
    disk.merchants[id] = newMerchant;
    writeDiskDb(disk);

    return newMerchant;
  },

  async updateMerchantSettings(id: string, updates: Partial<Merchant>): Promise<Merchant> {
    if (!UUID_REGEX.test(id)) {
      throw new Error("Invalid merchant ID.");
    }

    if (supabase) {
      const payload = {
        ...updates,
        updated_at: new Date().toISOString(),
      };
      const { data, error } = await supabase
        .from("merchants")
        .update(payload)
        .eq("id", id)
        .select()
        .single();
      if (error || !data) {
        throw new Error(`Failed to persist merchant settings: ${error?.message || "merchant not found"}`);
      }
      return data as Merchant;
    }

    const existing = await this.getMerchant(id);
    const updated = {
      ...existing,
      ...updates,
      updated_at: new Date().toISOString(),
    };
    const disk = readDiskDb();
    disk.merchants[id] = updated;
    writeDiskDb(disk);

    return updated;
  },

  // Recovery events operations
  async listRecoveryEvents(filter?: {
    merchant_id?: string;
    status?: RecoveryStatus;
    limit?: number;
    /** Drop events created by the dashboard's mock Stripe decline (in_test_…). */
    excludeTestEvents?: boolean;
  }): Promise<RecoveryEvent[]> {
    if (supabase) {
      let query = supabase
        .from("recovery_events")
        .select("*")
        .order("created_at", { ascending: false });
      if (filter?.merchant_id) {
        query = query.eq("merchant_id", filter.merchant_id);
      }
      if (filter?.excludeTestEvents) {
        query = query.not("stripe_invoice_id", "like", MERCHANT_TEST_INVOICE_LIKE);
      }
      if (filter?.status) {
        query = query.eq("status", filter.status);
      }
      if (filter?.limit) {
        query = query.limit(filter.limit);
      }
      const { data, error } = await query;
      if (error) {
        console.error("[Dunnify DB] listRecoveryEvents error:", error.message);
        return [];
      }
      return (data as RecoveryEvent[]) || [];
    }

    const disk = readDiskDb();
    let events = Object.values(disk.recovery_events).sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );

    if (filter?.merchant_id) {
      events = events.filter((e) => e.merchant_id === filter.merchant_id);
    }
    if (filter?.excludeTestEvents) {
      events = events.filter((e) => !isMerchantTestInvoice(e.stripe_invoice_id));
    }
    if (filter?.status) {
      events = events.filter((e) => e.status === filter.status);
    }
    if (filter?.limit) {
      events = events.slice(0, filter.limit);
    }

    return events;
  },

  async getRecoveryEventById(id: string): Promise<RecoveryEvent | null> {
    if (!UUID_REGEX.test(id)) return null;
    if (supabase) {
      const { data, error } = await supabase
        .from("recovery_events")
        .select("*")
        .eq("id", id)
        .maybeSingle();
      if (!error && data) return data as RecoveryEvent;
      return null;
    }

    const disk = readDiskDb();
    return disk.recovery_events[id] || null;
  },

  async getRecoveryEventByInvoiceId(
    invoiceId: string,
    merchantId?: string
  ): Promise<RecoveryEvent | null> {
    if (supabase) {
      let query = supabase
        .from("recovery_events")
        .select("*")
        .eq("stripe_invoice_id", invoiceId);
      if (merchantId) {
        query = query.eq("merchant_id", merchantId);
      }
      const { data, error } = await query.maybeSingle();
      if (!error && data) return data as RecoveryEvent;
      return null;
    }

    const disk = readDiskDb();
    for (const ev of Object.values(disk.recovery_events)) {
      if (ev.stripe_invoice_id === invoiceId && (!merchantId || ev.merchant_id === merchantId)) {
        return ev;
      }
    }

    return null;
  },

  async getRecoveryEventByToken(token: string): Promise<RecoveryEvent | null> {
    if (supabase) {
      const { data, error } = await supabase
        .from("recovery_events")
        .select("*")
        .eq("pay_token", token)
        .maybeSingle();
      if (!error && data) return data as RecoveryEvent;
      return null;
    }

    const disk = readDiskDb();
    for (const ev of Object.values(disk.recovery_events)) {
      if (ev.pay_token === token) return ev;
    }

    return null;
  },

  async createRecoveryEventIfNotExists(
    data: Omit<RecoveryEvent, "id" | "created_at" | "updated_at">
  ): Promise<{ event: RecoveryEvent; created: boolean }> {
    const id = (data as any).id || (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `00000000-0000-4000-8000-${Date.now().toString(16).padStart(12, "0")}`);
    const now = new Date().toISOString();
    const newEvent: RecoveryEvent = {
      ...data,
      id,
      created_at: now,
      updated_at: now,
    };

    if (supabase) {
      const { data: inserted, error } = await supabase
        .from("recovery_events")
        .insert(newEvent)
        .select()
        .single();
      if (!error && inserted) {
        return { event: inserted as RecoveryEvent, created: true };
      }
      // Atomic idempotency on parallel webhook race (unique constraint on stripe_invoice_id)
      if (error?.code === "23505") {
        const existing = await this.getRecoveryEventByInvoiceId(data.stripe_invoice_id);
        if (existing) {
          return { event: existing, created: false };
        }
      }
      throw new Error(`Failed to create recovery event: ${error?.message || "unknown error"}`);
    }

    const existing = await this.getRecoveryEventByInvoiceId(data.stripe_invoice_id);
    if (existing) {
      return { event: existing, created: false };
    }

    const disk = readDiskDb();
    disk.recovery_events[id] = newEvent;
    writeDiskDb(disk);

    return { event: newEvent, created: true };
  },

  async createRecoveryEvent(
    data: Omit<RecoveryEvent, "id" | "created_at" | "updated_at">
  ): Promise<RecoveryEvent> {
    const { event } = await this.createRecoveryEventIfNotExists(data);
    return event;
  },

  async updateRecoveryEvent(
    id: string,
    updates: Partial<RecoveryEvent>
  ): Promise<RecoveryEvent | null> {
    if (!UUID_REGEX.test(id)) return null;

    if (supabase) {
      const { data, error } = await supabase
        .from("recovery_events")
        .update({ ...updates, updated_at: new Date().toISOString() })
        .eq("id", id)
        .select()
        .maybeSingle();
      if (error) {
        console.error("[Dunnify DB] updateRecoveryEvent error:", error.message);
        throw new Error(`Failed to update recovery event: ${error.message}`);
      }
      return (data as RecoveryEvent) || null;
    }

    const existing = await this.getRecoveryEventById(id);
    if (!existing) return null;

    const updated: RecoveryEvent = {
      ...existing,
      ...updates,
      updated_at: new Date().toISOString(),
    };

    const disk = readDiskDb();
    disk.recovery_events[id] = updated;
    writeDiskDb(disk);

    return updated;
  },

  // Circuit Breaker: Cancels all pending dunning messages for an event
  async cancelPendingDunningMessages(eventId: string): Promise<number> {
    if (supabase) {
      const { data, error } = await supabase
        .from("dunning_messages")
        .update({ status: "cancelled" })
        .eq("recovery_event_id", eventId)
        .eq("status", "scheduled")
        .select("id");
      if (error) {
        console.error("[Dunnify DB] cancelPendingDunningMessages error:", error.message);
        return 0;
      }
      return data ? data.length : 0;
    }

    let cancelledCount = 0;
    const disk = readDiskDb();
    for (const msg of Object.values(disk.dunning_messages)) {
      if (msg.recovery_event_id === eventId && msg.status === "scheduled") {
        msg.status = "cancelled";
        cancelledCount++;
      }
    }
    writeDiskDb(disk);

    return cancelledCount;
  },

  // WhatsApp Compliance: Opts out customer by normalized E.164 phone scoped to merchant
  async optOutCustomerByPhone(
    phone: string,
    merchantId?: string
  ): Promise<{
    optedOutCount: number;
    cancelledMessagesCount: number;
    events: RecoveryEvent[];
  }> {
    const cleanDigits = normalizePhoneDigits(phone);
    if (!cleanDigits) {
      return { optedOutCount: 0, cancelledMessagesCount: 0, events: [] };
    }

    const scopedEvents = await this.listRecoveryEvents(
      merchantId ? { merchant_id: merchantId } : undefined
    );
    const matchedEvents = scopedEvents.filter((ev) => {
      const evDigits = normalizePhoneDigits(ev.customer_phone);
      return Boolean(evDigits) && evDigits === cleanDigits;
    });

    let cancelledMessagesCount = 0;
    const updatedEvents: RecoveryEvent[] = [];

    for (const ev of matchedEvents) {
      const updated = await this.updateRecoveryEvent(ev.id, {
        whatsapp_opted_out: true,
        status: ev.status === "PENDING" ? "OPTED_OUT" : ev.status,
      });
      if (updated) {
        updatedEvents.push(updated);
      }
      const cancelled = await this.cancelPendingDunningMessages(ev.id);
      cancelledMessagesCount += cancelled;
    }

    return {
      optedOutCount: matchedEvents.length,
      cancelledMessagesCount,
      events: updatedEvents,
    };
  },

  async isCustomerOptedOut(phone: string, merchantId?: string): Promise<boolean> {
    const cleanDigits = normalizePhoneDigits(phone);
    if (!cleanDigits) return false;

    if (supabase) {
      let query = supabase
        .from("recovery_events")
        .select("customer_phone")
        .eq("whatsapp_opted_out", true);
      if (merchantId) {
        query = query.eq("merchant_id", merchantId);
      }
      const { data, error } = await query;
      if (error || !data) return false;
      return data.some((ev: any) => normalizePhoneDigits(ev.customer_phone) === cleanDigits);
    }

    const allEvents = await this.listRecoveryEvents(
      merchantId ? { merchant_id: merchantId } : undefined
    );
    return allEvents.some((ev) => {
      if (!ev.whatsapp_opted_out) return false;
      return normalizePhoneDigits(ev.customer_phone) === cleanDigits;
    });
  },

  // Dunning message operations
  async createDunningMessage(
    data: Omit<DunningMessage, "id" | "created_at">
  ): Promise<DunningMessage> {
    const id = (data as any).id || (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `00000000-0000-4000-8000-${Date.now().toString(16).padStart(12, "0")}`);
    const now = new Date().toISOString();
    const newMsg: DunningMessage = {
      ...data,
      id,
      created_at: now,
    };

    if (supabase) {
      const { data: inserted, error } = await supabase
        .from("dunning_messages")
        .insert(newMsg)
        .select()
        .single();
      if (!error && inserted) return inserted as DunningMessage;
      throw new Error(`Failed to create dunning message: ${error?.message || "unknown error"}`);
    }

    const disk = readDiskDb();
    disk.dunning_messages[id] = newMsg;
    writeDiskDb(disk);

    return newMsg;
  },

  async getDunningMessageById(id: string): Promise<DunningMessage | null> {
    if (!UUID_REGEX.test(id)) return null;
    if (supabase) {
      const { data, error } = await supabase
        .from("dunning_messages")
        .select("*")
        .eq("id", id)
        .maybeSingle();
      if (!error && data) return data as DunningMessage;
      return null;
    }

    const disk = readDiskDb();
    return disk.dunning_messages[id] || null;
  },

  async getDunningMessageByExternalId(externalMessageId: string): Promise<DunningMessage | null> {
    if (!externalMessageId) return null;
    if (supabase) {
      const { data, error } = await supabase
        .from("dunning_messages")
        .select("*")
        .eq("message_id", externalMessageId)
        .limit(1)
        .maybeSingle();
      if (!error && data) return data as DunningMessage;
      return null;
    }

    const disk = readDiskDb();
    return Object.values(disk.dunning_messages).find((m) => m.message_id === externalMessageId) || null;
  },

  /**
   * One page of scheduled messages due at or before `cutoffIso`, oldest first.
   * Pass `merchantId` to scope the query to a single tenant (so another tenant's
   * backlog can never crowd it out), and `offset`/`limit` to page through the queue.
   */
  async listDueScheduledMessages(
    cutoffIso: string,
    options?: { merchantId?: string; offset?: number; limit?: number }
  ): Promise<DunningMessage[]> {
    const offset = Math.max(0, options?.offset ?? 0);
    const limit = Math.max(1, options?.limit ?? 100);
    const merchantId = options?.merchantId;

    if (supabase) {
      let query = supabase
        .from("dunning_messages")
        .select(merchantId ? "*, recovery_events!inner(merchant_id)" : "*")
        .eq("status", "scheduled")
        .lte("scheduled_for", cutoffIso);
      if (merchantId) {
        query = query.eq("recovery_events.merchant_id", merchantId);
      }
      const { data, error } = await query
        .order("scheduled_for", { ascending: true })
        .order("id", { ascending: true })
        .range(offset, offset + limit - 1);
      if (error) {
        console.error("[Dunnify DB] listDueScheduledMessages error:", error.message);
        return [];
      }
      // Drop the embedded join column so callers get plain DunningMessage rows.
      const rows = (data ?? []) as unknown as Array<DunningMessage & { recovery_events?: unknown }>;
      return rows.map((row) => {
        const msg = { ...row };
        delete msg.recovery_events;
        return msg as DunningMessage;
      });
    }

    const cutoffMs = new Date(cutoffIso).getTime();
    const disk = readDiskDb();
    return Object.values(disk.dunning_messages)
      .filter((m) => m.status === "scheduled" && new Date(m.scheduled_for).getTime() <= cutoffMs)
      .filter(
        (m) =>
          !merchantId || disk.recovery_events[m.recovery_event_id]?.merchant_id === merchantId
      )
      .sort(
        (a, b) =>
          new Date(a.scheduled_for).getTime() - new Date(b.scheduled_for).getTime() ||
          a.id.localeCompare(b.id)
      )
      .slice(offset, offset + limit);
  },

  /** Number of still-scheduled messages belonging to one merchant (no global cap). */
  async countScheduledMessagesForMerchant(merchantId: string): Promise<number> {
    if (supabase) {
      const { count, error } = await supabase
        .from("dunning_messages")
        .select("id, recovery_events!inner(merchant_id)", { count: "exact", head: true })
        .eq("status", "scheduled")
        .eq("recovery_events.merchant_id", merchantId);
      if (error) {
        console.error("[Dunnify DB] countScheduledMessagesForMerchant error:", error.message);
        return 0;
      }
      return count ?? 0;
    }

    const disk = readDiskDb();
    return Object.values(disk.dunning_messages).filter(
      (m) =>
        m.status === "scheduled" &&
        disk.recovery_events[m.recovery_event_id]?.merchant_id === merchantId
    ).length;
  },

  /**
   * Atomically claims a scheduled message for dispatch by moving it
   * `scheduled` → `sent` in a single conditional UPDATE. Only one caller can win,
   * so overlapping cron sweeps / QStash deliveries never send the same reminder twice.
   * Returns false if the message was already claimed, cancelled or processed.
   */
  async claimScheduledMessage(id: string): Promise<boolean> {
    if (!UUID_REGEX.test(id)) return false;
    const claimedAt = new Date().toISOString();

    if (supabase) {
      const { data, error } = await supabase
        .from("dunning_messages")
        .update({ status: "sent", sent_at: claimedAt })
        .eq("id", id)
        .eq("status", "scheduled")
        .select("id");
      if (error) {
        console.error("[Dunnify DB] claimScheduledMessage error:", error.message);
        return false;
      }
      return Array.isArray(data) && data.length === 1;
    }

    const disk = readDiskDb();
    const msg = disk.dunning_messages[id];
    if (!msg || msg.status !== "scheduled") return false;
    disk.dunning_messages[id] = { ...msg, status: "sent", sent_at: claimedAt };
    writeDiskDb(disk);
    return true;
  },

  async updateDunningMessage(
    id: string,
    updates: Partial<DunningMessage>
  ): Promise<DunningMessage | null> {
    if (!UUID_REGEX.test(id)) return null;
    if (supabase) {
      const { data, error } = await supabase
        .from("dunning_messages")
        .update(updates)
        .eq("id", id)
        .select()
        .maybeSingle();
      if (error) {
        console.error("[Dunnify DB] Supabase updateDunningMessage error:", error.message);
        return null;
      }
      return (data as DunningMessage) || null;
    }

    const disk = readDiskDb();
    if (disk.dunning_messages[id]) {
      disk.dunning_messages[id] = {
        ...disk.dunning_messages[id],
        ...updates,
      };
      writeDiskDb(disk);
      return disk.dunning_messages[id];
    }

    return null;
  },

  async getDunningMessagesForEvent(eventId: string): Promise<DunningMessage[]> {
    if (!UUID_REGEX.test(eventId)) return [];
    if (supabase) {
      const { data, error } = await supabase
        .from("dunning_messages")
        .select("*")
        .eq("recovery_event_id", eventId)
        .order("created_at", { ascending: true });
      if (!error && data) return data as DunningMessage[];
      return [];
    }

    const disk = readDiskDb();
    return Object.values(disk.dunning_messages)
      .filter((m) => m.recovery_event_id === eventId)
      .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
  },

  async listAllMessages(): Promise<DunningMessage[]> {
    if (supabase) {
      const { data } = await supabase
        .from("dunning_messages")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(500);
      if (data) return data as DunningMessage[];
      return [];
    }

    const disk = readDiskDb();
    return Object.values(disk.dunning_messages).sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );
  },

  async getMonthlyRecoveredVolume(merchantId: string): Promise<number> {
    const startOfMonth = new Date();
    startOfMonth.setUTCDate(1);
    startOfMonth.setUTCHours(0, 0, 0, 0);
    const startIso = startOfMonth.toISOString();

    if (supabase) {
      const { data, error } = await supabase
        .from("recovery_events")
        .select("amount")
        .eq("merchant_id", merchantId)
        .eq("status", "RECOVERED")
        .not("stripe_invoice_id", "like", MERCHANT_TEST_INVOICE_LIKE)
        .gte("recovered_at", startIso);
      if (error || !data) return 0;
      return data.reduce((sum: number, row: any) => sum + Number(row.amount || 0), 0);
    }

    // Test events never count toward the billable monthly recovered volume.
    const events = await this.listRecoveryEvents({
      merchant_id: merchantId,
      status: "RECOVERED",
      excludeTestEvents: true,
    });
    return events
      .filter((e) => (e.recovered_at || e.updated_at) >= startIso)
      .reduce((sum, e) => sum + Number(e.amount || 0), 0);
  },

  // Calculate live Merchant KPIs
  async getDashboardKPIs(
    merchantId?: string,
    options?: { excludeTestEvents?: boolean }
  ): Promise<DashboardKPIs> {
    const events = await this.listRecoveryEvents({
      ...(merchantId ? { merchant_id: merchantId } : {}),
      excludeTestEvents: options?.excludeTestEvents,
    });

    let totalRecoveredCash = 0;
    let totalFailedVolume = 0;
    let recoveredCount = 0;
    let pendingCount = 0;

    for (const ev of events) {
      totalFailedVolume += Number(ev.amount);
      if (ev.status === "RECOVERED") {
        totalRecoveredCash += Number(ev.amount);
        recoveredCount++;
      } else if (ev.status === "PENDING" || ev.status === "PHONE_MISSING") {
        pendingCount++;
      }
    }

    const recoveryRate = events.length > 0 ? (recoveredCount / events.length) * 100 : 0;
    const retainedARR = totalRecoveredCash * 12;

    return {
      totalRecoveredCash: Math.round(totalRecoveredCash),
      recoveryRate: Number(recoveryRate.toFixed(1)),
      retainedARR: Math.round(retainedARR),
      activePipelines: pendingCount,
      totalFailedVolume: Math.round(totalFailedVolume),
      totalAtRiskCustomers: events.length,
    };
  },
};
