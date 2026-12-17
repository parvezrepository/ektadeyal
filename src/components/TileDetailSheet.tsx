"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_WALL_THEME,
  WALL_THEME_META,
  toBanglaDigits,
  type FilledTile,
  type ReactionEmoji,
  type WallTheme,
} from "@/lib/wall";

interface TileDetailSheetProps {
  tile: FilledTile | null;
  wallTheme?: WallTheme;
  onClose: () => void;
  onReact?: (drawingId: string, emoji: ReactionEmoji) => Promise<{ ok: boolean; mine?: ReactionEmoji | null }>;
  onReportSubmit: (drawingId: string, reason: string) => Promise<{ ok: boolean; error?: string }>;
}

const REACTION_ITEMS: readonly { id: ReactionEmoji; icon: string; label: string }[] = [
  { id: "love", icon: "❤️", label: "পছন্দ" },
  { id: "fire", icon: "🔥", label: "অসাধারণ" },
  { id: "haha", icon: "😂", label: "মজার" },
];

const MY_REACTIONS_STORAGE_KEY = "ekta_deyal_my_reactions";
const MY_REPORTS_STORAGE_KEY = "ekta_deyal_my_reports";

function readStoredMap(key: string): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(key);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

function writeStoredEntry(key: string, id: string, value: string | null): void {
  if (typeof window === "undefined") return;
  try {
    const map = readStoredMap(key);
    if (value === null) {
      delete map[id];
    } else {
      map[id] = value;
      const keys = Object.keys(map);
      if (keys.length > 300) delete map[keys[0]];
    }
    window.localStorage.setItem(key, JSON.stringify(map));
  } catch {}
}

export async function downloadTilePostcard(tile: FilledTile, wallTheme: WallTheme): Promise<void> {
  const themeBg = WALL_THEME_META.find((t) => t.id === wallTheme)?.bgHex ?? "#F2EAE0";
  const canvas = document.createElement("canvas");
  canvas.width = 600;
  canvas.height = 700;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.fillStyle = "#FFFDF8";
  ctx.fillRect(0, 0, 600, 700);
  ctx.strokeStyle = "#1F2430";
  ctx.lineWidth = 6;
  ctx.strokeRect(14, 14, 572, 672);

  // Wall surface swatch inside postcard
  ctx.fillStyle = themeBg;
  ctx.fillRect(44, 44, 512, 512);

  try {
    const img = new Image();
    img.crossOrigin = "anonymous";
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("img"));
      img.src = tile.imageUrl;
    });
    ctx.drawImage(img, 44, 44, 512, 512);
  } catch {
    // Fallback text if CORS blocks remote image
  }

  ctx.strokeStyle = "rgba(31,36,48,0.22)";
  ctx.lineWidth = 2;
  ctx.strokeRect(44, 44, 512, 512);

  ctx.fillStyle = "#1F2430";
  ctx.font = '700 26px "Hind Siliguri", "Fredoka", sans-serif';
  ctx.fillText(tile.title ? tile.title.slice(0, 34) : "একটা দেয়াল — Ekta Deyal", 44, 604);

  ctx.fillStyle = "#0E9594";
  ctx.font = '600 18px "Hind Siliguri", "Plus Jakarta Sans", sans-serif';
  ctx.fillText(`${tile.artistName}  •  (${tile.x}, ${tile.y})`, 44, 642);

  const link = document.createElement("a");
  link.download = `ekta-deyal-${tile.x}_${tile.y}.png`;
  link.href = canvas.toDataURL("image/png");
  link.click();
}

const REPORT_REASONS = [
  "অনুপযুক্ত বা অশ্লীল ছবি",
  "স্প্যাম বা বিজ্ঞাপন",
  "ঘৃণাত্মক বা আক্রমণাত্মক কিছু",
];

function formatTileDate(isoString: string): string {
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) return isoString;
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Dhaka",
  }).format(parsed);
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  if (typeof document !== "undefined") {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    document.body.appendChild(textarea);
    textarea.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      document.body.removeChild(textarea);
    }
  }
  return false;
}

