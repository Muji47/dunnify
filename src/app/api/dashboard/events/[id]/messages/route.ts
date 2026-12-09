import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getAuthenticatedMerchant, unauthorizedResponse } from "@/lib/auth";
import { maskEventForDemo, maskMessageForDemo } from "@/lib/demo-mask";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await getAuthenticatedMerchant();
    if (!auth.authenticated || !auth.merchant) {
      return unauthorizedResponse();
    }

    const { id } = await params;
    const event = await db.getRecoveryEventById(id);

    if (!event) {
      return NextResponse.json({ error: "Event not found" }, { status: 404 });
    }

    // Strict multi-tenant isolation (fail closed on missing/null merchant_id)
    if (!event.merchant_id || event.merchant_id !== auth.merchant.id) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const messages = await db.getDunningMessagesForEvent(id);

    // The demo workspace is public: never return unmasked customer contact details.
    if (auth.isDemo) {
      return NextResponse.json({
        event: maskEventForDemo(event),
        messages: messages.map(maskMessageForDemo),
      });
    }

    return NextResponse.json({ event, messages });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
