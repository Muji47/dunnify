"use client";

import { useEffect, useMemo, useState } from "react";
import { BarChart3, MessageSquare, Mail, Sparkles, TrendingUp, Zap } from "lucide-react";

interface RecoveryAnalyticsProps {
  events: any[];
  kpis: {
    totalRecoveredCash: number;
    recoveryRate: number;
    retainedARR: number;
    activePipelines: number;
    totalFailedVolume?: number;
  };
}

interface DayBucket {
  key: string;
  label: string;
  recoveredCash: number;
  atRiskCash: number;
  recoveredCount: number;
  failedCount: number;
}

export function RecoveryAnalytics({ events, kpis }: RecoveryAnalyticsProps) {
  const [hoveredDay, setHoveredDay] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<"trend" | "channels">("trend");
  const [anchorDateIso, setAnchorDateIso] = useState<string | null>(null);

  useEffect(() => {
    setAnchorDateIso(new Date().toISOString().slice(0, 10));
  }, []);

  // Compute 7-day rolling revenue buckets from live recovery_events
  const dayBuckets = useMemo<DayBucket[]>(() => {
    const map = new Map<string, DayBucket>();

    // Determine anchor date from client clock (post-hydration) or latest event timestamp
    const latestEventDate = (events || [])
      .map((ev) => ev.recovered_at || ev.created_at)
      .filter(Boolean)
      .sort()
      .pop();

    const baseIso =
      anchorDateIso ||
      (latestEventDate ? String(latestEventDate).slice(0, 10) : "2026-12-05");
    const today = new Date(`${baseIso}T12:00:00.000Z`);
    const dates: Date[] = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(today);
      d.setUTCDate(today.getUTCDate() - i);
      dates.push(d);
    }

    for (const d of dates) {
      const key = d.toISOString().slice(0, 10);
      const label = d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
      map.set(key, {
        key,
        label,
        recoveredCash: 0,
        atRiskCash: 0,
        recoveredCount: 0,
        failedCount: 0,
      });
    }

    // If events fall outside the rolling 7 days, fold earlier activity into the first bucket or build dynamic buckets
    const buckets = Array.from(map.values());
    const oldestKey = buckets[0]?.key || "";

    for (const ev of events || []) {
      const rawDate = ev.recovered_at || ev.created_at;
      const evKey = rawDate ? new Date(rawDate).toISOString().slice(0, 10) : buckets[buckets.length - 1].key;
      const target = map.get(evKey) || (evKey < oldestKey ? buckets[0] : buckets[buckets.length - 1]);
      if (!target) continue;

      const amt = Number(ev.amount || 0);
      target.failedCount += 1;
      if (ev.status === "RECOVERED") {
        target.recoveredCash += amt;
        target.recoveredCount += 1;
      } else {
        target.atRiskCash += amt;
      }
    }

    return buckets;
  }, [events, anchorDateIso]);

  const maxDayTotal = useMemo(() => {
    const maxVal = Math.max(
      ...dayBuckets.map((b) => b.recoveredCash + b.atRiskCash),
      100
    );
    return Math.ceil(maxVal / 100) * 100;
  }, [dayBuckets]);

  // Compute 3-stage recovery funnel attribution
  const stageStats = useMemo(() => {
    const recoveredEvents = (events || []).filter((e) => e.status === "RECOVERED");
    const totalRecoveredCount = recoveredEvents.length;

    const stages = [
      {
        stage: 1,
        title: "Stage 1 · Instant WhatsApp",
        timing: "< 60 seconds",
        color: "bg-emerald-500",
        badgeClass: "text-emerald-400 bg-emerald-500/10 border-emerald-500/20",
      },
      {
        stage: 2,
        title: "Stage 2 · Gentle Reminder",
        timing: "+48 hours",
        color: "bg-teal-400",
        badgeClass: "text-teal-300 bg-teal-500/10 border-teal-500/20",
      },
      {
        stage: 3,
        title: "Stage 3 · Final Notice",
        timing: "+96 hours",
        color: "bg-cyan-400",
        badgeClass: "text-cyan-300 bg-cyan-500/10 border-cyan-500/20",
      },
    ];

    return stages.map((s) => {
      const matched = recoveredEvents.filter((e) => Number(e.current_stage || 1) === s.stage);
      const cash = matched.reduce((acc, e) => acc + Number(e.amount || 0), 0);
      const pct =
        totalRecoveredCount > 0
          ? Math.round((matched.length / totalRecoveredCount) * 100)
          : 0;
      return {
        ...s,
        count: matched.length,
        cash,
        pct,
      };
    });
  }, [events]);

  // Channel split stats (WhatsApp vs Email Fallback / Opted-Out)
  const channelStats = useMemo(() => {
    const list = events || [];
    const whatsappEvents = list.filter(
      (e) => e.customer_phone && !e.whatsapp_opted_out && e.status !== "PHONE_MISSING" && e.status !== "OPTED_OUT"
    );
    const emailFallbackEvents = list.filter(
      (e) => !e.customer_phone || e.whatsapp_opted_out || e.status === "PHONE_MISSING" || e.status === "OPTED_OUT"
    );

    const waRecovered = whatsappEvents.filter((e) => e.status === "RECOVERED");
    const emRecovered = emailFallbackEvents.filter((e) => e.status === "RECOVERED");

    return {
      waTotal: whatsappEvents.length,
      waRecoveredCount: waRecovered.length,
      waRecoveredCash: waRecovered.reduce((s, e) => s + Number(e.amount || 0), 0),
      waRate: whatsappEvents.length
        ? Math.round((waRecovered.length / whatsappEvents.length) * 100)
        : 0,
      emTotal: emailFallbackEvents.length,
      emRecoveredCount: emRecovered.length,
      emRecoveredCash: emRecovered.reduce((s, e) => s + Number(e.amount || 0), 0),
      emRate: emailFallbackEvents.length
        ? Math.round((emRecovered.length / emailFallbackEvents.length) * 100)
        : 0,
    };
  }, [events]);

  const emailIndustryBenchmark = 22;
  const liveRate = Number(kpis.recoveryRate || 0);
  const liftMultiplier =
    liveRate > 0 ? (liveRate / emailIndustryBenchmark).toFixed(1) : "3.8";

  const activeBucket =
    dayBuckets.find((b) => b.key === hoveredDay) ||
    [...dayBuckets].reverse().find((b) => b.recoveredCash + b.atRiskCash > 0) ||
    dayBuckets[dayBuckets.length - 1];

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 mb-8">
      {/* LEFT PANEL (7 cols): Revenue Recovery Trend & Channel Split */}
      <div className="lg:col-span-7 bg-[#111C2E] border border-white/[0.08] rounded-2xl p-5 sm:p-6 shadow-xl flex flex-col justify-between">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-5">
          <div>
            <h2 className="text-sm sm:text-base font-bold text-slate-50 flex items-center gap-2">
              <BarChart3 className="w-4 h-4 text-emerald-400" />
              Recovery Velocity & Revenue Saved
            </h2>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Live comparison of recovered cash vs. at-risk declined volume
            </p>
          </div>

          <div className="flex items-center bg-[#080F1C] p-1 rounded-xl border border-white/[0.08] self-start">
            <button
              type="button"
              onClick={() => setActiveView("trend")}
              className={`px-3 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer ${
                activeView === "trend"
                  ? "bg-emerald-500 text-black"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              7-Day Trend
            </button>
            <button
              type="button"
              onClick={() => setActiveView("channels")}
              className={`px-3 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer ${
                activeView === "channels"
                  ? "bg-emerald-500 text-black"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Channel Split
            </button>
          </div>
        </div>

        {activeView === "trend" ? (
          <>
            {/* Interactive Metric Callout Strip */}
            <div className="grid grid-cols-3 gap-3 mb-5 bg-[#080F1C] border border-white/[0.06] rounded-xl p-3">
              <div>
                <div className="text-[10px] text-slate-400 uppercase tracking-wider">
                  {activeBucket?.label || "Today"}
                </div>
                <div className="text-sm font-bold text-slate-100 mt-0.5">
                  {activeBucket?.failedCount || 0} invoice{(activeBucket?.failedCount || 0) === 1 ? "" : "s"}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-emerald-400/80 uppercase tracking-wider flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" /> Recovered
                </div>
                <div className="text-sm font-black font-mono text-emerald-400 mt-0.5">
                  ${(activeBucket?.recoveredCash || 0).toLocaleString()}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-rose-400/80 uppercase tracking-wider flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-rose-400" /> At-Risk
                </div>
                <div className="text-sm font-black font-mono text-rose-300 mt-0.5">
                  ${(activeBucket?.atRiskCash || 0).toLocaleString()}
                </div>
              </div>
            </div>

            {/* Responsive Bar Visualization */}
            <div className="h-44 flex items-end justify-between gap-2 sm:gap-3 pt-4 pb-1 px-1">
              {dayBuckets.map((bucket) => {
                const recoveredPct = Math.min(
                  100,
                  Math.round((bucket.recoveredCash / maxDayTotal) * 100)
                );
                const atRiskPct = Math.min(
                  100 - recoveredPct,
                  Math.round((bucket.atRiskCash / maxDayTotal) * 100)
                );
                const isSelected = activeBucket?.key === bucket.key;

                return (
                  <div
                    key={bucket.key}
                    onMouseEnter={() => setHoveredDay(bucket.key)}
                    onFocus={() => setHoveredDay(bucket.key)}
                    className="flex-1 flex flex-col items-center h-full justify-end group cursor-pointer"
                  >
                    <div className="w-full max-w-[44px] h-full flex flex-col justify-end items-center relative">
                      {/* Hover total label */}
                      <div
                        className={`text-[10px] font-mono mb-1 transition ${
                          isSelected
                            ? "text-emerald-300 font-bold opacity-100"
                            : "text-slate-500 opacity-0 group-hover:opacity-100"
                        }`}
                      >
                        {bucket.recoveredCash + bucket.atRiskCash > 0
                          ? `$${(bucket.recoveredCash + bucket.atRiskCash).toLocaleString()}`
                          : "—"}
                      </div>

                      {/* Stacked Bar Track */}
                      <div
                        className={`w-full flex-1 bg-[#080F1C] rounded-xl border p-1 flex flex-col justify-end overflow-hidden transition ${
                          isSelected
                            ? "border-emerald-500/40 shadow-lg shadow-emerald-500/10"
                            : "border-white/[0.06] group-hover:border-white/[0.14]"
                        }`}
                      >
                        {bucket.atRiskCash > 0 && (
                          <div
                            style={{ height: `${Math.max(atRiskPct, 6)}%` }}
                            className="w-full rounded-t-md bg-gradient-to-t from-rose-500/70 to-rose-400/80 mb-0.5 transition-all duration-500"
                            title={`At-Risk: $${bucket.atRiskCash}`}
                          />
                        )}
                        {bucket.recoveredCash > 0 && (
                          <div
                            style={{ height: `${Math.max(recoveredPct, 8)}%` }}
                            className="w-full rounded-md bg-gradient-to-t from-emerald-600 to-emerald-400 transition-all duration-500"
                            title={`Recovered: $${bucket.recoveredCash}`}
                          />
                        )}
                        {bucket.recoveredCash === 0 && bucket.atRiskCash === 0 && (
                          <div className="w-full h-1 rounded-full bg-white/[0.05]" />
                        )}
                      </div>
                    </div>

                    <span
                      className={`text-[10px] mt-2 font-mono ${
                        isSelected ? "text-slate-100 font-bold" : "text-slate-500"
                      }`}
                    >
                      {bucket.label}
                    </span>
                  </div>
                );
              })}
            </div>
          </>
        ) : (
          /* Channel Split View */
          <div className="space-y-4 my-auto py-2">
            <div className="p-4 rounded-xl bg-[#080F1C] border border-emerald-500/20">
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2 text-xs font-bold text-slate-100">
                  <MessageSquare className="w-4 h-4 text-emerald-400" />
                  WhatsApp Primary Engine
                </div>
                <span className="text-xs font-mono font-bold text-emerald-400">
                  {channelStats.waRate}% Recovery Rate
                </span>
              </div>
              <div className="w-full h-2.5 bg-white/[0.06] rounded-full overflow-hidden mb-2">
                <div
                  style={{ width: `${Math.max(channelStats.waRate, 4)}%` }}
                  className="h-full bg-gradient-to-r from-emerald-500 to-teal-400 rounded-full transition-all duration-500"
                />
              </div>
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>
                  {channelStats.waRecoveredCount} of {channelStats.waTotal} invoices settled
                </span>
                <span className="font-mono text-emerald-300 font-semibold">
                  +${channelStats.waRecoveredCash.toLocaleString()} saved
                </span>
              </div>
            </div>

            <div className="p-4 rounded-xl bg-[#080F1C] border border-white/[0.08]">
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2 text-xs font-bold text-slate-200">
                  <Mail className="w-4 h-4 text-indigo-400" />
                  Emergency Email Fallback (No Phone / Opt-Out)
                </div>
                <span className="text-xs font-mono font-bold text-indigo-300">
                  {channelStats.emRate}% Recovery Rate
                </span>
              </div>
              <div className="w-full h-2.5 bg-white/[0.06] rounded-full overflow-hidden mb-2">
                <div
                  style={{ width: `${Math.max(channelStats.emRate, 4)}%` }}
                  className="h-full bg-gradient-to-r from-indigo-500 to-sky-400 rounded-full transition-all duration-500"
                />
              </div>
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>
                  {channelStats.emRecoveredCount} of {channelStats.emTotal} invoices settled
                </span>
                <span className="font-mono text-indigo-300 font-semibold">
                  +${channelStats.emRecoveredCash.toLocaleString()} saved
                </span>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* RIGHT PANEL (5 cols): 3-Stage Conversion Funnel & Benchmark */}
      <div className="lg:col-span-5 bg-[#111C2E] border border-white/[0.08] rounded-2xl p-5 sm:p-6 shadow-xl flex flex-col justify-between">
        <div>
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-sm sm:text-base font-bold text-slate-50 flex items-center gap-2">
                <Zap className="w-4 h-4 text-emerald-400" />
                Stage-by-Stage Funnel
              </h2>
              <p className="text-[11px] text-slate-400 mt-0.5">
                Where recovered payments convert across your 3 nudges
              </p>
            </div>
            <span className="text-[10px] font-bold uppercase px-2 py-1 rounded-lg bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
              Live Attribution
            </span>
          </div>

          <div className="space-y-3.5">
            {stageStats.map((s) => (
              <div
                key={s.stage}
                className="p-3 rounded-xl bg-[#080F1C] border border-white/[0.06]"
              >
                <div className="flex items-center justify-between text-xs mb-1.5">
                  <span className="font-semibold text-slate-200">{s.title}</span>
                  <span className={`text-[10px] font-mono px-2 py-0.5 rounded-md border ${s.badgeClass}`}>
                    {s.timing}
                  </span>
                </div>
                <div className="w-full h-2 bg-white/[0.05] rounded-full overflow-hidden mb-1.5">
                  <div
                    style={{ width: `${Math.max(s.pct, s.count > 0 ? 8 : 0)}%` }}
                    className={`h-full ${s.color} rounded-full transition-all duration-500`}
                  />
                </div>
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span>
                    <strong className="text-slate-200 font-mono">{s.pct}%</strong> of recoveries ({s.count} paid)
                  </span>
                  <span className="font-mono text-emerald-400 font-bold">
                    +${s.cash.toLocaleString()}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* WhatsApp vs Industry Email Benchmark */}
        <div className="mt-5 pt-4 border-t border-white/[0.08]">
          <div className="flex items-center justify-between text-xs mb-2">
            <span className="font-semibold text-slate-300 flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
              Dunnify vs. Email-Only Benchmark
            </span>
            <span className="text-xs font-black text-emerald-400 font-mono flex items-center gap-1">
              <TrendingUp className="w-3.5 h-3.5" />
              {liftMultiplier}x lift
            </span>
          </div>

          <div className="space-y-2 text-[11px]">
            <div>
              <div className="flex justify-between text-slate-300 mb-1">
                <span>Dunnify WhatsApp Engine (Live)</span>
                <span className="font-mono font-bold text-emerald-400">{liveRate}%</span>
              </div>
              <div className="w-full h-2 bg-[#080F1C] rounded-full overflow-hidden">
                <div
                  style={{ width: `${Math.min(100, Math.max(liveRate, 6))}%` }}
                  className="h-full bg-gradient-to-r from-emerald-500 to-teal-300 rounded-full"
                />
              </div>
            </div>

            <div>
              <div className="flex justify-between text-slate-400 mb-1">
                <span>Legacy Email-Only Dunning (Avg)</span>
                <span className="font-mono text-slate-400">{emailIndustryBenchmark}%</span>
              </div>
              <div className="w-full h-1.5 bg-[#080F1C] rounded-full overflow-hidden">
                <div
                  style={{ width: `${emailIndustryBenchmark}%` }}
                  className="h-full bg-slate-600 rounded-full"
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
