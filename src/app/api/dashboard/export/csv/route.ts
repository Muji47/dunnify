import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  getAuthenticatedMerchant,
  unauthorizedResponse,
  demoReadOnlyResponse,
} from "@/lib/auth";
import { DEV_TOOLS_ENABLED } from "@/lib/dev-tools";

export async function GET() {
  try {
    const auth = await getAuthenticatedMerchant();
    if (!auth.authenticated || !auth.merchant) {
      return unauthorizedResponse();
    }

    if (auth.isDemo) {
      return demoReadOnlyResponse(
        "CSV export is disabled in public Demo mode. Sign up for a free account to export your own recovery logs."
      );
    }

    const events = await db.listRecoveryEvents({
      merchant_id: auth.merchant.id,
      excludeTestEvents: !DEV_TOOLS_ENABLED,
    });

    const headers = [
      "Event ID",
      "Stripe Invoice ID",
      "Customer Name",
      "Customer Email",
      "Customer Phone",
      "Plan Tier",
      "Amount",
      "Currency",
      "Status",
      "Current Stage",
      "WhatsApp Opted Out",
      "Failure Reason",
      "Recovered At",
      "Created At",
    ];

    // Escape CSV quotes AND prevent Excel/Sheets formula injection (even with leading spaces/newlines)
    const escapeCsv = (val: any) => {
      if (val === null || val === undefined) return '""';
      let str = String(val);
      if (/^[=+\-@\t\r\n]/.test(str) || /^[=+\-@]/.test(str.trimStart())) {
        str = `'${str}`;
      }
      str = str.replace(/"/g, '""');
      return `"${str}"`;
    };

    const rows = events.map((ev) => [
      escapeCsv(ev.id),
      escapeCsv(ev.stripe_invoice_id),
      escapeCsv(ev.customer_name),
      escapeCsv(ev.customer_email),
      escapeCsv(ev.customer_phone || ""),
      escapeCsv(ev.plan_name),
      escapeCsv(ev.amount),
      escapeCsv(ev.currency),
      escapeCsv(ev.status),
      escapeCsv(ev.current_stage),
      escapeCsv(Boolean(ev.whatsapp_opted_out)),
      escapeCsv(ev.failure_reason),
      escapeCsv(ev.recovered_at || ""),
      escapeCsv(ev.created_at),
    ]);

    const csvContent = [headers.join(","), ...rows.map((r) => r.join(","))].join("\n");
    const dateStr = new Date().toISOString().split("T")[0];

    return new Response(csvContent, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="dunnify-recovery-report-${dateStr}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
