import { NextRequest, NextResponse } from "next/server";
import { sendSlackTestPing } from "@/lib/slack";
import { db } from "@/lib/db";
import {
  getAuthenticatedMerchant,
  isMaskedSecret,
  unauthorizedResponse,
  demoReadOnlyResponse,
  validateAlertWebhookUrl,
} from "@/lib/auth";

export async function POST(req: NextRequest) {
  try {
    const auth = await getAuthenticatedMerchant();
    if (!auth.authenticated || !auth.merchant) {
      return unauthorizedResponse();
    }

    const body = await req.json().catch(() => ({}));
    const merchant = auth.merchant;

    if (auth.isDemo) {
      return demoReadOnlyResponse("Sign in with a real merchant account to test and save live Slack webhooks.");
    }

    const submittedUrl =
      typeof body.slackWebhookUrl === "string" && !isMaskedSecret(body.slackWebhookUrl)
        ? body.slackWebhookUrl.trim()
        : "";

    const webhookUrl = submittedUrl || merchant.slack_webhook_url || "";

    if (!webhookUrl) {
      return NextResponse.json(
        { error: "No Slack incoming webhook URL provided" },
        { status: 400 }
      );
    }

    // Strict SSRF safeguard: only allow official Slack /services/ or Discord /api/webhooks/ URLs
    const urlCheck = validateAlertWebhookUrl(webhookUrl);
    if (!urlCheck.valid) {
      return NextResponse.json({ error: urlCheck.error }, { status: 400 });
    }

    const result = await sendSlackTestPing(webhookUrl);
    if (result.success) {
      if (body.saveUrl) {
        await db.updateMerchantSettings(merchant.id, {
          slack_webhook_url: webhookUrl,
        });
      }
      return NextResponse.json({
        success: true,
        message: "Test notification sent to Slack successfully!",
      });
    } else {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
