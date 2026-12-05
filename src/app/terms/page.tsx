import Link from "next/link";
import { Logo } from "@/components/brand/Logo";
import { FileText, ArrowLeft } from "lucide-react";

export const metadata = {
  title: "Terms of Service — Dunnify",
  description: "Terms and conditions governing use of the Dunnify payment recovery platform.",
};

export default function TermsOfServicePage() {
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
          <FileText className="w-3.5 h-3.5" />
          Merchant Agreement
        </div>
        <h1 className="text-3xl sm:text-4xl font-black text-slate-50 tracking-tight mb-2">
          Terms of Service
        </h1>
        <p className="text-xs text-slate-400 mb-10">
          Effective Date: December 5, 2026 • Dunnify Technologies
        </p>

        <div className="space-y-8 text-sm text-slate-300 leading-relaxed">
          <section>
            <h2 className="text-lg font-bold text-slate-50 mb-2">1. Acceptance of Terms</h2>
            <p>
              By creating an account or connecting your Stripe or Meta WhatsApp Business account to Dunnify, you agree to these Terms of Service. If you use Dunnify on behalf of a company, you represent that you have authority to bind that entity.
            </p>
          </section>

          <section>
            <h2 className="text-lg font-bold text-slate-50 mb-2">2. Description of Service</h2>
            <p>
              Dunnify provides automated billing recovery software that listens to Stripe failed-invoice webhooks and dispatches transactional WhatsApp and email reminders directing subscribers to update their payment method on Stripe&apos;s hosted checkout page.
            </p>
          </section>

          <section>
            <h2 className="text-lg font-bold text-slate-50 mb-2">3. Subscription Plans & Billing</h2>
            <p>
              Dunnify is offered on monthly recurring SaaS subscription plans (Starter at $79/mo, Growth at $149/mo, and Scale at $299/mo), with a 14-day free trial for new merchants. Subscriptions renew automatically unless canceled prior to the end of the current billing period.
            </p>
          </section>

          <section>
            <h2 className="text-lg font-bold text-slate-50 mb-2">4. Merchant Responsibilities & Acceptable Use</h2>
            <ul className="list-disc pl-6 mt-2 space-y-1 text-slate-400">
              <li>You warrant that you have lawful permission and subscriber consent to send transactional billing notifications to your customers.</li>
              <li>You agree not to use Dunnify for unsolicited marketing, spam, or messages violating Meta&apos;s WhatsApp Business Messaging Policy.</li>
              <li>You are responsible for safeguarding your account credentials and Stripe/WhatsApp API keys.</li>
            </ul>
          </section>

          <section>
            <h2 className="text-lg font-bold text-slate-50 mb-2">5. Limitation of Liability</h2>
            <p>
              Dunnify is provided &quot;as is&quot;. While we design for high reliability, we do not guarantee specific recovery percentages and are not liable for third-party outages (Stripe, Meta WhatsApp, telecom carriers) or indirect/consequential damages. Our total aggregate liability is capped at the subscription fees paid by you in the preceding 3 months.
            </p>
          </section>

          <section>
            <h2 className="text-lg font-bold text-slate-50 mb-2">6. Contact</h2>
            <p>
              Questions regarding these terms may be sent to{" "}
              <a href="mailto:support@dunnify.com" className="text-emerald-400 underline">
                support@dunnify.com
              </a>
              .
            </p>
          </section>
        </div>

        <div className="mt-12 pt-8 border-t border-white/[0.08] flex flex-wrap gap-6 text-xs text-slate-400">
          <Link href="/privacy" className="hover:text-emerald-400 transition">Privacy Policy</Link>
          <Link href="/refund-policy" className="hover:text-emerald-400 transition">Refund Policy</Link>
          <Link href="/" className="hover:text-emerald-400 transition">Dunnify Home</Link>
        </div>
      </main>
    </div>
  );
}
