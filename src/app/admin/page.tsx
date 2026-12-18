"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { WALL_THEME_META, getWallSurfaceStyle, type AdminOverviewResponse, type WallTheme } from "@/lib/wall";
import type { AdminAction } from "@/lib/server";

type AdminTab = "reported" | "all" | "hidden" | "locks";

const ADMIN_SESSION_KEY = "ekta_deyal_admin_secret";

export default function AdminPage() {
  const [secretInput, setSecretInput] = useState("");
  const [secret, setSecret] = useState<string>("");
  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [actionStatus, setActionStatus] = useState<{ text: string; isError?: boolean } | null>(null);
  const [tab, setTab] = useState<AdminTab>("reported");
  const [query, setQuery] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmClearWall, setConfirmClearWall] = useState(false);
  const [promptInput, setPromptInput] = useState("");
  const [limitInput, setLimitInput] = useState<number>(5);

  const loadOverview = useCallback(async (adminSecret: string) => {
    setLoading(true);
    setAuthError(null);
    try {
      const res = await fetch("/api/admin/overview", { headers: { "X-Admin-Secret": adminSecret } });
      const data = (await res.json()) as AdminOverviewResponse & { error?: string };
      if (!res.ok) {
        setAuthError(data.error ?? "অ্যাডমিন যাচাই ব্যর্থ হয়েছে।");
        if (res.status === 401) {
          setOverview(null);
          setSecret("");
          try {
            window.sessionStorage.removeItem(ADMIN_SESSION_KEY);
          } catch { }
        }
        return;
      }
      setSecret(adminSecret);
      setOverview(data);
      setPromptInput(data.dailyPrompt ?? "");
      setLimitInput(data.dailyLimit ?? 5);
      try {
        window.sessionStorage.setItem(ADMIN_SESSION_KEY, adminSecret);
      } catch { }
    } catch {
      setAuthError("নেটওয়ার্ক সমস্যা, আবার চেষ্টা করো।");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    try {
      const saved = window.sessionStorage.getItem(ADMIN_SESSION_KEY);
      if (saved) {
        setSecretInput(saved);
        void loadOverview(saved);
      }
    } catch { }
  }, [loadOverview]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!secretInput.trim()) return;
    await loadOverview(secretInput.trim());
  };

  const handleModerate = async (
    action: AdminAction,
    params: { drawing_id?: string; x?: number; y?: number; theme?: WallTheme; prompt?: string | null; daily_limit?: number; enabled?: boolean },
  ) => {
    if (!secret) return;
    setActionStatus(null);
    try {
      const res = await fetch("/api/admin/moderate", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": secret },
        body: JSON.stringify({ action, ...params }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setConfirmDeleteId(null);
        setActionStatus({ text: data.error ?? "অ্যাকশন সম্পন্ন করা যায়নি।", isError: true });
        return;
      }
      setConfirmDeleteId(null);
      setConfirmClearWall(false);
      setActionStatus({
        text:
          action === "clear_wall"
            ? "পুরো দেয়াল পরিষ্কার ও রিসেট হয়েছে — এখন সবাই নতুন ফাঁকা দেয়াল থেকে আঁকতে পারবে!"
            : action === "reset_all_limits"
            ? "সবার ডেইলি লিমিট রিসেট হয়েছে — এখনই সবাই আবার আঁকতে পারবে!"
            : action === "set_theme"
              ? "দেয়ালের থিম সফলভাবে পরিবর্তন করা হয়েছে!"
              : action === "set_limit"
                ? `সবার দৈনিক আঁকার লিমিট এখন ${params.daily_limit ?? ""}টি সেট করা হয়েছে!`
                : action === "set_timelapse"
                  ? params.enabled
                    ? "টাইমল্যাপ্স দেয়ালের মেনুতে পুনরায় চালু করা হয়েছে!"
                    : "টাইমল্যাপ্স দেয়ালের মেনু থেকে লুকানো হয়েছে!"
                  : action === "set_prompt"
                ? params.prompt
                  ? "আজকের চ্যালেঞ্জ প্রম্পট দেয়ালে লাইভ সেট হয়েছে!"
                  : "আজকের চ্যালেঞ্জ প্রম্পট মুছে ফেলা হয়েছে।"
                : "আপডেট সম্পন্ন হয়েছে এবং লাইভ দেয়ালে পাঠানো হয়েছে।",
      });
      await loadOverview(secret);
    } catch {
      setConfirmDeleteId(null);
      setActionStatus({ text: "নেটওয়ার্ক সমস্যা।", isError: true });
    }
  };

  const filteredDrawings = useMemo(() => {
    if (!overview) return [];
    const q = query.trim().toLowerCase();
    const coordQuery = q.replace(/[()\s]/g, "");
    return overview.drawings.filter((d) => {
      if (tab === "reported" && d.reportCount === 0) return false;
      if (tab === "hidden" && !d.isHidden) return false;
      if (!q) return true;
      return (
        d.artistName.toLowerCase().includes(q) ||
        (coordQuery.length > 0 && `${d.x},${d.y}`.includes(coordQuery)) ||
        d.id.toLowerCase().includes(q)
      );
    });
  }, [overview, tab, query]);

  const reportedCount = useMemo(
    () => (overview ? overview.drawings.filter((d) => d.reportCount > 0).length : 0),
    [overview],
  );
  const hiddenCount = useMemo(
    () => (overview ? overview.drawings.filter((d) => d.isHidden).length : 0),
    [overview],
  );

  if (!overview) {
    return (
      <main className="flex h-dvh w-screen items-center justify-center overflow-y-auto overflow-x-hidden overscroll-contain bg-[#FFF7E8] p-4 text-[#1F2430]">
        <form onSubmit={handleLogin} className="w-full max-w-md space-y-4 rounded-2xl border-2 border-[#1F2430] bg-[#FFFDF8] p-6 shadow-[6px_6px_0_#1F2430]">
          <div className="flex items-center justify-between">
            <h1 className="font-heading text-2xl font-bold">অ্যাডমিন প্যানেল</h1>
            <Link href="/" className="text-xs font-bold text-[#0E9594] underline">
              দেয়ালে ফিরো
            </Link>
          </div>
          <p className="text-xs text-[#1F2430]/75">
            দেয়াল মডারেশন (রিপোর্ট পর্যালোচনা, ছবি লুকানো/মোছা, আটকে থাকা লক ছাড়া ও দৈনিক সময় রিসেট) করতে অ্যাডমিন সিক্রেট দাও।
          </p>
          <div className="space-y-1.5">
            <label htmlFor="admin-secret" className="block text-xs font-bold">
              Admin Secret (ADMIN_SECRET)
            </label>
            <input
              id="admin-secret"
              type="password"
              autoComplete="current-password"
              value={secretInput}
              onChange={(e) => setSecretInput(e.target.value)}
              placeholder="গোপন অ্যাডমিন পাসওয়ার্ড লিখো…"
              className="w-full rounded-xl border-2 border-[#1F2430] bg-[#FFF7E8] px-3 py-2 text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-[#0E9594]"
            />
          </div>
          {authError ? <p role="alert" className="text-xs font-bold text-[#DC2626]">{authError}</p> : null}
          <button
            type="submit"
            disabled={loading || !secretInput.trim()}
            className="wall-btn w-full cursor-pointer bg-[#FF6B4A] py-2.5 text-sm font-bold text-white disabled:opacity-50"
          >
            {loading ? "যাচাই হচ্ছে…" : "প্রবেশ করো"}
          </button>
        </form>
      </main>
    );
  }

  return (
    <main className="h-dvh w-screen overflow-y-auto overflow-x-hidden overscroll-contain bg-[#FFF7E8] p-4 text-[#1F2430] sm:p-6">
      <div className="mx-auto max-w-6xl space-y-5">
        <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border-2 border-[#1F2430] bg-[#FFFDF8] p-4 shadow-[4px_4px_0_#1F2430]">
          <div>
            <h1 className="font-heading text-xl font-bold sm:text-2xl">একটা দেয়াল — অ্যাডমিন ও মডারেশন প্যানেল</h1>
            <p className="text-xs font-semibold text-[#1F2430]/70">
              আজকের তারিখ (Asia/Dhaka): {overview.stats.todayDhaka}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="admin-reset-limits-btn"
              onClick={() => void handleModerate("reset_all_limits", {})}
              className="wall-btn cursor-pointer bg-[#FF6B4A] px-3 py-1.5 text-xs font-bold text-white"
            >
              সবার লিমিট রিসেট
            </button>
            {confirmClearWall ? (
              <div className="flex items-center gap-1 rounded-xl border-2 border-[#1F2430] bg-[#FEE2E2] px-2 py-1">
                <button
                  type="button"
                  data-testid="admin-clear-wall-confirm"
                  onClick={() => void handleModerate("clear_wall", {})}
                  className="cursor-pointer rounded-lg border border-[#1F2430] bg-[#DC2626] px-2.5 py-1 text-xs font-bold text-white"
                >
                  নিশ্চিত: সব মুছো!
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClearWall(false)}
                  className="cursor-pointer rounded-lg border border-[#1F2430] bg-white px-2 py-1 text-xs font-bold"
                >
                  বাতিল
                </button>
              </div>
            ) : (
              <button
                type="button"
                data-testid="admin-clear-wall-btn"
                onClick={() => setConfirmClearWall(true)}
                className="wall-btn cursor-pointer bg-[#DC2626] px-3 py-1.5 text-xs font-bold text-white"
              >
                🧹 পুরো দেয়াল রিসেট
              </button>
            )}
            <button
              type="button"
              onClick={() => void loadOverview(secret)}
              className="wall-btn cursor-pointer bg-[#FFC53D] px-3 py-1.5 text-xs font-bold"
            >
              রিফ্রেশ
            </button>
            <Link href="/" className="wall-btn bg-[#0E9594] px-3 py-1.5 text-xs font-bold text-white">
              দেয়ালে ফিরো
            </Link>
            <button
              type="button"
              onClick={() => {
                setOverview(null);
                setSecret("");
                try {
                  window.sessionStorage.removeItem(ADMIN_SESSION_KEY);
                } catch { }
              }}
              className="wall-btn cursor-pointer bg-[#FFF7E8] px-3 py-1.5 text-xs font-bold"
            >
              লগআউট
            </button>
          </div>
        </header>

        <section className="wall-card space-y-2.5 bg-[#FFFDF8] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-heading text-base font-bold">দেয়ালের থিম (Wall Texture & Style)</h2>
              <p className="text-xs text-[#1F2430]/70">
                এক ক্লিকে পুরো ওয়েবসাইটের দেয়ালের ধরন (চুন-সুরকি প্লাস্টার, সাদাটে/টেরাকোটা ইট, কংক্রিট, মার্বেল, সেগুন কাঠ বা কার্টুন ক্রিম) বদলানো যাবে।
              </p>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4">
            {WALL_THEME_META.map((item) => {
              const active = overview.theme === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`admin-theme-${item.id}`}
                  aria-pressed={active}
                  onClick={() => void handleModerate("set_theme", { theme: item.id })}
                  className={`flex cursor-pointer items-center gap-2.5 rounded-xl border-2 p-2.5 text-left transition-transform active:translate-y-0.5 ${active
                      ? "border-[#0E9594] bg-[#E6F7F5] ring-2 ring-[#0E9594]/30"
                      : "border-[#1F2430]/20 bg-[#FFF7E8] hover:border-[#1F2430]/50"
                    }`}
                >
                  <span
                    aria-hidden="true"
                    style={getWallSurfaceStyle(item.id, 0.5)}
                    className="h-10 w-10 shrink-0 rounded-lg border border-[#1F2430]/30"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-bold text-[#1F2430]">{item.label}</span>
                    <span className="block truncate text-[10px] text-[#1F2430]/65">{item.desc}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        <section className="wall-card space-y-2.5 bg-[#FFFDF8] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-heading text-base font-bold">🎯 আজকের চ্যালেঞ্জ / প্রম্পট (Daily Theme)</h2>
              <p className="text-xs text-[#1F2430]/70">
                শিল্পীদের উৎসাহ দিতে প্রতিদিনের মজার আঁকার বিষয় সেট করো — দেয়ালে ও স্টুডিওতে লাইভ দেখা যাবে।
              </p>
            </div>
            {overview.dailyPrompt ? (
              <span className="rounded-full border border-[#1F2430] bg-[#FFC53D]/60 px-2.5 py-0.5 text-[11px] font-bold">
                চালু: {overview.dailyPrompt}
              </span>
            ) : null}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleModerate("set_prompt", { prompt: promptInput });
            }}
            className="flex flex-wrap gap-2"
          >
            <input
              type="text"
              maxLength={80}
              data-testid="admin-prompt-input"
              value={promptInput}
              onChange={(e) => setPromptInput(e.target.value)}
              placeholder="যেমন: আজকের থিম — বৃষ্টি ও চা ☕"
              className="min-w-[220px] flex-1 rounded-xl border-2 border-[#1F2430] bg-[#FFF7E8] px-3 py-1.5 text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-[#0E9594]"
            />
            <button
              type="submit"
              data-testid="admin-save-prompt-btn"
              className="wall-btn cursor-pointer bg-[#0E9594] px-3.5 py-1.5 text-xs font-bold text-white"
            >
              সেট করো
            </button>
            <button
              type="button"
              data-testid="admin-clear-prompt-btn"
              onClick={() => {
                setPromptInput("");
                void handleModerate("set_prompt", { prompt: null });
              }}
              className="wall-btn cursor-pointer bg-[#FFF7E8] px-3 py-1.5 text-xs font-bold text-[#1F2430]"
            >
              মুছে ফেলো
            </button>
          </form>
          <div className="flex flex-wrap gap-1.5">
            {["বৃষ্টি ও চা ☕", "স্বপ্নের শহর 🏙️", "মজার বিড়াল 🐱", "রঙিন মহাকাশ 🚀", "বৈশাখী উৎসব 🎨"].map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => {
                  setPromptInput(preset);
                  void handleModerate("set_prompt", { prompt: preset });
                }}
                className="cursor-pointer rounded-full border border-[#1F2430]/25 bg-[#FFF7E8] px-2.5 py-0.5 text-[11px] font-bold hover:border-[#1F2430]"
              >
                {preset}
              </button>
            ))}
          </div>
        </section>

        <section className="wall-card space-y-2.5 bg-[#FFFDF8] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-heading text-base font-bold">🔢 দৈনিক আঁকার লিমিট (Daily Draw Limit)</h2>
              <p className="text-xs text-[#1F2430]/70">
                প্রতিদিন একজন শিল্পী সর্বোচ্চ কয়টি ছবি/লেখা বসাতে পারবে তা নির্ধারণ করো (১ থেকে ১০০)।
              </p>
            </div>
            <span
              data-testid="admin-current-limit-badge"
              className="rounded-full border border-[#1F2430] bg-[#E6F7F5] px-2.5 py-0.5 text-[11px] font-bold text-[#0E9594]"
            >
              বর্তমান লিমিট: {overview.dailyLimit}টি/দিন
            </span>
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleModerate("set_limit", { daily_limit: limitInput });
            }}
            className="flex flex-wrap items-center gap-2"
          >
            <div className="flex items-center overflow-hidden rounded-xl border-2 border-[#1F2430] bg-[#FFF7E8]">
              <button
                type="button"
                aria-label="লিমিট কমাও"
                data-testid="admin-limit-dec"
                onClick={() => setLimitInput((v) => Math.max(1, v - 1))}
                className="cursor-pointer px-3 py-1.5 text-sm font-bold hover:bg-[#FFC53D]/40"
              >
                −
              </button>
              <input
                type="number"
                min={1}
                max={100}
                step={1}
                data-testid="admin-limit-input"
                value={limitInput}
                onChange={(e) => {
                  const n = Number.parseInt(e.target.value, 10);
                  setLimitInput(Number.isFinite(n) ? Math.max(1, Math.min(100, n)) : 1);
                }}
                className="w-16 bg-transparent py-1.5 text-center text-sm font-bold tabular-nums focus:outline-none"
              />
              <button
                type="button"
                aria-label="লিমিট বাড়াও"
                data-testid="admin-limit-inc"
                onClick={() => setLimitInput((v) => Math.min(100, v + 1))}
                className="cursor-pointer px-3 py-1.5 text-sm font-bold hover:bg-[#FFC53D]/40"
              >
                +
              </button>
            </div>
            <button
              type="submit"
              data-testid="admin-save-limit-btn"
              className="wall-btn cursor-pointer bg-[#0E9594] px-3.5 py-1.5 text-xs font-bold text-white"
            >
              লিমিট সেট করো
            </button>
            <div className="flex flex-wrap gap-1.5">
              {[1, 3, 5, 10, 20, 50].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => {
                    setLimitInput(preset);
                    void handleModerate("set_limit", { daily_limit: preset });
                  }}
                  className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${
                    overview.dailyLimit === preset
                      ? "border-[#1F2430] bg-[#FFC53D] text-[#1F2430]"
                      : "border-[#1F2430]/25 bg-[#FFF7E8] hover:border-[#1F2430]"
                  }`}
                >
                  {preset}টি
                </button>
              ))}
            </div>
          </form>
        </section>

        <section className="wall-card flex flex-wrap items-center justify-between gap-3 bg-[#FFFDF8] p-4">
          <div>
            <h2 className="font-heading text-base font-bold">🎬 টাইমল্যাপ্স প্রদর্শন (Timelapse Visibility)</h2>
            <p className="text-xs text-[#1F2430]/70">
              চাইলে মূল দেয়ালের হেডার থেকে টাইমল্যাপ্স বাটন ও পেজটি লুকিয়ে রাখতে বা আবার চালু করতে পারো।
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span
              data-testid="admin-timelapse-status"
              className={`rounded-full border border-[#1F2430] px-2.5 py-0.5 text-[11px] font-bold ${
                overview.timelapseEnabled === false
                  ? "bg-[#FEE2E2] text-[#991B1B]"
                  : "bg-[#E6F7F5] text-[#0E9594]"
              }`}
            >
              {overview.timelapseEnabled === false ? "লুকানো আছে" : "চালু আছে"}
            </span>
            <button
              type="button"
              data-testid="admin-toggle-timelapse-btn"
              onClick={() =>
                void handleModerate("set_timelapse", { enabled: overview.timelapseEnabled === false })
              }
              className={`wall-btn cursor-pointer px-3.5 py-1.5 text-xs font-bold ${
                overview.timelapseEnabled === false
                  ? "bg-[#0E9594] text-white"
                  : "bg-[#FFC53D] text-[#1F2430]"
              }`}
            >
              {overview.timelapseEnabled === false ? "👁️ টাইমল্যাপ্স দেখাও" : "🙈 টাইমল্যাপ্স লুকাও"}
            </button>
          </div>
        </section>

        <section className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {[
            { label: "মোট ছবি", value: overview.stats.totalDrawings },
            { label: "আজকের ছবি", value: overview.stats.todayDrawings },
            { label: "মোট শিল্পী", value: overview.stats.totalArtists },
            { label: "মোট রিপোর্ট", value: overview.stats.totalReports },
            { label: "লুকানো ছবি", value: overview.stats.hiddenDrawings },
            { label: "সক্রিয় লক", value: overview.stats.activeLocks },
          ].map((stat) => (
            <div key={stat.label} className="wall-card bg-[#FFFDF8] p-3 text-center">
              <p className="text-xs font-semibold text-[#1F2430]/70">{stat.label}</p>
              <p className="mt-1 font-heading text-2xl font-bold tabular-nums">{stat.value}</p>
            </div>
          ))}
        </section>

        {actionStatus ? (
          <p
            role={actionStatus.isError ? "alert" : "status"}
            className={`wall-card fixed bottom-4 right-4 z-50 max-w-sm px-4 py-2.5 text-xs font-bold shadow-lg ${
              actionStatus.isError
                ? "bg-[#FEE2E2] text-[#991B1B]"
                : "bg-[#E6F7F5] text-[#0E9594]"
            }`}
          >
            {actionStatus.text}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-2">
            {(
              [
                { id: "reported", label: `রিপোর্ট কিউ (${reportedCount})` },
                { id: "all", label: `সব ছবি (${overview.drawings.length})` },
                { id: "hidden", label: `লুকানো ছবি (${hiddenCount})` },
                { id: "locks", label: `সক্রিয় লক (${overview.activeLocks.length})` },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={`wall-btn cursor-pointer px-3 py-1.5 text-xs font-bold ${tab === t.id ? "bg-[#FFC53D]" : "bg-[#FFFDF8]"}`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {tab !== "locks" ? (
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="খুঁজো (শিল্পী বা x,y)..."
              className="w-full max-w-xs rounded-xl border-2 border-[#1F2430] bg-[#FFFDF8] px-3 py-1.5 text-xs font-semibold"
            />
          ) : null}
        </div>

        {tab === "locks" ? (
          <section className="space-y-2">
            {overview.activeLocks.length === 0 ? (
              <div className="wall-card bg-[#FFFDF8] p-6 text-center text-sm font-semibold text-[#1F2430]/70">
                এখন কোনো সক্রিয় লক নেই।
              </div>
            ) : (
              overview.activeLocks.map((lock) => (
                <div key={`${lock.x},${lock.y}`} className="wall-card flex flex-wrap items-center justify-between gap-3 bg-[#FFFDF8] p-3">
                  <div className="text-sm">
                    <span className="font-mono font-bold">({lock.x}, {lock.y})</span> — <span className="font-semibold">{lock.artistName}</span>
                    <span className="ml-2 text-xs text-[#1F2430]/65">মেয়াদ: {new Date(lock.lockExpiresAt).toLocaleTimeString()}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleModerate("unlock", { x: lock.x, y: lock.y })}
                    className="wall-btn cursor-pointer bg-[#FF6B4A] px-3 py-1 text-xs font-bold text-white"
                  >
                    লক ছাড়ো
                  </button>
                </div>
              ))
            )}
          </section>
        ) : (
          <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {filteredDrawings.length === 0 ? (
              <div className="wall-card col-span-full bg-[#FFFDF8] p-6 text-center text-sm font-semibold text-[#1F2430]/70">
                এই ফিল্টারে কোনো ছবি পাওয়া যায়নি।
              </div>
            ) : (
              filteredDrawings.map((d) => (
                <article key={d.id} data-testid={`admin-drawing-${d.x}-${d.y}`} className="wall-card flex flex-col justify-between gap-3 bg-[#FFFDF8] p-3.5">
                  <div className="flex gap-3">
                    <img src={d.imageUrl} alt={`(${d.x}, ${d.y})`} width={88} height={88} className="h-22 w-22 shrink-0 border border-[#1F2430]/30 bg-[#FFF7E8] object-contain" />
                    <div className="min-w-0 flex-1 space-y-1 text-xs">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Link href={`/?x=${d.x}&y=${d.y}`} className="rounded-md border border-[#1F2430] bg-[#FFF7E8] px-1.5 py-0.5 font-mono font-bold text-[#0E9594]">
                          ({d.x}, {d.y})
                        </Link>
                        {d.isHidden ? <span className="rounded-md bg-[#FEE2E2] px-1.5 py-0.5 font-bold text-[#991B1B]">লুকানো</span> : null}
                        {d.reportCount > 0 ? <span className="rounded-md bg-[#FFC53D] px-1.5 py-0.5 font-bold">রিপোর্ট: {d.reportCount}</span> : null}
                      </div>
                      <p className="truncate font-bold">{d.artistName}</p>
                      <p className="text-[#1F2430]/65">{new Date(d.createdAt).toLocaleString()}</p>
                    </div>
                  </div>

                  {d.reports.length > 0 ? (
                    <ul className="max-h-20 space-y-1 overflow-y-auto rounded-lg border border-[#1F2430]/20 bg-[#FFF7E8] p-2 text-[11px]">
                      {d.reports.map((r) => (
                        <li key={r.id}>• {r.reason}</li>
                      ))}
                    </ul>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-1.5 border-t border-[#1F2430]/15 pt-2">
                    {d.isHidden ? (
                      <button
                        type="button"
                        onClick={() => void handleModerate("unhide", { drawing_id: d.id })}
                        className="cursor-pointer rounded-lg border border-[#1F2430] bg-[#0E9594] px-2.5 py-1 text-xs font-bold text-white"
                      >
                        আবার দেখাও
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleModerate("hide", { drawing_id: d.id })}
                        className="cursor-pointer rounded-lg border border-[#1F2430] bg-[#FFC53D] px-2.5 py-1 text-xs font-bold"
                      >
                        লুকাও
                      </button>
                    )}

                    {d.reportCount > 0 ? (
                      <button
                        type="button"
                        onClick={() => void handleModerate("dismiss_reports", { drawing_id: d.id })}
                        className="cursor-pointer rounded-lg border border-[#1F2430] bg-[#FFF7E8] px-2.5 py-1 text-xs font-bold"
                      >
                        রিপোর্ট বাতিল
                      </button>
                    ) : null}

                    {confirmDeleteId === d.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void handleModerate("delete", { drawing_id: d.id })}
                          className="cursor-pointer rounded-lg border border-[#1F2430] bg-[#DC2626] px-2.5 py-1 text-xs font-bold text-white"
                        >
                          নিশ্চিত মুছো
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="cursor-pointer rounded-lg border border-[#1F2430] bg-white px-2 py-1 text-xs font-bold"
                        >
                          বাতিল
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(d.id)}
                        className="cursor-pointer rounded-lg border border-[#1F2430] bg-[#FEE2E2] px-2.5 py-1 text-xs font-bold text-[#991B1B]"
                      >
                        মুছে ফেলো
                      </button>
                    )}
                  </div>
                </article>
              ))
            )}
          </section>
        )}
      </div>
    </main>
  );
}