export function TileDetailSheet({
  tile,
  wallTheme = DEFAULT_WALL_THEME,
  onClose,
  onReact,
  onReportSubmit,
}: TileDetailSheetProps) {
  const [copied, setCopied] = useState(false);
  const [showReportForm, setShowReportForm] = useState(false);
  const [reason, setReason] = useState(REPORT_REASONS[0]);
  const [reportSubmitting, setReportSubmitting] = useState(false);
  const [reportStatus, setReportStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [origin, setOrigin] = useState("");
  const [reacting, setReacting] = useState(false);
  const [myReaction, setMyReaction] = useState<ReactionEmoji | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const activeTileIdRef = useRef<string | null>(null);
  activeTileIdRef.current = tile?.id ?? null;

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (typeof window !== "undefined") {
      setOrigin(window.location.origin);
    }
  }, []);

  const activeTileKey = tile?.id ?? null;
  const activeDrawingId = tile?.drawingId ?? null;

  useEffect(() => {
    clearCopyTimer();
    setCopied(false);
    setShowReportForm(false);
    setReason(REPORT_REASONS[0]);
    if (activeDrawingId) {
      const savedReaction = readStoredMap(MY_REACTIONS_STORAGE_KEY)[activeDrawingId];
      setMyReaction(savedReaction === "love" || savedReaction === "fire" || savedReaction === "haha" ? savedReaction : null);
      const savedReport = readStoredMap(MY_REPORTS_STORAGE_KEY)[activeDrawingId];
      setReportStatus(savedReport ? { ok: true, message: "রিপোর্ট গ্রহণ করা হয়েছে" } : null);
    } else {
      setMyReaction(null);
      setReportStatus(null);
    }
    return () => clearCopyTimer();
  }, [activeTileKey, activeDrawingId, clearCopyTimer]);

  useEffect(() => {
    if (!tile) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [tile, onClose]);

  const shareUrl = useMemo(() => {
    if (!tile) return "";
    const path = `/?x=${tile.x}&y=${tile.y}`;
    return origin ? `${origin}${path}` : path;
  }, [origin, tile]);

  if (!tile) return null;

  const handleCopy = async () => {
    const targetTileId = tile.id;
    const ok = await copyTextWithFallback(shareUrl);
    if (!ok || activeTileIdRef.current !== targetTileId) return;
    clearCopyTimer();
    setCopied(true);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 2200);
  };

  const handleReport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (reportSubmitting) return;
    setReportSubmitting(true);
    setReportStatus(null);
    try {
      const res = await onReportSubmit(tile.drawingId, reason);
      if (res.ok) {
        writeStoredEntry(MY_REPORTS_STORAGE_KEY, tile.drawingId, "1");
        setReportStatus({ ok: true, message: "রিপোর্ট গ্রহণ করা হয়েছে" });
        setShowReportForm(false);
      } else {
        setReportStatus({ ok: false, message: res.error ?? "রিপোর্ট পাঠানো যায়নি।" });
      }
    } finally {
      setReportSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 flex items-end justify-center bg-[#1F2430]/45 p-0 backdrop-blur-[2px] sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="tile-detail-heading"
        onClick={(event) => event.stopPropagation()}
        className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-t-2xl border-2 border-[#1F2430] bg-[#FFFDF8] p-4 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-[6px_6px_0_#1F2430] sm:rounded-2xl sm:p-5"
      >
        <div aria-hidden="true" className="mx-auto mb-2.5 h-1.5 w-10 rounded-full bg-[#1F2430]/20 sm:hidden" />
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-[#0E9594]">
              টাইল ({tile.x}, {tile.y})
            </p>
            <h2 id="tile-detail-heading" className="font-heading text-xl font-bold text-[#1F2430]">
              {tile.title ?? "দেয়ালের ছবি"}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="বন্ধ করো"
            className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-xl border-2 border-[#1F2430] bg-[#FFF7E8] text-base font-bold text-[#1F2430] shadow-[2px_2px_0_#1F2430]"
          >
            ✕
          </button>
        </div>

        <div className="mb-4 flex justify-center rounded-2xl border-2 border-[#1F2430] bg-[#FFF7E8] p-4">
          {tile.isHidden ? (
            <div className="flex h-48 w-48 flex-col items-center justify-center rounded-xl border-2 border-[#1F2430] bg-[#F3EFE6] p-4 text-center sm:h-56 sm:w-56">
              <span className="text-3xl">🙈</span>
              <p className="mt-2 text-xs font-bold text-[#1F2430]/75">
                কমিউনিটি রিপোর্টের কারণে এই ছবিটি লুকানো হয়েছে।
              </p>
            </div>
          ) : (
            <img
              src={tile.imageUrl}
              alt={
                tile.title
                  ? `${tile.title} — ${tile.artistName}`
                  : `টাইল (${tile.x}, ${tile.y}) — ${tile.artistName}`
              }
              width={224}
              height={224}
              className="h-48 w-48 rounded-xl border-2 border-[#1F2430] bg-[#FFFDF8] object-contain shadow-[3px_3px_0_#1F2430] sm:h-56 sm:w-56"
            />
          )}
        </div>

        <dl className="mb-4 grid grid-cols-2 gap-2.5 rounded-xl border-[1.5px] border-[#1F2430] bg-[#FFF7E8] p-3 text-sm">
          <div>
            <dt className="text-xs font-medium text-[#1F2430]/70">শিল্পী</dt>
            <dd className="font-semibold text-[#1F2430]">{tile.artistName}</dd>
          </div>
          <div>
            <dt className="text-xs font-medium text-[#1F2430]/70">তারিখ</dt>
            <dd className="font-semibold text-[#1F2430]">{formatTileDate(tile.createdAt)}</dd>
          </div>
          <div className="col-span-2 flex items-center justify-between border-t border-[#1F2430]/15 pt-2">
            <dt className="text-xs font-medium text-[#1F2430]/70">স্থানাঙ্ক (Coordinates)</dt>
            <dd className="rounded-lg border border-[#1F2430]/30 bg-[#FFFDF8] px-2 py-0.5 font-mono text-xs font-bold text-[#1F2430]">
              ({tile.x}, {tile.y})
            </dd>
          </div>
        </dl>

        {!tile.isHidden ? (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              {REACTION_ITEMS.map((item) => {
                const count = tile.reactions?.[item.id] ?? 0;
                const active = myReaction === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`react-${item.id}`}
                    disabled={reacting}
                    aria-label={`${item.label} রিঅ্যাকশন`}
                    aria-pressed={active}
                    onClick={async () => {
                      if (!onReact || reacting) return;
                      setReacting(true);
                      try {
                        const res = await onReact(tile.drawingId, item.id);
                        if (res.ok) {
                          const nextMine = res.mine ?? null;
                          setMyReaction(nextMine);
                          writeStoredEntry(MY_REACTIONS_STORAGE_KEY, tile.drawingId, nextMine);
                        }
                      } finally {
                        setReacting(false);
                      }
                    }}
                    className={`inline-flex min-h-[40px] cursor-pointer items-center gap-1 rounded-xl border-2 px-3 py-1.5 text-xs font-bold transition-transform active:scale-95 sm:min-h-0 sm:px-2.5 sm:py-1 ${
                      active
                        ? "border-[#0E9594] bg-[#E6F7F5] text-[#0E9594]"
                        : "border-[#1F2430]/25 bg-[#FFF7E8] text-[#1F2430] hover:border-[#1F2430]"
                    }`}
                  >
                    <span>{item.icon}</span>
                    <span className="tabular-nums">{toBanglaDigits(count)}</span>
                  </button>
                );
              })}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-testid="tile-native-share-btn"
                onClick={async () => {
                  if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
                    try {
                      await navigator.share({
                        title: tile.title ? `${tile.title} — একটা দেয়াল` : `একটা দেয়াল — টাইল (${tile.x}, ${tile.y})`,
                        text: `${tile.artistName}-এর আঁকা ছবিটি দেখো!`,
                        url: shareUrl,
                      });
                      return;
                    } catch {}
                  }
                  await handleCopy();
                }}
                className="wall-btn min-h-[40px] cursor-pointer bg-[#0E9594] px-3 py-1 text-xs font-bold text-white sm:min-h-0"
              >
                শেয়ার
              </button>
              <button
                type="button"
                data-testid="save-postcard-btn"
                onClick={() => void downloadTilePostcard(tile, wallTheme)}
                className="wall-btn min-h-[40px] cursor-pointer bg-[#FFF7E8] px-3 py-1 text-xs font-bold text-[#1F2430] sm:min-h-0"
              >
                পোস্টকার্ড সেভ
              </button>
            </div>
          </div>
        ) : null}

        <div className="mb-4 space-y-1.5">
          <label htmlFor="tile-share-link" className="block text-xs font-semibold text-[#1F2430]/80">
            শেয়ার লিংক
          </label>
          <div className="flex items-stretch gap-2">
            <input
              id="tile-share-link"
              type="text"
              readOnly
              value={shareUrl}
              onClick={(event) => event.currentTarget.select()}
              className="min-w-0 flex-1 rounded-xl border-2 border-[#1F2430] bg-[#FFF7E8] px-3 py-2 font-mono text-xs text-[#1F2430] focus:outline-none focus:ring-2 focus:ring-[#0E9594]"
            />
            <button
              type="button"
              onClick={handleCopy}
              className={`wall-btn shrink-0 cursor-pointer px-3.5 py-2 text-xs font-bold ${
                copied ? "bg-[#0E9594] text-white" : "bg-[#FFC53D] text-[#1F2430]"
              }`}
            >
              {copied ? "কপি হয়েছে!" : "কপি করো"}
            </button>
          </div>
        </div>

        <div className="border-t border-[#1F2430]/15 pt-3">
          {showReportForm ? (
            <form onSubmit={handleReport} className="space-y-2 rounded-xl border-2 border-[#1F2430] bg-[#FFF7E8] p-3">
              <p className="text-xs font-bold">কেন রিপোর্ট করছো?</p>
              <select
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                aria-label="রিপোর্টের কারণ"
                className="w-full rounded-lg border-2 border-[#1F2430] bg-white px-2.5 py-1.5 text-xs font-semibold"
              >
                {REPORT_REASONS.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowReportForm(false)}
                  className="cursor-pointer rounded-lg border border-[#1F2430] bg-white px-2.5 py-1 text-xs font-bold"
                >
                  বাতিল
                </button>
                <button
                  type="submit"
                  disabled={reportSubmitting}
                  className="cursor-pointer rounded-lg border-2 border-[#1F2430] bg-[#FF6B4A] px-3 py-1 text-xs font-bold text-white disabled:opacity-50"
                >
                  {reportSubmitting ? "পাঠানো হচ্ছে…" : "রিপোর্ট পাঠাও"}
                </button>
              </div>
            </form>
          ) : (
            <div className="flex items-center justify-between gap-3">
              {reportStatus ? (
                <p
                  role="status"
                  className={`text-xs font-semibold ${
                    reportStatus.ok ? "text-[#0E9594]" : "text-[#DC2626]"
                  }`}
                >
                  {reportStatus.message}
                </p>
              ) : (
                <span className="text-xs text-[#1F2430]/65">অসঙ্গতি দেখলে জানাতে পারো</span>
              )}
              <button
                type="button"
                onClick={() => setShowReportForm(true)}
                disabled={Boolean(reportStatus?.ok)}
                className="cursor-pointer rounded-xl border-[1.5px] border-[#1F2430] bg-[#FFF7E8] px-3 py-1.5 text-xs font-semibold text-[#FF6B4A] hover:bg-[#FF6B4A]/10 disabled:cursor-default disabled:opacity-60"
              >
                {reportStatus?.ok ? "রিপোর্ট করা হয়েছে" : "রিপোর্ট করো"}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
