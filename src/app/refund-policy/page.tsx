import Link from "next/link";
import { Logo } from "@/components/brand/Logo";
import { RefreshCw, ArrowLeft } from "lucide-react";

export const metadata = {
  title: "Refund Policy — Dunnify",
  description: "Dunnify SaaS subscription cancellation and refund policy.",
};

export default function RefundPolicyPage() {
  return (
    <div className="min-h-screen bg-[#080F1C] text-slate-200 selection:bg-emerald-500 selection:text-black">
      <header className="border-b border-white/[0.08] bg-[#080F1C]/80 backdrop-blur-md sticky top-0 z-20">
        <div className="max-w-4xl mx-auto px-6 py-4 flex items-center justify-between">
          <Link href="/">
            <Logo size="sm" />
          </Link>
          <Link
            href="/"
            className="text-xs font-medium text-slate-400 hover:text-white transition flex items-center gap-1.5"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Back to Home
          </Link>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-6 py-12 sm:py-16">
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 mb-4">
          <RefreshCw className="w-3.5 h-3.5" />
          Fair Billing Guarantee
        </div>
        <h1 className="text-3xl sm:text-4xl font-black text-slate-50 tracking-tight mb-2">
          Refund & Cancellation Policy
        </h1>
        <p className="text-xs text-slate-400 mb-10">
          Effective Date: December 5, 2026 • Dunnify Technologies
        </p>

        <div className="space-y-8 text-sm text-slate-300 leading-relaxed">
          <section>
            <h2 className="text-lg font-bold text-slate-50 mb-2">1. 14-Day Free Trial</h2>
            <p>
              All new Dunnify merchant workspaces include a 14-day free trial so you can connect Stripe, test WhatsApp recovery alerts, and evaluate ROI before your first recurring charge.
            </p>
          </section>

          <section>
            <h2 className="text-lg font-bold text-slate-50 mb-2">2. 14-Day Money-Back Guarantee</h2>
            <p>
              If Dunnify does not recover more failed subscription revenue than your subscription fee during your first 14 days as a paid subscriber, email{" "}
              <a href="mailto:support@dunnify.com" className="text-emerald-400 underline">
                support@dunnify.com
              </a>{" "}
              within 14 days of your first charge for a full 100% refund — no questions asked.
            </p>
          </section>

          <section>
            <h2 className="text-lg font-bold text-slate-50 mb-2">3. Canceling Your Subscription</h2>
            <p>
              You may cancel your subscription at any time from your Billing Portal or by emailing support. Cancellation takes effect at the end of your current billing period, and you will not be charged again.
            </p>
          </section>

          <section>
            <h2 className="text-lg font-bold text-slate-50 mb-2">4. Duplicate or Billing Errors</h2>
            <p>
              If you believe you were charged in error or experienced a duplicate charge, contact{" "}
              <a href="mailto:support@dunnify.com" className="text-emerald-400 underline">
                support@dunnify.com
              </a>{" "}
              and we will review and issue a refund within 5 business days.
            </p>
          </section>
        </div>

        <div className="mt-12 pt-8 border-t border-white/[0.08] flex flex-wrap gap-6 text-xs text-slate-400">
          <Link href="/privacy" className="hover:text-emerald-400 transition">Privacy Policy</Link>
          <Link href="/terms" className="hover:text-emerald-400 transition">Terms of Service</Link>
          <Link href="/" className="hover:text-emerald-400 transition">Dunnify Home</Link>
        </div>
      </main>
    </div>
  );
}
