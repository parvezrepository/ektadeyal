"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  DEFAULT_WALL_THEME,
  TILE_PITCH,
  TILE_SIZE,
  clampZoom,
  getVisibleTileBounds,
  getWallSurfaceStyle,
  zoomAtScreenPoint,
  type TimelapseItem,
  type TimelapseResponse,
} from "@/lib/wall";

const SPEED_OPTIONS = [1, 2, 5, 10] as const;

export default function TimelapsePage() {
  const [data, setData] = useState<TimelapseResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cursor, setCursor] = useState<number>(0);
  const [playing, setPlaying] = useState<boolean>(false);
  const [speed, setSpeed] = useState<number>(2);
  const [zoom, setZoom] = useState<number>(0.45);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({ width: 1280, height: 720 });

  const stageRef = useRef<HTMLDivElement | null>(null);
  const panRef = useRef(pan);
  panRef.current = pan;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const dragStartRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/timelapse", { headers: { Accept: "application/json" } })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Status ${res.status}`);
        return (await res.json()) as TimelapseResponse;
      })
      .then((payload) => {
        if (!active) return;
        setData(payload);
        setCursor(Math.min(payload.totalDrawings, 1));
      })
      .catch(() => {
        if (!active) return;
        setError("টাইমল্যাপ্স লোড করা যায়নি।");
      });
    return () => {
      active = false;
    };
  }, []);

  const flatItems = useMemo<TimelapseItem[]>(() => {
    if (!data) return [];
    const list: TimelapseItem[] = [];
    for (const day of data.days) {
      for (const item of day.items) list.push(item);
    }
    return list;
  }, [data]);

  useEffect(() => {
    if (!playing || flatItems.length === 0) return;

    const intervalMs = Math.max(25, Math.round(180 / speed));
    const batchStep = speed >= 10 ? 8 : speed >= 5 ? 4 : speed >= 2 ? 2 : 1;

    const id = window.setInterval(() => {
      setCursor((prev) => {
        if (prev >= flatItems.length) {
          setPlaying(false);
          return prev;
        }
        const next = Math.min(flatItems.length, prev + batchStep);
        if (next >= flatItems.length) setPlaying(false);
        return next;
      });
    }, intervalMs);

    return () => window.clearInterval(id);
  }, [playing, speed, flatItems.length]);

  const visibleItems = useMemo(() => flatItems.slice(0, cursor), [flatItems, cursor]);

  const culledVisibleItems = useMemo(() => {
    const bounds = getVisibleTileBounds({ panX: pan.x, panY: pan.y, zoom }, stageSize.width, stageSize.height, 2);
    return visibleItems.filter(
      (item) =>
        item.x >= bounds.minX &&
        item.x <= bounds.maxX &&
        item.y >= bounds.minY &&
        item.y <= bounds.maxY,
    );
  }, [visibleItems, pan.x, pan.y, zoom, stageSize.width, stageSize.height]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const sync = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) setStageSize({ width: Math.round(r.width), height: Math.round(r.height) });
    };
    sync();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    ro?.observe(el);

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (!e.ctrlKey && !e.metaKey && (Math.abs(e.deltaX) > 0 || e.shiftKey)) {
        const dx = e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX;
        const dy = e.shiftKey && e.deltaX === 0 ? 0 : e.deltaY;
        setPan((prev) => ({ x: prev.x - dx, y: prev.y - dy }));
        return;
      }
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const factor = Math.exp(-e.deltaY * (e.ctrlKey || e.metaKey ? 0.008 : 0.0016));
      const curZoom = zoomRef.current;
      const curPan = panRef.current;
      const nextCam = zoomAtScreenPoint(
        { panX: curPan.x, panY: curPan.y, zoom: curZoom },
        curZoom * factor,
        px,
        py,
        rect.width,
        rect.height,
      );
      setZoom(nextCam.zoom);
      setPan({ x: nextCam.panX, y: nextCam.panY });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      ro?.disconnect();
      el.removeEventListener("wheel", onWheel);
    };
  }, []);

  const currentStats = useMemo(() => {
    const artistSet = new Set<string>();
    for (const item of visibleItems) artistSet.add(item.artistId);
    const latest = visibleItems[visibleItems.length - 1];
    return {
      drawings: visibleItems.length,
      artists: artistSet.size,
      date: latest?.dhakaDate ?? data?.days[0]?.date ?? "—",
    };
  }, [visibleItems, data]);

  const handleTogglePlay = () => {
    if (flatItems.length === 0) return;
    if (cursor >= flatItems.length) setCursor(0);
    setPlaying((p) => !p);
  };

  const wallTheme = data?.theme ?? DEFAULT_WALL_THEME;
  const stageSurfaceStyle = getWallSurfaceStyle(wallTheme, zoom, pan.x, pan.y);

  return (
    <main data-wall-theme={wallTheme} className="flex h-dvh w-screen flex-col overflow-hidden bg-[#FFF7E8] text-[#1F2430]">
      <header className="z-20 border-b-2 border-[#1F2430] bg-[#FFFDF8] px-3 py-2.5 sm:px-5">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <h1 className="font-heading text-lg font-bold sm:text-xl">একটা দেয়াল — টাইমল্যাপ্স</h1>
            <span className="rounded-full border-[1.5px] border-[#1F2430] bg-[#FFC53D]/45 px-2.5 py-0.5 text-xs font-bold">
              তারিখ: {currentStats.date}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <span data-testid="timelapse-counter" className="rounded-xl border-[1.5px] border-[#1F2430] bg-[#FFF7E8] px-3 py-1 text-xs font-bold sm:text-sm">
              {data ? `${currentStats.drawings}টা ছবি, ${currentStats.artists} জন শিল্পী` : "লোড হচ্ছে…"}
            </span>
            <Link href="/" className="wall-btn bg-[#0E9594] px-3 py-1.5 text-xs font-bold text-white sm:text-sm">
              দেয়ালে ফিরো
            </Link>
          </div>
        </div>
      </header>

      <div
        ref={stageRef}
        onPointerDown={(e) => {
          dragStartRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
        }}
        onPointerMove={(e) => {
          if (!dragStartRef.current) return;
          setPan({
            x: dragStartRef.current.panX + (e.clientX - dragStartRef.current.x),
            y: dragStartRef.current.panY + (e.clientY - dragStartRef.current.y),
          });
        }}
        onPointerUp={() => {
          dragStartRef.current = null;
        }}
        onPointerCancel={() => {
          dragStartRef.current = null;
        }}
        style={{ touchAction: "none", ...stageSurfaceStyle }}
        className="relative flex-1 cursor-grab overflow-hidden active:cursor-grabbing"
      >
        {error ? (
          <div className="flex h-full items-center justify-center p-4">
            <div className="wall-card bg-[#FEE2E2] px-5 py-3 text-sm font-bold text-[#991B1B]">{error}</div>
          </div>
        ) : !data ? (
          <div className="flex h-full items-center justify-center text-sm font-bold">টাইমল্যাপ্স লোড হচ্ছে…</div>
        ) : data.timelapseEnabled === false ? (
          <div className="flex h-full items-center justify-center p-4">
            <div
              data-testid="timelapse-disabled-notice"
              className="wall-card max-w-sm space-y-3 bg-[#FFFDF8] p-5 text-center"
            >
              <p className="font-heading text-base font-bold text-[#1F2430]">🙈 টাইমল্যাপ্স সাময়িকভাবে বন্ধ আছে</p>
              <p className="text-xs text-[#1F2430]/75">
                অ্যাডমিন প্যানেল থেকে টাইমল্যাপ্স প্রদর্শন বর্তমানে লুকানো হয়েছে।
              </p>
              <Link href="/" className="wall-btn inline-block bg-[#0E9594] px-4 py-1.5 text-xs font-bold text-white">
                দেয়ালে ফিরো
              </Link>
            </div>
          </div>
        ) : (
          <div
            style={{
              transformOrigin: "0 0",
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
            }}
            className="pointer-events-none absolute left-1/2 top-1/2 will-change-transform"
          >
            {culledVisibleItems.map((item) => (
              <div
                key={item.id}
                style={{
                  left: item.x * TILE_PITCH - TILE_SIZE / 2,
                  top: item.y * TILE_PITCH - TILE_SIZE / 2,
                  width: TILE_SIZE,
                  height: TILE_SIZE,
                  contain: "layout style paint",
                }}
                className="absolute overflow-hidden border-0 bg-transparent"
              >
                <img
                  src={item.imageUrl}
                  alt={`(${item.x}, ${item.y}) — ${item.artistName}`}
                  width={TILE_SIZE}
                  height={TILE_SIZE}
                  decoding="async"
                  className="block h-[calc(100%+1px)] w-[calc(100%+1px)] max-w-none object-cover"
                />
              </div>
            ))}
          </div>
        )}
      </div>

      <footer className="z-20 border-t-2 border-[#1F2430] bg-[#FFFDF8] px-3 py-3 sm:px-5">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handleTogglePlay}
            disabled={!data || flatItems.length === 0}
            data-testid="timelapse-play"
            className="wall-btn cursor-pointer bg-[#FF6B4A] px-4 py-1.5 text-xs font-bold text-white disabled:opacity-50 sm:text-sm"
          >
            {playing ? "থামাও" : cursor >= flatItems.length ? "আবার চালাও" : "চালাও"}
          </button>

          <button
            type="button"
            onClick={() => {
              setPlaying(false);
              setCursor(0);
            }}
            className="wall-btn cursor-pointer bg-[#FFF7E8] px-3 py-1.5 text-xs font-bold sm:text-sm"
          >
            শুরুতে
          </button>

          <input
            type="range"
            min={0}
            max={Math.max(1, flatItems.length)}
            value={cursor}
            onChange={(e) => {
              setPlaying(false);
              setCursor(Number(e.target.value));
            }}
            aria-label="টাইমল্যাপ্স স্লাইডার"
            data-testid="timelapse-slider"
            className="min-w-[140px] flex-1 accent-[#0E9594]"
          />

          <div className="flex items-center gap-1">
            {SPEED_OPTIONS.map((opt) => (
              <button
                key={opt}
                type="button"
                onClick={() => setSpeed(opt)}
                className={`cursor-pointer rounded-lg border-2 border-[#1F2430] px-2 py-1 text-xs font-bold ${speed === opt ? "bg-[#FFC53D]" : "bg-[#FFF7E8]"}`}
              >
                {opt}x
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              aria-label="জুম কমাও"
              onClick={() => setZoom((z) => clampZoom(z / 1.25))}
              className="cursor-pointer rounded-lg border-2 border-[#1F2430] bg-[#FFF7E8] px-2 py-1 text-xs font-bold"
            >
              −
            </button>
            <span className="min-w-[2.8rem] text-center text-xs font-bold tabular-nums">{Math.round(zoom * 100)}%</span>
            <button
              type="button"
              aria-label="জুম বাড়াও"
              onClick={() => setZoom((z) => clampZoom(z * 1.25))}
              className="cursor-pointer rounded-lg border-2 border-[#1F2430] bg-[#FFF7E8] px-2 py-1 text-xs font-bold"
            >
              +
            </button>
          </div>
        </div>
      </footer>
    </main>
  );
}
