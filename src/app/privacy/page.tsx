import Link from "next/link";
import { Logo } from "@/components/brand/Logo";
import { ShieldCheck, ArrowLeft } from "lucide-react";

export const metadata = {
  title: "Privacy Policy — Dunnify",
  description: "How Dunnify collects, processes, and protects merchant and subscriber billing recovery data.",
};

export default function PrivacyPolicyPage() {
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
          <ShieldCheck className="w-3.5 h-3.5" />
          Legal & Data Compliance
        </div>
        <h1 className="text-3xl sm:text-4xl font-black text-slate-50 tracking-tight mb-2">
          Privacy Policy
        </h1>
        <p className="text-xs text-slate-400 mb-10">
          Effective Date: December 5, 2026 • Dunnify Technologies
        </p>

        <div className="space-y-8 text-sm text-slate-300 leading-relaxed">
          <section>
            <h2 className="text-lg font-bold text-slate-50 mb-2">1. Information We Collect</h2>
            <p>
              Dunnify (&quot;we&quot;, &quot;our&quot;, or &quot;us&quot;) provides automated failed-payment recovery software for subscription businesses (&quot;Merchants&quot;). We collect:
            </p>
            <ul className="list-disc pl-6 mt-2 space-y-1 text-slate-400">
              <li><strong className="text-slate-200">Merchant Account Data:</strong> Name, business name, email address, subscription tier, and integration credentials (scoped Stripe keys, Meta WhatsApp identifiers, and Slack webhook URLs).</li>
              <li><strong className="text-slate-200">Invoice Recovery Data:</strong> Failed invoice IDs, amounts, currencies, customer names, email addresses, and phone numbers strictly necessary to send billing recovery notices on behalf of the Merchant.</li>
              <li><strong className="text-slate-200">Payment Security:</strong> Dunnify never collects, stores, or processes raw credit card numbers or CVV codes. All payment transactions occur directly on Stripe&apos;s PCI-DSS Level 1 compliant hosted checkout infrastructure.</li>
            </ul>
          </section>

          <section>
            <h2 className="text-lg font-bold text-slate-50 mb-2">2. How We Use Information</h2>
            <p>
              We process data exclusively to deliver transactional billing alerts via WhatsApp Cloud API and fallback email, enforce quiet hours and STOP opt-out preferences, prevent duplicate dunning notices via our Circuit Breaker, and provide real-time recovery analytics to each Merchant.
            </p>
          </section>

          <section>
            <h2 className="text-lg font-bold text-slate-50 mb-2">3. WhatsApp Opt-Out & Messaging Compliance</h2>
            <p>
              Every WhatsApp billing alert includes a clear opt-out instruction (&quot;Reply STOP to unsubscribe&quot;). When a subscriber replies STOP, UNSUBSCRIBE, or CANCEL, Dunnify immediately suppresses all future WhatsApp messages for that phone number and routes required billing notices to email.
            </p>
          </section>

          <section>
            <h2 className="text-lg font-bold text-slate-50 mb-2">4. Data Isolation, Security & Sub-Processors</h2>
            <p>
              Merchant workspaces are logically isolated by tenant ID. We rely on industry-standard infrastructure sub-processors including Supabase (PostgreSQL database & authentication), Vercel (cloud hosting), Meta Platforms (WhatsApp Cloud API), Stripe (merchant invoice verification), and Resend (transactional email fallback).
            </p>
          </section>

          <section>
            <h2 className="text-lg font-bold text-slate-50 mb-2">5. Data Retention & Deletion</h2>
            <p>
              Merchants may request full deletion of their workspace data or individual subscriber records at any time by contacting{" "}
              <a href="mailto:support@dunnify.com" className="text-emerald-400 underline">
                support@dunnify.com
              </a>
              . Requests are fulfilled within 14 business days.
            </p>
          </section>
        </div>

        <div className="mt-12 pt-8 border-t border-white/[0.08] flex flex-wrap gap-6 text-xs text-slate-400">
          <Link href="/terms" className="hover:text-emerald-400 transition">Terms of Service</Link>
          <Link href="/refund-policy" className="hover:text-emerald-400 transition">Refund Policy</Link>
          <Link href="/" className="hover:text-emerald-400 transition">Dunnify Home</Link>
        </div>
      </main>
    </div>
  );
}
