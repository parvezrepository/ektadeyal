"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  CHAT_COOLDOWN_MS,
  CHAT_TTL_MS,
  DEFAULT_WALL_THEME,
  DEFAULT_ZOOM,
  MAX_CHAT_LENGTH,
  MAX_ZOOM,
  MIN_ZOOM,
  PROXIMITY_RANGE_PX,
  TILE_PITCH,
  TILE_SIZE,
  TileCache,
  cameraForTile,
  declusterRemoteAvatars,
  getDhakaDateString,
  getPencilColorForId,
  getVisibleTileBounds,
  getWallPatternMetrics,
  parseCenterCoords,
  toBanglaDigits,
  zoomAtScreenPoint,
  type ArtistIdentity,
  type AvatarState,
  type CameraState,
  type DrawingComment,
  type FilledTile,
  type LockedTile,
  type ReactionEmoji,
  type SubmitResponse,
  type Tile,
  type TilesApiResponse,
  type TilesQueryBounds,
  type WallRealtimeEvent,
  type WallStats,
  type WallTheme,
} from "@/lib/wall";
import type { LiveCommentPatch } from "./TileDetailSheet";

// Lazy-load heavy Studio and Detail Sheet chunks so initial `/` load stays ultra-fast
const DrawingStudio = dynamic(
  () => import("./DrawingStudio").then((mod) => mod.DrawingStudio),
  { ssr: false },
);
const TileDetailSheet = dynamic(
  () => import("./TileDetailSheet").then((mod) => mod.TileDetailSheet),
  { ssr: false },
);

const IDENTITY_STORAGE_KEY = "ekta_deyal_identity_v1";
const POLL_IDLE_MS = 15_000;
const POLL_ACTIVE_LOCK_MS = 4_000;
const DRAG_THRESHOLD_PX = 6;
const VIEWPORT_DEBOUNCE_MS = 300;
const AVATAR_HEARTBEAT_MS = 18_000;
const AVATAR_MOVE_THROTTLE_MS = 250;
const HTTP_PREVIEW_THROTTLE_MS = 900;
const ONBOARDING_STORAGE_KEY = "ekta_deyal_onboarding_done";
const SOUND_STORAGE_KEY = "ekta_deyal_sound_enabled";

const ONBOARDING_STEPS: readonly { title: string; body: string }[] = [
  {
    title: "🎨 খালি জায়গায় আঁকো বা লেখো",
    body: "যেকোনো খালি টাইলে ক্লিক করো অথবা নিচের \"দেয়ালে আঁকো\" চাপো — লগইন ছাড়াই আঁকা যাবে!",
  },
  {
    title: "✏️ পেন্সিল নিয়ে হাঁটো ও চ্যাট করো",
    body: "উপরের \"হাঁটো ও চ্যাট\" বাটনে ক্লিক করে পেন্সিল ক্যারেক্টার নামাও ও বন্ধুদের সাথে লাইভ কথা বলো!",
  },
  {
    title: "❤️ রিঅ্যাকশন ও ইনভাইট করো",
    body: "অন্যের ছবিতে ক্লিক করে ❤️/🔥/😂 দাও, পোস্টকার্ড সেভ করো এবং পাশের জায়গায় বন্ধুদের ডাকো!",
  },
];

function playWallAudioTone(kind: "chat" | "wave" | "tile"): void {
  if (typeof window === "undefined") return;
  try {
    const AudioCtx = window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const now = ctx.currentTime;
    osc.type = "sine";
    if (kind === "chat") {
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.exponentialRampToValueAtTime(760, now + 0.08);
    } else if (kind === "wave") {
      osc.frequency.setValueAtTime(620, now);
      osc.frequency.exponentialRampToValueAtTime(880, now + 0.09);
    } else {
      osc.frequency.setValueAtTime(440, now);
      osc.frequency.exponentialRampToValueAtTime(660, now + 0.12);
    }
    gain.gain.setValueAtTime(0.06, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.15);
    osc.onended = () => {
      void ctx.close().catch(() => undefined);
    };
  } catch {
    // Ignore autoplay/WebAudio restrictions
  }
}

function boundsKey(bounds: TilesQueryBounds): string {
  return `${bounds.minX},${bounds.maxX},${bounds.minY},${bounds.maxY}`;
}

function getAvatarSpawnOffset(id: string): { dx: number; dy: number } {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const angle = ((hash >>> 0) % 360) * (Math.PI / 180);
  const radius = 44 + ((hash >>> 8) % 20);
  return {
    dx: Math.round(Math.cos(angle) * radius),
    dy: Math.round(Math.sin(angle) * radius),
  };
}

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  if (typeof document !== "undefined") {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.position = "fixed";
    el.style.top = "-9999px";
    document.body.appendChild(el);
    el.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      document.body.removeChild(el);
    }
  }
  return false;
}

const PencilAvatarView = React.memo(function PencilAvatarView({
  avatar,
  isSelf,
  clusterCount = 1,
  showChat = true,
  is3dMode = false,
}: {
  avatar: AvatarState;
  isSelf: boolean;
  clusterCount?: number;
  showChat?: boolean;
  is3dMode?: boolean;
}) {
  const moving = Math.hypot(avatar.vx, avatar.vy) > 4;
  const facingLeft = avatar.vx < -4;
  const speedClass = moving ? (avatar.sprinting ? "animate-pencil-sprint" : "animate-pencil-walk") : "";
  const gradSuffix = avatar.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16) || "av";
  const activeChat = showChat && avatar.chat ? avatar.chat : null;

  return (
    <div
      data-testid={isSelf ? "my-pencil-avatar" : `other-pencil-avatar-${avatar.id}`}
      data-sprinting={avatar.sprinting && moving ? "true" : "false"}
      data-moving={moving ? "true" : "false"}
      style={{
        left: avatar.x,
        top: avatar.y,
        transform: is3dMode
          ? "translate(-50%, -84%) translateZ(34px)"
          : "translate(-50%, -84%)",
      }}
      className="pointer-events-none absolute z-15 flex select-none flex-col items-center transition-opacity duration-200"
    >
      {activeChat ? (
        <div
          data-testid={isSelf ? "my-chat-bubble" : "other-chat-bubble"}
          className="relative mb-1 max-w-[205px] whitespace-normal break-words rounded-xl border-2 border-[#1F2430] bg-[#FFFDF8] px-2.5 py-1 text-center text-[11px] font-bold leading-snug text-[#1F2430] shadow-[3px_3px_0_#1F2430]"
        >
          {activeChat}
          <span
            aria-hidden="true"
            className="absolute -bottom-1.5 left-1/2 h-2.5 w-2.5 -translate-x-1/2 rotate-45 border-b-2 border-r-2 border-[#1F2430] bg-[#FFFDF8]"
          />
        </div>
      ) : avatar.wave ? (
        <span className="mb-0.5 animate-bounce rounded-full border border-[#1F2430] bg-[#FFFDF8] px-2 py-0.5 text-sm shadow-[2px_2px_0_#1F2430]">
          {avatar.wave}
        </span>
      ) : null}

      <div
        className={`relative flex items-center justify-center drop-shadow-[0_6px_8px_rgba(31,36,48,0.28)] ${speedClass}`}
        style={{ transform: facingLeft ? "scaleX(-1)" : undefined }}
      >
        {avatar.sprinting && moving ? (
          <span aria-hidden="true" className="-mr-1 text-xs font-black text-[#FF6B4A]">
            💨
          </span>
        ) : null}
        <svg width="46" height="62" viewBox="0 0 46 62" fill="none" aria-hidden="true">
          <defs>
            <linearGradient id={`body-${gradSuffix}`} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.45" />
              <stop offset="28%" stopColor={avatar.color} stopOpacity="1" />
              <stop offset="76%" stopColor={avatar.color} stopOpacity="0.92" />
              <stop offset="100%" stopColor="#1F2430" stopOpacity="0.42" />
            </linearGradient>
            <linearGradient id={`cap-${gradSuffix}`} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#FFB3C1" />
              <stop offset="45%" stopColor="#FF758F" />
              <stop offset="100%" stopColor="#B83B5E" />
            </linearGradient>
            <linearGradient id={`metal-${gradSuffix}`} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#F8FAFC" />
              <stop offset="50%" stopColor="#CBD5E1" />
              <stop offset="100%" stopColor="#64748B" />
            </linearGradient>
            <linearGradient id={`wood-${gradSuffix}`} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#FDE6C4" />
              <stop offset="55%" stopColor="#E6BA86" />
              <stop offset="100%" stopColor="#B07D4B" />
            </linearGradient>
          </defs>
          {/* Grounded 3D isometric drop shadow */}
          <ellipse cx="23" cy="57" rx="13" ry="4" fill="rgba(22,26,36,0.28)" />
          {/* 3D Animated Boots */}
          <g className={moving ? "animate-pencil-leg-a" : ""}>
            <path d="M18 44 L15 53" stroke="#1F2430" strokeWidth="3" strokeLinecap="round" />
            <ellipse cx="16.5" cy="54" rx="4.2" ry="2.4" fill="#2B3345" stroke="#1F2430" strokeWidth="1.4" />
          </g>
          <g className={moving ? "animate-pencil-leg-b" : ""}>
            <path d="M28 44 L31 53" stroke="#1F2430" strokeWidth="3" strokeLinecap="round" />
            <ellipse cx="32.5" cy="54" rx="4.2" ry="2.4" fill="#1F2430" stroke="#1F2430" strokeWidth="1.4" />
          </g>
          {/* 3D Arms */}
          <path d="M13 24 Q7 28 10 34" stroke="#1F2430" strokeWidth="2.4" strokeLinecap="round" />
          <path d="M33 24 Q39 27 37 33" stroke="#1F2430" strokeWidth="2.4" strokeLinecap="round" />
          {/* Cylindrical 3D Pencil Body */}
          <rect x="13" y="4" width="20" height="8" rx="4" fill={`url(#cap-${gradSuffix})`} stroke="#1F2430" strokeWidth="1.8" />
          <rect x="13" y="10" width="20" height="4.5" fill={`url(#metal-${gradSuffix})`} stroke="#1F2430" strokeWidth="1.6" />
          <rect x="13" y="14.5" width="20" height="22" fill={avatar.color} stroke="#1F2430" strokeWidth="1.8" />
          <rect x="13" y="14.5" width="20" height="22" fill={`url(#body-${gradSuffix})`} opacity="0.55" />
          <path d="M16.5 16 V35" stroke="rgba(255,255,255,0.52)" strokeWidth="1.8" strokeLinecap="round" />
          {/* Faceted 3D Cone + Tip */}
          <polygon points="13,36.5 33,36.5 23,47.5" fill={`url(#wood-${gradSuffix})`} stroke="#1F2430" strokeWidth="1.8" strokeLinejoin="round" />
          <polygon points="20,44.2 26,44.2 23,47.5" fill="#1F2430" />
          {/* Expressive Glossy Face */}
          <ellipse cx="19.2" cy="23.5" rx="2.4" ry="2.8" fill="#FFFDF8" />
          <ellipse cx="27.2" cy="23.5" rx="2.4" ry="2.8" fill="#FFFDF8" />
          <circle cx="19.8" cy="23.7" r="1.4" fill="#1F2430" />
          <circle cx="27.8" cy="23.7" r="1.4" fill="#1F2430" />
          <circle cx="20.4" cy="22.8" r="0.55" fill="#FFFFFF" />
          <circle cx="28.4" cy="22.8" r="0.55" fill="#FFFFFF" />
          <path d="M20.5 28.5 Q23.5 31.2 26.5 28.5" stroke="#1F2430" strokeWidth="1.7" strokeLinecap="round" />
        </svg>

        {clusterCount > 1 ? (
          <span
            style={{ transform: facingLeft ? "scaleX(-1)" : undefined }}
            className="absolute -right-1.5 -top-1 rounded-full border border-[#1F2430] bg-[#0E9594] px-1.5 py-0.2 text-[9px] font-bold text-white"
          >
            +{toBanglaDigits(clusterCount - 1)}
          </span>
        ) : null}
      </div>

      <span
        className={`-mt-0.5 max-w-[118px] truncate rounded-full border px-2 py-0.5 text-[10px] font-bold shadow-xs ${
          isSelf
            ? "border-[#1F2430] bg-[#FFC53D] text-[#1F2430]"
            : "border-[#1F2430]/40 bg-[#1F2430]/85 text-white"
        }`}
      >
        {avatar.name}
        {isSelf ? " (তুমি)" : ""}
      </span>
    </div>
  );
});

interface WallCanvasProps {
  camera: CameraState;
  onCameraChange: React.Dispatch<React.SetStateAction<CameraState>>;
  isRecentering: boolean;
  onCancelRecentering: () => void;
  onRecenterAnimationEnd: () => void;
  tileCacheRef: React.MutableRefObject<TileCache>;
  cacheRevision: number;
  pollRevision: number;
  onStatsUpdate: (stats: WallStats) => void;
  onAvatarsSnapshot?: (avatars: AvatarState[]) => void;
  onWsAvailable?: (enabled: boolean) => void;
  onViewportSizeChange?: (size: { width: number; height: number }) => void;
  onHasVisibleLockedChange?: (hasLocked: boolean) => void;
  onSelectTile: (tile: FilledTile) => void;
  onEmptyWallClick: (x: number, y: number) => void;
  onLockedClick: (tile: LockedTile) => void;
  totalFilledTiles?: number;
  wallTheme: WallTheme;
  invitedCoord?: { x: number; y: number } | null;
  is3dMode: boolean;
  avatars: AvatarState[];
  myAvatar: AvatarState | null;
  chatClock: number;
}

function WallCanvas({
  camera,
  onCameraChange,
  isRecentering,
  onCancelRecentering,
  onRecenterAnimationEnd,
  tileCacheRef,
  cacheRevision,
  pollRevision,
  onStatsUpdate,
  onAvatarsSnapshot,
  onWsAvailable,
  onViewportSizeChange,
  onHasVisibleLockedChange,
  onSelectTile,
  onEmptyWallClick,
  onLockedClick,
  totalFilledTiles,
  wallTheme,
  invitedCoord,
  is3dMode,
  avatars,
  myAvatar,
  chatClock,
}: WallCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState<{ width: number; height: number }>(() =>
    typeof window !== "undefined"
      ? { width: window.innerWidth, height: window.innerHeight }
      : { width: 0, height: 0 },
  );
  const [fetchRevision, setFetchRevision] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [hoverCoord, setHoverCoord] = useState<{ x: number; y: number } | null>(null);
  const [touchTapCoord, setTouchTapCoord] = useState<{ x: number; y: number } | null>(null);
  const [tilt3d, setTilt3d] = useState<{ rx: number; ry: number }>({ rx: 8, ry: -6 });

  const cameraRef = useRef<CameraState>(camera);
  cameraRef.current = camera;

  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const onStatsUpdateRef = useRef(onStatsUpdate);
  onStatsUpdateRef.current = onStatsUpdate;
  const onAvatarsSnapshotRef = useRef(onAvatarsSnapshot);
  onAvatarsSnapshotRef.current = onAvatarsSnapshot;

  const onWsAvailableRef = useRef(onWsAvailable);
  onWsAvailableRef.current = onWsAvailable;

  const onViewportSizeChangeRef = useRef(onViewportSizeChange);
  onViewportSizeChangeRef.current = onViewportSizeChange;

  const hasFiredInitialFetchRef = useRef(false);
  const debounceTimerRef = useRef<number | null>(null);
  const pendingRequestsRef = useRef<Map<string, Promise<void>>>(new Map());
  const isMountedRef = useRef(true);

  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragOriginRef = useRef<{ x: number; y: number } | null>(null);
  const hasDraggedRef = useRef(false);
  const hadMultiTouchRef = useRef(false);
  const lastPointerTypeRef = useRef<string>("mouse");
  const suppressClickUntilRef = useRef(0);
  const pendingCamRef = useRef<CameraState | null>(null);
  const rafCamIdRef = useRef<number | null>(null);
  const inertiaRafRef = useRef<number | null>(null);
  const velocityRef = useRef<{ vx: number; vy: number; lastTs: number }>({ vx: 0, vy: 0, lastTs: 0 });

  const stopInertia = useCallback(() => {
    if (inertiaRafRef.current !== null) {
      window.cancelAnimationFrame(inertiaRafRef.current);
      inertiaRafRef.current = null;
    }
  }, []);

  const scheduleCameraUpdate = useCallback(
    (updater: (prev: CameraState) => CameraState) => {
      const base = pendingCamRef.current ?? cameraRef.current;
      const next = updater(base);
      pendingCamRef.current = next;
      cameraRef.current = next;
      if (rafCamIdRef.current !== null) return;
      rafCamIdRef.current = window.requestAnimationFrame(() => {
        rafCamIdRef.current = null;
        const flushed = pendingCamRef.current;
        pendingCamRef.current = null;
        if (flushed) onCameraChange(flushed);
      });
    },
    [onCameraChange],
  );

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (debounceTimerRef.current !== null) window.clearTimeout(debounceTimerRef.current);
      if (rafCamIdRef.current !== null) window.cancelAnimationFrame(rafCamIdRef.current);
      if (inertiaRafRef.current !== null) window.cancelAnimationFrame(inertiaRafRef.current);
    };
  }, []);

  const visibleTiles = useMemo<Tile[]>(() => {
    if (viewport.width <= 0 || viewport.height <= 0) return [];
    const bounds = getVisibleTileBounds(camera, viewport.width, viewport.height, 1);
    return tileCacheRef.current.getTilesInBounds(bounds);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camera, viewport, cacheRevision, fetchRevision, tileCacheRef]);

  useEffect(() => {
    onHasVisibleLockedChange?.(visibleTiles.some((t) => t.status === "locked"));
    setTouchTapCoord((prev) => {
      if (!prev) return null;
      const existing = tileCacheRef.current.getTile(prev.x, prev.y);
      return existing && existing.status !== "frontier" ? null : prev;
    });
    setHoverCoord((prev) => {
      if (!prev) return null;
      const existing = tileCacheRef.current.getTile(prev.x, prev.y);
      return existing && existing.status !== "frontier" ? null : prev;
    });
  }, [visibleTiles, onHasVisibleLockedChange, tileCacheRef]);

  const fetchTilesForBounds = useCallback(
    (bounds: TilesQueryBounds): Promise<void> => {
      const key = boundsKey(bounds);
      const existing = pendingRequestsRef.current.get(key);
      if (existing) return existing;

      const requestStartedAt = Date.now();
      const params = new URLSearchParams({
        minX: String(bounds.minX),
        maxX: String(bounds.maxX),
        minY: String(bounds.minY),
        maxY: String(bounds.maxY),
      });

      const requestPromise = fetch(`/api/tiles?${params.toString()}`, {
        method: "GET",
        headers: { Accept: "application/json" },
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(`Tiles fetch failed with status ${res.status}`);
          const data = (await res.json()) as TilesApiResponse;
          tileCacheRef.current.mergeResponse(bounds, data, requestStartedAt);
          if (!isMountedRef.current) return;
          if (typeof data.wsEnabled === "boolean") onWsAvailableRef.current?.(data.wsEnabled);
          if (Array.isArray(data.avatars)) onAvatarsSnapshotRef.current?.(data.avatars);
          onStatsUpdateRef.current(data.stats);
          setFetchRevision((r) => r + 1);
        })
        .catch(() => undefined)
        .finally(() => {
          pendingRequestsRef.current.delete(key);
        });

      pendingRequestsRef.current.set(key, requestPromise);
      return requestPromise;
    },
    [tileCacheRef],
  );

  useEffect(() => {
    if (pollRevision === 0) return;
    const vp = viewportRef.current;
    if (vp.width <= 0 || vp.height <= 0) return;
    const bounds = getVisibleTileBounds(cameraRef.current, vp.width, vp.height, 1);
    void fetchTilesForBounds(bounds);
  }, [pollRevision, fetchTilesForBounds]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const updateSize = (rawW: number, rawH: number) => {
      const width = Math.round(rawW);
      const height = Math.round(rawH);
      if (width <= 0 || height <= 0) return;
      setViewport((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
      onViewportSizeChangeRef.current?.({ width, height });
    };

    const rect = el.getBoundingClientRect();
    updateSize(rect.width, rect.height);

    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (entry) updateSize(entry.contentRect.width, entry.contentRect.height);
      });
      observer.observe(el);
      return () => observer.disconnect();
    }

    const handleWindowResize = () => {
      const nextRect = el.getBoundingClientRect();
      updateSize(nextRect.width, nextRect.height);
    };
    window.addEventListener("resize", handleWindowResize);
    return () => window.removeEventListener("resize", handleWindowResize);
  }, []);

  useEffect(() => {
    if (viewport.width <= 0 || viewport.height <= 0) return;
    const bounds = getVisibleTileBounds(camera, viewport.width, viewport.height, 1);
    const uncovered = tileCacheRef.current.getUncoveredBounds(bounds);

    if (!hasFiredInitialFetchRef.current) {
      hasFiredInitialFetchRef.current = true;
      if (uncovered) void fetchTilesForBounds(uncovered);
      return;
    }

    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }

    if (!uncovered) return;

    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      const vp = viewportRef.current;
      if (vp.width <= 0 || vp.height <= 0) return;
      const latestBounds = getVisibleTileBounds(cameraRef.current, vp.width, vp.height, 1);
      const latestUncovered = tileCacheRef.current.getUncoveredBounds(latestBounds);
      if (latestUncovered) void fetchTilesForBounds(latestUncovered);
    }, VIEWPORT_DEBOUNCE_MS);
  }, [camera, viewport, tileCacheRef, fetchTilesForBounds]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      stopInertia();
      onCancelRecentering();
      // Two-finger trackpad swipe or Shift+Wheel pans smoothly; pinch (ctrl/meta) or mouse vertical wheel zooms
      if (!event.ctrlKey && !event.metaKey && (Math.abs(event.deltaX) > 0 || event.shiftKey)) {
        const dx = event.shiftKey && event.deltaX === 0 ? event.deltaY : event.deltaX;
        const dy = event.shiftKey && event.deltaX === 0 ? 0 : event.deltaY;
        scheduleCameraUpdate((prev) => ({ ...prev, panX: prev.panX - dx, panY: prev.panY - dy }));
        return;
      }
      const rect = el.getBoundingClientRect();
      const pointX = event.clientX - rect.left;
      const pointY = event.clientY - rect.top;
      const sensitivity = event.ctrlKey || event.metaKey ? 0.008 : 0.0016;
      const zoomFactor = Math.exp(-event.deltaY * sensitivity);
      scheduleCameraUpdate((prev) =>
        zoomAtScreenPoint(prev, prev.zoom * zoomFactor, pointX, pointY, rect.width, rect.height),
      );
    };

    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => el.removeEventListener("wheel", handleWheel);
  }, [onCancelRecentering, scheduleCameraUpdate, stopInertia]);

  const screenToTileCoord = useCallback((clientX: number, clientY: number): { x: number; y: number } | null => {
    const el = containerRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const cam = cameraRef.current;
    const worldX = (clientX - rect.left - rect.width / 2 - cam.panX) / cam.zoom;
    const worldY = (clientY - rect.top - rect.height / 2 - cam.panY) / cam.zoom;
    const tx = Math.round(worldX / TILE_PITCH);
    const ty = Math.round(worldY / TILE_PITCH);
    return { x: tx === 0 ? 0 : tx, y: ty === 0 ? 0 : ty };
  }, []);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    lastPointerTypeRef.current = event.pointerType || "mouse";
    const targetEl = event.target as HTMLElement | null;
    if (targetEl?.closest?.("header, aside, [data-testid='avatar-control-bar']")) return;
    stopInertia();
    onCancelRecentering();
    velocityRef.current = { vx: 0, vy: 0, lastTs: performance.now() };
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointersRef.current.size === 1) {
      dragOriginRef.current = { x: event.clientX, y: event.clientY };
      hasDraggedRef.current = false;
      hadMultiTouchRef.current = false;
    } else if (pointersRef.current.size >= 2) {
      hasDraggedRef.current = true;
      hadMultiTouchRef.current = true;
      setIsDragging(true);
      setHoverCoord(null);
      setTouchTapCoord(null);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {}
    }
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const prevPoint = pointersRef.current.get(event.pointerId);
    if (!prevPoint) {
      if (event.pointerType === "mouse" && pointersRef.current.size === 0) {
        if (is3dMode && containerRef.current) {
          const rect = containerRef.current.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            const relX = (event.clientX - rect.left) / rect.width;
            const relY = (event.clientY - rect.top) / rect.height;
            setTilt3d({
              rx: Math.round((0.5 - relY) * 12 * 10) / 10,
              ry: Math.round((relX - 0.5) * 16 * 10) / 10,
            });
          }
        }
        const coord = screenToTileCoord(event.clientX, event.clientY);
        if (coord) {
          const existing = tileCacheRef.current.getTile(coord.x, coord.y);
          setHoverCoord((prev) => {
            if (existing) return null;
            if (prev && prev.x === coord.x && prev.y === coord.y) return prev;
            return coord;
          });
        }
      }
      return;
    }

    if (pointersRef.current.size === 1) {
      const dragThreshold = event.pointerType === "touch" ? 14 : DRAG_THRESHOLD_PX;
      if (!hasDraggedRef.current && dragOriginRef.current) {
        const distance = Math.hypot(event.clientX - dragOriginRef.current.x, event.clientY - dragOriginRef.current.y);
        if (distance > dragThreshold) {
          hasDraggedRef.current = true;
          setIsDragging(true);
          setHoverCoord(null);
          setTouchTapCoord(null);
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {}
        }
      }

      if (hasDraggedRef.current) {
        const dx = event.clientX - prevPoint.x;
        const dy = event.clientY - prevPoint.y;
        const now = performance.now();
        const dtSec = Math.max(0.004, Math.min(0.06, (now - velocityRef.current.lastTs) / 1000));
        velocityRef.current = {
          vx: velocityRef.current.vx * 0.55 + (dx / dtSec) * 0.45,
          vy: velocityRef.current.vy * 0.55 + (dy / dtSec) * 0.45,
          lastTs: now,
        };
        scheduleCameraUpdate((prev) => ({ ...prev, panX: prev.panX + dx, panY: prev.panY + dy }));
      }
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      return;
    }

    if (pointersRef.current.size === 2) {
      let otherPoint: { x: number; y: number } | null = null;
      for (const [id, pt] of pointersRef.current.entries()) {
        if (id !== event.pointerId) {
          otherPoint = pt;
          break;
        }
      }
      if (!otherPoint) {
        pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        return;
      }

      const prevMidX = (prevPoint.x + otherPoint.x) / 2;
      const prevMidY = (prevPoint.y + otherPoint.y) / 2;
      const prevDist = Math.hypot(otherPoint.x - prevPoint.x, otherPoint.y - prevPoint.y);
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

      const nextMidX = (event.clientX + otherPoint.x) / 2;
      const nextMidY = (event.clientY + otherPoint.y) / 2;
      const nextDist = Math.hypot(otherPoint.x - event.clientX, otherPoint.y - event.clientY);
      const rect = event.currentTarget.getBoundingClientRect();

      scheduleCameraUpdate((prev) => {
        const panned: CameraState = { ...prev, panX: prev.panX + (nextMidX - prevMidX), panY: prev.panY + (nextMidY - prevMidY) };
        if (prevDist > 1 && nextDist > 1) {
          return zoomAtScreenPoint(panned, prev.zoom * (nextDist / prevDist), nextMidX - rect.left, nextMidY - rect.top, rect.width, rect.height);
        }
        return panned;
      });
      return;
    }

    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
  };

  const handlePointerEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(event.pointerId);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {}

    if (pointersRef.current.size === 0) {
      const wasPanningSingle = hasDraggedRef.current && !hadMultiTouchRef.current;
      if (hasDraggedRef.current || hadMultiTouchRef.current) {
        suppressClickUntilRef.current = Date.now() + 450;
      }
      hasDraggedRef.current = false;
      hadMultiTouchRef.current = false;
      dragOriginRef.current = null;
      setIsDragging(false);

      // Gentle 60fps friction glide on fast touch/mouse flicks (silent no-op if finger stopped before lift)
      const now = performance.now();
      let { vx, vy } = velocityRef.current;
      if (wasPanningSingle && now - velocityRef.current.lastTs <= 55 && Math.hypot(vx, vy) > 160) {
        let prevTick = now;
        const glide = (ts: number) => {
          const dt = Math.min(0.05, Math.max(0.004, (ts - prevTick) / 1000));
          prevTick = ts;
          const decay = Math.pow(0.06, dt); // smooth ~0.5s glide
          vx *= decay;
          vy *= decay;
          if (Math.hypot(vx, vy) < 20) {
            inertiaRafRef.current = null;
            return;
          }
          onCameraChange((prev) => ({
            ...prev,
            panX: prev.panX + vx * dt,
            panY: prev.panY + vy * dt,
          }));
          inertiaRafRef.current = window.requestAnimationFrame(glide);
        };
        inertiaRafRef.current = window.requestAnimationFrame(glide);
      }
    }
  };

  const handleClickCapture = (event: React.MouseEvent<HTMLDivElement>) => {
    if (Date.now() < suppressClickUntilRef.current) {
      event.stopPropagation();
      event.preventDefault();
    }
  };

  const handleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (Date.now() < suppressClickUntilRef.current) return;
    const targetEl = event.target as HTMLElement | null;
    if (
      targetEl?.closest?.(
        "[data-tile-id], header, aside, [data-testid='avatar-control-bar'], button, a, input, form",
      )
    ) {
      return;
    }
    const coord = screenToTileCoord(event.clientX, event.clientY);
    if (!coord) return;
    const existing = tileCacheRef.current.getTile(coord.x, coord.y);
    if (!existing || existing.status === "frontier") {
      // On mobile touch, tap once to preview spot & tap pill to open Studio so accidental touches never lock a tile
      if (lastPointerTypeRef.current === "touch") {
        if (touchTapCoord && touchTapCoord.x === coord.x && touchTapCoord.y === coord.y) {
          setTouchTapCoord(null);
          onEmptyWallClick(coord.x, coord.y);
        } else {
          setTouchTapCoord(coord);
        }
        return;
      }
      setTouchTapCoord(null);
      onEmptyWallClick(coord.x, coord.y);
    }
  };

  const focusX = myAvatar ? myAvatar.x : -camera.panX / camera.zoom;
  const focusY = myAvatar ? myAvatar.y : -camera.panY / camera.zoom;
  const showAvatarsAtZoom = camera.zoom >= 0.25;
  const clusteredRemotes = useMemo(
    () =>
      showAvatarsAtZoom
        ? declusterRemoteAvatars(avatars, focusX, focusY, chatClock, 16, 4, 72, PROXIMITY_RANGE_PX)
        : [],
    [avatars, focusX, focusY, chatClock, showAvatarsAtZoom],
  );
  const myChatVisible = Boolean(
    myAvatar?.chat && typeof myAvatar.chatAt === "number" && chatClock - myAvatar.chatAt <= CHAT_TTL_MS,
  );

  const showOriginInvite =
    totalFilledTiles === 0 && !visibleTiles.some((t) => t.x === 0 && t.y === 0);
  const patternMetrics = getWallPatternMetrics(wallTheme, camera.zoom);
  const bgOffsetX = (((camera.panX % patternMetrics.repeatW) + patternMetrics.repeatW) % patternMetrics.repeatW) - patternMetrics.repeatW;
  const bgOffsetY = (((camera.panY % patternMetrics.repeatH) + patternMetrics.repeatH) % patternMetrics.repeatH) - patternMetrics.repeatH;

  return (
    <div
      ref={containerRef}
      data-testid="wall-canvas"
      data-3d-mode={is3dMode ? "true" : "false"}
      role="region"
      aria-label="একটা দেয়াল ইন্টারেক্টিভ ক্যানভাস"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onPointerLeave={() => {
        setHoverCoord(null);
        if (is3dMode) setTilt3d({ rx: 8, ry: -6 });
      }}
      onClickCapture={handleClickCapture}
      onClick={handleClick}
      style={{
        touchAction: "none",
        backgroundColor: patternMetrics.backgroundColor,
      }}
      className={`relative h-full w-full select-none overflow-hidden ${
        is3dMode ? "wall-3d-stage" : ""
      } ${isDragging ? "cursor-grabbing" : "cursor-crosshair"}`}
    >
      {/* GPU-translated repeating wall pattern avoids CPU SVG re-rasterization while panning */}
      <div
        aria-hidden="true"
        style={{
          inset: `-${Math.ceil(Math.max(patternMetrics.repeatW, patternMetrics.repeatH)) + 24}px`,
          backgroundImage: patternMetrics.patternImage,
          backgroundSize: `${patternMetrics.repeatW}px ${patternMetrics.repeatH}px`,
          backgroundPosition: "center center",
          transform: `translate3d(${bgOffsetX}px, ${bgOffsetY}px, 0)`,
        }}
        className="pointer-events-none absolute will-change-transform"
      />
      {patternMetrics.vignetteImage ? (
        <div
          aria-hidden="true"
          style={{ backgroundImage: patternMetrics.vignetteImage }}
          className="pointer-events-none absolute inset-0"
        />
      ) : null}
      <div
        style={{
          transform: is3dMode
            ? `perspective(1200px) rotateX(${tilt3d.rx}deg) rotateY(${tilt3d.ry}deg)`
            : undefined,
          transformStyle: is3dMode ? "preserve-3d" : undefined,
        }}
        className={`pointer-events-none relative h-full w-full ${
          is3dMode ? "transition-transform duration-200 ease-out" : ""
        }`}
      >
        <div
          data-testid="wall-world"
          onTransitionEnd={(event) => {
            if (event.target === event.currentTarget && isRecentering) {
              onRecenterAnimationEnd();
            }
          }}
          style={{
            transformOrigin: "0 0",
            transform: `translate3d(${camera.panX}px, ${camera.panY}px, 0) scale(${camera.zoom})`,
            transformStyle: is3dMode ? "preserve-3d" : undefined,
          }}
          className={`pointer-events-none absolute left-1/2 top-1/2 will-change-transform ${
            isRecentering ? "transition-transform duration-300 ease-out" : ""
          }`}
        >
        {showOriginInvite ? (
          <button
            type="button"
            data-testid="origin-invite-btn"
            onClick={(e) => {
              e.stopPropagation();
              onEmptyWallClick(0, 0);
            }}
            style={{ left: -140, top: -58, width: 280, height: 116 }}
            className="pointer-events-auto absolute flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-3xl border-2 border-[#1F2430]/20 bg-[#FFFDF8]/85 px-4 py-3 text-center shadow-[0_8px_24px_rgba(31,36,48,0.07)] backdrop-blur-xs transition-transform hover:scale-[1.03] hover:border-[#FF6B4A]/70 focus-visible:outline-2 focus-visible:outline-[#FF6B4A]"
          >
            <span className="font-heading text-base font-bold text-[#1F2430]">
              দেয়ালে প্রথম আঁচড় দাও
            </span>
            <span className="text-xs font-semibold text-[#0E9594]">
              এখানে ক্লিক করো বা যেখানে খুশি আঁকো
            </span>
          </button>
        ) : null}

        {invitedCoord && !visibleTiles.some((t) => t.x === invitedCoord.x && t.y === invitedCoord.y) ? (
          <button
            type="button"
            data-testid="invited-spot-btn"
            onClick={(e) => {
              e.stopPropagation();
              onEmptyWallClick(invitedCoord.x, invitedCoord.y);
            }}
            style={{
              left: invitedCoord.x * TILE_PITCH - TILE_SIZE / 2,
              top: invitedCoord.y * TILE_PITCH - TILE_SIZE / 2,
              width: TILE_SIZE,
              height: TILE_SIZE,
            }}
            className="pointer-events-auto absolute flex cursor-pointer flex-col items-center justify-center gap-1 rounded-2xl border-2 border-dashed border-[#FF6B4A] bg-[#FF6B4A]/10 p-2 text-center shadow-[0_6px_18px_rgba(255,107,74,0.18)] animate-pulse"
          >
            <span className="font-heading text-sm font-bold text-[#1F2430]">বন্ধু ডেকেছে! ✨</span>
            <span className="text-[11px] font-semibold text-[#FF6B4A]">এখানে আঁকতে ক্লিক করো</span>
          </button>
        ) : null}

        {touchTapCoord ? (
          <div
            style={{
              left: touchTapCoord.x * TILE_PITCH - TILE_SIZE / 2,
              top: touchTapCoord.y * TILE_PITCH - TILE_SIZE / 2,
              width: TILE_SIZE,
              height: TILE_SIZE,
            }}
            className="pointer-events-auto absolute z-10 flex flex-col items-center justify-center gap-1.5 rounded-2xl border-2 border-dashed border-[#0E9594] bg-[#FFFDF8]/88 p-2 text-center shadow-[0_6px_18px_rgba(14,149,148,0.2)] backdrop-blur-xs"
          >
            <button
              type="button"
              data-testid="touch-confirm-draw-btn"
              onClick={(e) => {
                e.stopPropagation();
                const picked = touchTapCoord;
                setTouchTapCoord(null);
                onEmptyWallClick(picked.x, picked.y);
              }}
              className="wall-btn cursor-pointer bg-[#0E9594] px-3 py-1.5 text-xs font-bold text-white"
            >
              এখানে আঁকো ✏️
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setTouchTapCoord(null);
              }}
              className="cursor-pointer text-[11px] font-bold text-[#1F2430]/70 underline"
            >
              বাতিল
            </button>
          </div>
        ) : null}

        {hoverCoord ? (
          <div
            aria-hidden="true"
            style={{
              left: hoverCoord.x * TILE_PITCH - TILE_SIZE / 2,
              top: hoverCoord.y * TILE_PITCH - TILE_SIZE / 2,
              width: TILE_SIZE,
              height: TILE_SIZE,
            }}
            className="pointer-events-none absolute flex items-end justify-center pb-2"
          >
            <span className="absolute left-1.5 top-1.5 h-3 w-3 rounded-tl border-l-2 border-t-2 border-[#0E9594]/50" />
            <span className="absolute right-1.5 top-1.5 h-3 w-3 rounded-tr border-r-2 border-t-2 border-[#0E9594]/50" />
            <span className="absolute bottom-1.5 left-1.5 h-3 w-3 rounded-bl border-b-2 border-l-2 border-[#0E9594]/50" />
            <span className="absolute bottom-1.5 right-1.5 h-3 w-3 rounded-br border-b-2 border-r-2 border-[#0E9594]/50" />
            <span className="rounded-full bg-[#FFFDF8]/90 px-2.5 py-0.5 text-[11px] font-bold text-[#0E9594] shadow-xs">
              আঁকো
            </span>
          </div>
        ) : null}

        {visibleTiles.map((tile) => {
          const left = tile.x * TILE_PITCH - TILE_SIZE / 2;
          const top = tile.y * TILE_PITCH - TILE_SIZE / 2;

          if (tile.status === "filled") {
            return (
              <button
                key={tile.id}
                type="button"
                data-tile-id={tile.id}
                data-tile-status="filled"
                data-tile-hidden={tile.isHidden ? "true" : "false"}
                aria-label={`টাইল (${tile.x}, ${tile.y}) — শিল্পী: ${tile.artistName}`}
                onClick={() => onSelectTile(tile)}
                style={{ left, top, width: TILE_SIZE, height: TILE_SIZE, contain: "layout style paint" }}
                className={`pointer-events-auto absolute cursor-pointer overflow-hidden border-0 bg-transparent p-0 transition-transform hover:z-10 hover:rounded-lg hover:outline-2 hover:outline-[#FF6B4A]/75 focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-[#FF6B4A] ${
                  tile.isNew ? "animate-tile-pop" : ""
                } ${is3dMode ? "shadow-[6px_10px_18px_rgba(31,36,48,0.25)] ring-1 ring-white/40" : ""}`}
              >
                {tile.isHidden ? (
                  <div className="flex h-full w-full flex-col items-center justify-center rounded-xl bg-[#EDE4D3]/70 p-2 text-center text-[#1F2430]/60">
                    <span className="text-lg">🙈</span>
                    <span className="mt-1 text-[10px] font-bold leading-tight">
                      রিপোর্টে লুকানো
                    </span>
                  </div>
                ) : (
                  <img
                    src={tile.imageUrl}
                    alt={
                      tile.title
                        ? `${tile.title} — ${tile.artistName}`
                        : `টাইল (${tile.x}, ${tile.y}) — ${tile.artistName}`
                    }
                    width={TILE_SIZE}
                    height={TILE_SIZE}
                    decoding="async"
                    draggable={false}
                    className="pointer-events-none block h-[calc(100%+1px)] w-[calc(100%+1px)] max-w-none select-none object-cover"
                  />
                )}
              </button>
            );
          }

          if (tile.status === "frontier") return null;

          return (
            <button
              key={tile.id}
              type="button"
              data-tile-id={tile.id}
              data-tile-status="locked"
              aria-label={`লক করা টাইল (${tile.x}, ${tile.y}) — কেউ আঁকছে…`}
              onClick={() => onLockedClick(tile)}
              style={{ left, top, width: TILE_SIZE, height: TILE_SIZE, contain: "layout style paint" }}
              className={`pointer-events-auto absolute flex cursor-not-allowed flex-col items-center justify-center overflow-hidden p-0 text-center text-[#1F2430] focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-[#FFC53D] ${
                tile.previewImage
                  ? "bg-transparent"
                  : "border-2 border-dashed border-[#FF6B4A]/80 bg-[#FFF3CC]/65"
              }`}
            >
              <span className="pointer-events-none absolute left-1 top-1 h-2.5 w-2.5 border-l-2 border-t-2 border-[#FF6B4A]" />
              <span className="pointer-events-none absolute right-1 top-1 h-2.5 w-2.5 border-r-2 border-t-2 border-[#FF6B4A]" />
              <span className="pointer-events-none absolute bottom-1 left-1 h-2.5 w-2.5 border-b-2 border-l-2 border-[#FF6B4A]" />
              <span className="pointer-events-none absolute bottom-1 right-1 h-2.5 w-2.5 border-b-2 border-r-2 border-[#FF6B4A]" />

              {tile.previewImage ? (
                <>
                  <img
                    src={tile.previewImage}
                    alt={`(${tile.x}, ${tile.y}) লাইভ আঁকা চলছে`}
                    width={TILE_SIZE}
                    height={TILE_SIZE}
                    draggable={false}
                    data-testid={`live-preview-${tile.x}-${tile.y}`}
                    className="pointer-events-none block h-[calc(100%+1px)] w-[calc(100%+1px)] max-w-none select-none object-cover"
                  />
                  <span className="pointer-events-none absolute bottom-1.5 right-1.5 inline-flex items-center gap-1 rounded-full border border-[#1F2430]/30 bg-[#FFFDF8]/90 px-2 py-0.5 text-[10px] font-bold text-[#1F2430] shadow-xs">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#FF6B4A]" />
                    লাইভ
                  </span>
                </>
              ) : (
                <div className="flex flex-col items-center justify-center gap-1 rounded-2xl border border-[#FF6B4A]/65 bg-[#FFFDF8]/90 px-3 py-2 shadow-xs">
                  <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="h-4 w-4 shrink-0 text-[#FF6B4A]">
                    <path
                      d="M4 20h4l10.5-10.5a1.5 1.5 0 0 0 0-2.12l-1.88-1.88a1.5 1.5 0 0 0-2.12 0L4 16v4Z"
                      stroke="#1F2430"
                      strokeWidth="1.8"
                      strokeLinejoin="round"
                      fill="#FFC53D"
                    />
                    <path d="m13 7 4 4" stroke="#1F2430" strokeWidth="1.8" strokeLinecap="round" />
                  </svg>
                  <span className="text-[11px] font-bold leading-tight text-[#1F2430]">কেউ আঁকছে… 🔒</span>
                </div>
              )}
            </button>
          );
        })}

        {showAvatarsAtZoom
          ? clusteredRemotes.map((item) => (
              <PencilAvatarView
                key={item.avatar.id}
                avatar={item.avatar}
                isSelf={false}
                clusterCount={item.clusterCount}
                showChat={item.showChat}
                is3dMode={is3dMode}
              />
            ))
          : null}
        {showAvatarsAtZoom && myAvatar ? (
          <PencilAvatarView avatar={myAvatar} isSelf={true} showChat={myChatVisible} is3dMode={is3dMode} />
        ) : null}
        </div>
      </div>
    </div>
  );
}

export function WallShell() {
  const searchParams = useSearchParams();
  const queryString = searchParams.toString();

  const [camera, setCamera] = useState<CameraState>(() => {
    const initial = parseCenterCoords(searchParams);
    return cameraForTile(initial.x, initial.y, DEFAULT_ZOOM);
  });

  const [stats, setStats] = useState<WallStats | null>(null);
  const [selectedTile, setSelectedTile] = useState<FilledTile | null>(null);
  const [identity, setIdentity] = useState<ArtistIdentity | null>(null);
  const [todayDhaka, setTodayDhaka] = useState<string>(() => getDhakaDateString());

  const [studioCoord, setStudioCoord] = useState<{ x: number; y: number } | null>(null);
  const [editingTile, setEditingTile] = useState<FilledTile | null>(null);
  const [showRulesModal, setShowRulesModal] = useState(false);
  const [showRecoveryModal, setShowRecoveryModal] = useState(false);
  const [postSubmitCard, setPostSubmitCard] = useState<{
    tile: FilledTile;
    recoveryCode?: string;
    inviteCoord: { x: number; y: number };
  } | null>(null);
  const [nameInput, setNameInput] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [radarIndex, setRadarIndex] = useState(0);
  const [restoreCodeInput, setRestoreCodeInput] = useState("");
  const [restoreFeedback, setRestoreFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [isRecentering, setIsRecentering] = useState(false);
  const [cacheRevision, setCacheRevision] = useState(0);
  const [pollRevision, setPollRevision] = useState(0);
  const [wsAvailable, setWsAvailable] = useState<boolean | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [onlineCount, setOnlineCount] = useState<number>(1);
  const [hasVisibleLocked, setHasVisibleLocked] = useState(false);

  const [is3dMode, setIs3dMode] = useState(false);
  const [showPencil, setShowPencil] = useState(false);
  const [hideOtherAvatars, setHideOtherAvatars] = useState(false);
  const [showAvatarControls, setShowAvatarControls] = useState(false);
  const [mobileSprint, setMobileSprint] = useState(false);
  const [showMobileNameEdit, setShowMobileNameEdit] = useState(false);
  const [chatInputFocused, setChatInputFocused] = useState(false);
  const [vvBox, setVvBox] = useState<{ top: number; height: number } | null>(null);
  const [isCompactViewport, setIsCompactViewport] = useState(false);
  const chatInputFocusedRef = useRef(false);
  chatInputFocusedRef.current = chatInputFocused;
  const [showHallOfFame, setShowHallOfFame] = useState(false);
  const [liveCommentPatch, setLiveCommentPatch] = useState<LiveCommentPatch | null>(null);
  const [onboardingStep, setOnboardingStep] = useState<number | null>(null);
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [remoteAvatars, setRemoteAvatars] = useState<Record<string, AvatarState>>({});
  const [myAvatar, setMyAvatar] = useState<AvatarState | null>(null);
  const [avatarNameDraft, setAvatarNameDraft] = useState("");
  const [chatDraft, setChatDraft] = useState("");
  const [lastChatSentAt, setLastChatSentAt] = useState<number>(0);
  const [chatClock, setChatClock] = useState<number>(() => Date.now());

  const tileCacheRef = useRef<TileCache>(new TileCache());
  const identityRef = useRef<ArtistIdentity | null>(null);
  identityRef.current = identity;
  const myAvatarRef = useRef<AvatarState | null>(null);
  myAvatarRef.current = myAvatar;
  const guestAvatarIdRef = useRef<string>("");
  const chatInputRef = useRef<HTMLInputElement | null>(null);
  const keyboardPanTimerRef = useRef<number | null>(null);
  const lastAvatarNetSentRef = useRef<number>(0);
  const avatarWaveTimerRef = useRef<number | null>(null);
  const avatarChatTimerRef = useRef<number | null>(null);
  const lastChatSentAtRef = useRef<number>(0);
  const keysPressedRef = useRef<Set<string>>(new Set());
  const dpadDirRef = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const rafMoveRef = useRef<number | null>(null);
  const showPencilRef = useRef<boolean>(showPencil);
  showPencilRef.current = showPencil;
  const mobileSprintRef = useRef<boolean>(mobileSprint);
  mobileSprintRef.current = mobileSprint;
  const soundEnabledRef = useRef<boolean>(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const seenChatAtRef = useRef<Map<string, number>>(new Map());
  const seenWaveRef = useRef<Map<string, string>>(new Map());

  const wsRef = useRef<WebSocket | null>(null);
  const sendAvatarNetworkRef = useRef<(avatar: AvatarState, force?: boolean) => void>(() => {});
  const lastHttpPreviewRef = useRef<number>(0);
  const viewportSizeRef = useRef<{ width: number; height: number }>({ width: 1280, height: 720 });
  const initialQueryRef = useRef<string>(queryString);
  const initialHasExplicitCenterRef = useRef<boolean>(parseCenterCoords(searchParams).hasExplicitCenter);
  const hasAutoCenteredFreeSpotRef = useRef<boolean>(false);
  const recenterTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const commentSeqRef = useRef<number>(0);

  const showToast = useCallback((message: string) => {
    setToastMessage(message);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMessage(null), 2800);
  }, []);

  const persistIdentity = useCallback((next: ArtistIdentity) => {
    setIdentity(next);
    identityRef.current = next;
    try {
      window.localStorage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(next));
    } catch {}
  }, []);

  const ensureIdentity = useCallback(async (): Promise<ArtistIdentity> => {
    if (identityRef.current) return identityRef.current;

    try {
      const raw = window.localStorage.getItem(IDENTITY_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as ArtistIdentity;
        if (parsed?.id && parsed?.token) {
          const meRes = await fetch("/api/artists/me", { headers: { "X-Artist-Token": parsed.token } });
          if (meRes.ok) {
            const me = (await meRes.json()) as ArtistIdentity & { todayDhaka?: string };
            if (me.todayDhaka) setTodayDhaka(me.todayDhaka);
            const merged: ArtistIdentity = { ...parsed, ...me, recoveryCode: parsed.recoveryCode };
            persistIdentity(merged);
            return merged;
          }
        }
      }
    } catch {}

    let savedCustomName = "";
    try {
      savedCustomName = window.localStorage.getItem("ekta_deyal_avatar_name") ?? "";
    } catch {}
    const createRes = await fetch("/api/artists", {
      method: "POST",
      ...(savedCustomName ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ displayName: savedCustomName }) } : {}),
    });
    if (!createRes.ok) throw new Error("Failed to initialize anonymous artist");
    const created = (await createRes.json()) as ArtistIdentity & { todayDhaka?: string };
    if (created.todayDhaka) setTodayDhaka(created.todayDhaka);
    persistIdentity(created);
    return created;
  }, [persistIdentity]);

  useEffect(() => {
    try {
      if (window.localStorage.getItem(ONBOARDING_STORAGE_KEY) !== "1") {
        setOnboardingStep(0);
      }
      if (window.localStorage.getItem(SOUND_STORAGE_KEY) === "1") {
        setSoundEnabled(true);
      }
    } catch {}
  }, []);

  const dismissOnboarding = useCallback(() => {
    setOnboardingStep(null);
    try {
      window.localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");
    } catch {}
  }, []);

  const handleToggleSound = useCallback(() => {
    setSoundEnabled((prev) => {
      const next = !prev;
      soundEnabledRef.current = next;
      try {
        window.localStorage.setItem(SOUND_STORAGE_KEY, next ? "1" : "0");
      } catch {}
      if (next) playWallAudioTone("chat");
      showToast(next ? "🔊 আড্ডা ও চ্যাট সাউন্ড চালু হয়েছে!" : "🔇 সাউন্ড মিউট করা হয়েছে।");
      return next;
    });
  }, [showToast]);

  useEffect(() => {
    let hasCached = false;
    try {
      const raw = window.localStorage.getItem(IDENTITY_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as ArtistIdentity;
        if (parsed?.id && parsed?.token) {
          hasCached = true;
          setIdentity(parsed);
          identityRef.current = parsed;
        }
      }
    } catch {}

    // Skip eager POST /api/artists for read-only visitors; ensureIdentity() creates one on first draw/react/report.
    if (!hasCached || !identityRef.current) return;

    let cancelled = false;
    const cachedToken = identityRef.current.token;
    fetch("/api/artists/me", { cache: "no-store", headers: { "X-Artist-Token": cachedToken } })
      .then(async (res) => {
        if (cancelled) return;
        if (res.ok) {
          const me = (await res.json()) as ArtistIdentity & { todayDhaka?: string };
          if (cancelled || !identityRef.current) return;
          if (me.todayDhaka) setTodayDhaka(me.todayDhaka);
          persistIdentity({ ...identityRef.current, ...me, recoveryCode: identityRef.current.recoveryCode });
        } else if (res.status === 401) {
          identityRef.current = null;
          setIdentity(null);
          try {
            window.localStorage.removeItem(IDENTITY_STORAGE_KEY);
          } catch {}
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    return () => {
      if (recenterTimerRef.current !== null) window.clearTimeout(recenterTimerRef.current);
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (queryString === initialQueryRef.current) return;
    initialQueryRef.current = queryString;
    const parsed = parseCenterCoords(new URLSearchParams(queryString));
    setIsRecentering(true);
    setCamera(cameraForTile(parsed.x, parsed.y, DEFAULT_ZOOM));
    if (recenterTimerRef.current !== null) window.clearTimeout(recenterTimerRef.current);
    recenterTimerRef.current = window.setTimeout(() => setIsRecentering(false), 360);
  }, [queryString]);

  const normalizeRemoteAvatar = useCallback((rawAv: AvatarState): AvatarState => {
    const serverNow = typeof rawAv.ts === "number" && Number.isFinite(rawAv.ts) ? rawAv.ts : Date.now();
    const localNow = Date.now();
    const chatAge =
      rawAv.chat && typeof rawAv.chatAt === "number"
        ? Math.max(0, serverNow - rawAv.chatAt)
        : null;
    if (chatAge !== null && chatAge <= CHAT_TTL_MS) {
      return { ...rawAv, ts: localNow, chatAt: localNow - chatAge };
    }
    return { ...rawAv, ts: localNow, chat: undefined, chatAt: undefined };
  }, []);

  const applyRealtimeEvent = useCallback(
    (ev: WallRealtimeEvent) => {
      if (ev.type === "connected") {
        if (typeof ev.clients === "number" && Number.isFinite(ev.clients)) {
          setOnlineCount(Math.max(1, Math.round(ev.clients)));
        }
        if (Array.isArray(ev.avatars)) {
          const myId = identityRef.current?.id ?? guestAvatarIdRef.current;
          const nextMap: Record<string, AvatarState> = {};
          for (const av of ev.avatars) {
            if (av.id && av.id !== myId) nextMap[av.id] = normalizeRemoteAvatar(av);
          }
          setRemoteAvatars(nextMap);
        }
      } else if (ev.type === "presence_count") {
        if (typeof ev.clients === "number" && Number.isFinite(ev.clients)) {
          setOnlineCount(Math.max(1, Math.round(ev.clients)));
        }
      } else if (ev.type === "avatar_state") {
        const myId = identityRef.current?.id ?? guestAvatarIdRef.current;
        if (ev.avatar.id && ev.avatar.id !== myId) {
          if (ev.avatar.chat && typeof ev.avatar.chatAt === "number") {
            if (seenChatAtRef.current.get(ev.avatar.id) !== ev.avatar.chatAt) {
              seenChatAtRef.current.set(ev.avatar.id, ev.avatar.chatAt);
              if (soundEnabledRef.current && Date.now() - ev.avatar.ts < 8000) {
                playWallAudioTone("chat");
              }
            }
          } else if (ev.avatar.wave) {
            if (seenWaveRef.current.get(ev.avatar.id) !== ev.avatar.wave) {
              seenWaveRef.current.set(ev.avatar.id, ev.avatar.wave);
              if (soundEnabledRef.current) playWallAudioTone("wave");
            }
          } else {
            seenWaveRef.current.delete(ev.avatar.id);
          }
          setRemoteAvatars((prev) => ({
            ...prev,
            [ev.avatar.id]: normalizeRemoteAvatar(ev.avatar),
          }));
        }
      } else if (ev.type === "avatar_leave") {
        setRemoteAvatars((prev) => {
          if (!prev[ev.id]) return prev;
          const copy = { ...prev };
          delete copy[ev.id];
          return copy;
        });
      } else if (ev.type === "prompt_changed") {
        setStats((prev) => (prev ? { ...prev, dailyPrompt: ev.prompt } : prev));
        showToast(ev.prompt ? `নতুন চ্যালেঞ্জ: ${ev.prompt}` : "আজকের চ্যালেঞ্জ সরানো হয়েছে।");
      } else if (ev.type === "limit_changed") {
        setStats((prev) => (prev ? { ...prev, dailyLimit: ev.dailyLimit } : prev));
        if (identityRef.current) {
          persistIdentity({ ...identityRef.current, dailyLimit: ev.dailyLimit });
        }
        showToast(`দৈনিক আঁকার লিমিট এখন ${toBanglaDigits(ev.dailyLimit)}টি করা হয়েছে!`);
      } else if (ev.type === "tile_locked") {
        tileCacheRef.current.upsertTile({
          id: `${ev.x},${ev.y}`,
          x: ev.x,
          y: ev.y,
          status: "locked",
          lockedBy: ev.lockedBy,
          lockExpiresAt: ev.lockExpiresAt,
        });
        setStats((prev) => {
          if (!prev) return prev;
          const prevCoords = prev.activeCoords ?? [];
          if (prevCoords.some((c) => c.x === ev.x && c.y === ev.y)) return prev;
          return {
            ...prev,
            totalLockedTiles: (prev.totalLockedTiles ?? 0) + 1,
            activeCoords: [...prevCoords, { x: ev.x, y: ev.y }].slice(-10),
          };
        });
        setCacheRevision((r) => r + 1);
      } else if (ev.type === "tile_preview") {
        tileCacheRef.current.updateLockedPreview(ev.x, ev.y, ev.image);
        setCacheRevision((r) => r + 1);
      } else if (ev.type === "tile_unlocked") {
        tileCacheRef.current.removeTile(ev.x, ev.y);
        setStats((prev) => {
          if (ev.stats) return ev.stats;
          if (!prev) return prev;
          const nextCoords = (prev.activeCoords ?? []).filter((c) => !(c.x === ev.x && c.y === ev.y));
          return {
            ...prev,
            totalLockedTiles: Math.max(0, (prev.totalLockedTiles ?? 1) - 1),
            activeCoords: nextCoords,
          };
        });
        setSelectedTile((curr) => {
          if (curr && curr.x === ev.x && curr.y === ev.y) {
            showToast("এই ছবিটি দেয়াল থেকে সরানো হয়েছে।");
            return null;
          }
          return curr;
        });
        setCacheRevision((r) => r + 1);
      } else if (ev.type === "tile_filled") {
        tileCacheRef.current.upsertTile({ ...ev.tile, isNew: true });
        setStats((prev) => {
          if (ev.stats) return ev.stats;
          if (!prev) return prev;
          const nextCoords = (prev.activeCoords ?? []).filter(
            (c) => !(c.x === ev.tile.x && c.y === ev.tile.y),
          );
          return { ...prev, activeCoords: nextCoords };
        });
        setSelectedTile((curr) =>
          curr && curr.drawingId === ev.tile.drawingId ? { ...ev.tile } : curr,
        );
        setEditingTile((curr) => {
          if (curr && curr.drawingId === ev.tile.drawingId && ev.tile.imageUrl !== curr.imageUrl) {
            showToast("⚠️ অন্য ট্যাব থেকে এই ছবিটি আপডেট হয়েছে!");
          }
          return curr;
        });
        if (soundEnabledRef.current && ev.tile.artistId !== identityRef.current?.id) {
          playWallAudioTone("tile");
        }
        setCacheRevision((r) => r + 1);
      } else if (ev.type === "timelapse_toggled") {
        setStats((prev) => (prev ? { ...prev, timelapseEnabled: ev.enabled } : prev));
        showToast(
          ev.enabled ? "🎬 টাইমল্যাপ্স পুনরায় চালু করা হয়েছে!" : "🙈 অ্যাডমিন টাইমল্যাপ্স সাময়িকভাবে লুকিয়েছেন।",
        );
      } else if (ev.type === "tile_hidden") {
        tileCacheRef.current.markTileHidden(ev.x, ev.y);
        setCacheRevision((r) => r + 1);
        setSelectedTile((curr) => (curr && curr.x === ev.x && curr.y === ev.y ? { ...curr, isHidden: true } : curr));
      } else if (ev.type === "tile_reacted") {
        tileCacheRef.current.updateTileReactions(ev.x, ev.y, ev.reactions);
        if (ev.stats) setStats(ev.stats);
        setCacheRevision((r) => r + 1);
        setSelectedTile((curr) =>
          curr && curr.drawingId === ev.drawingId ? { ...curr, reactions: ev.reactions } : curr,
        );
      } else if (ev.type === "tile_commented") {
        tileCacheRef.current.updateTileCommentCount(ev.x, ev.y, ev.commentCount);
        setCacheRevision((r) => r + 1);
        setSelectedTile((curr) =>
          curr && curr.drawingId === ev.drawingId ? { ...curr, commentCount: ev.commentCount } : curr,
        );
        commentSeqRef.current += 1;
        setLiveCommentPatch({
          seq: commentSeqRef.current,
          type: "tile_commented",
          drawingId: ev.drawingId,
          comment: ev.comment,
        });
        if (soundEnabledRef.current && ev.comment.artistId !== identityRef.current?.id) {
          playWallAudioTone("chat");
        }
      } else if (ev.type === "comment_updated") {
        commentSeqRef.current += 1;
        setLiveCommentPatch({
          seq: commentSeqRef.current,
          type: "comment_updated",
          drawingId: ev.drawingId,
          comment: ev.comment,
        });
      } else if (ev.type === "comment_deleted") {
        if (ev.x !== undefined && ev.y !== undefined) {
          tileCacheRef.current.updateTileCommentCount(ev.x, ev.y, ev.commentCount);
        }
        setCacheRevision((r) => r + 1);
        setSelectedTile((curr) =>
          curr && curr.drawingId === ev.drawingId ? { ...curr, commentCount: ev.commentCount } : curr,
        );
        commentSeqRef.current += 1;
        setLiveCommentPatch({
          seq: commentSeqRef.current,
          type: "comment_deleted",
          drawingId: ev.drawingId,
          commentId: ev.commentId,
        });
      } else if (ev.type === "daily_reset") {
        if (identityRef.current) {
          persistIdentity({ ...identityRef.current, lastDrewDate: null, dailyDrawCount: 0 });
        }
        showToast("অ্যাডমিন সবার আঁকার সময় রিসেট করেছেন — এখনই আঁকতে পারো!");
      } else if (ev.type === "wall_cleared") {
        tileCacheRef.current.clear();
        setSelectedTile(null);
        setStudioCoord(null);
        setPostSubmitCard(null);
        if (identityRef.current) {
          persistIdentity({ ...identityRef.current, lastDrewDate: null, dailyDrawCount: 0 });
        }
        setStats((prev) => ({
          totalFilledTiles: 0,
          totalFrontierTiles: 1,
          totalLockedTiles: 0,
          totalArtists: 0,
          theme: prev?.theme ?? DEFAULT_WALL_THEME,
          dailyPrompt: prev?.dailyPrompt ?? null,
          activeCoords: [],
          recommendedFreeSpot: { x: 0, y: 0 },
          topTile: null,
          hallOfFame: [],
        }));
        hasAutoCenteredFreeSpotRef.current = true;
        setCamera(cameraForTile(0, 0, DEFAULT_ZOOM));
        setCacheRevision((r) => r + 1);
        setPollRevision((r) => r + 1);
        showToast("অ্যাডমিন পুরো দেয়াল নতুন করে রিসেট করেছেন — এখনই আঁকতে পারো!");
      } else if (ev.type === "theme_changed") {
        setStats((prev) => (prev ? { ...prev, theme: ev.theme } : prev));
        showToast("দেয়ালের থিম আপডেট করা হয়েছে!");
      } else if (ev.type === "batch") {
        for (const sub of ev.events) applyRealtimeEvent(sub);
      }
    },
    [normalizeRemoteAvatar, persistIdentity, showToast],
  );

  // Realtime transport: WebSocket (/api/ws) on Cloudflare DO, or instant SSE (/api/events) on local Next.js dev server
  useEffect(() => {
    if (wsAvailable === null || typeof window === "undefined") return;

    if (wsAvailable === false) {
      let closed = false;
      let es: EventSource | null = null;
      let reconnectTimer: number | null = null;

      const connectSse = () => {
        if (closed) return;
        try {
          es = new EventSource("/api/events");
        } catch {
          setWsConnected(false);
          return;
        }
        es.onopen = () => {
          if (closed) return;
          setWsConnected(true);
          if (showPencilRef.current && myAvatarRef.current) {
            sendAvatarNetworkRef.current({ ...myAvatarRef.current, ts: Date.now() }, true);
          }
        };
        es.onmessage = (event) => {
          if (typeof event.data !== "string" || !event.data.trim()) return;
          try {
            applyRealtimeEvent(JSON.parse(event.data) as WallRealtimeEvent);
          } catch {}
        };
        es.onerror = () => {
          setWsConnected(false);
          es?.close();
          es = null;
          if (!closed) {
            reconnectTimer = window.setTimeout(connectSse, 3000);
          }
        };
      };

      connectSse();
      return () => {
        closed = true;
        if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
        es?.close();
      };
    }

    let closed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let backoffMs = 1500;
    let needsResyncOnOpen = false;

    const connect = () => {
      if (closed) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      try {
        socket = new WebSocket(`${proto}//${window.location.host}/api/ws`);
        wsRef.current = socket;
      } catch {
        setWsConnected(false);
        return;
      }

      socket.addEventListener("open", () => {
        if (closed) return;
        setWsConnected(true);
        backoffMs = 1500;
        if (needsResyncOnOpen) {
          needsResyncOnOpen = false;
          setPollRevision((r) => r + 1);
        }
        if (showPencilRef.current && myAvatarRef.current) {
          sendAvatarNetworkRef.current({ ...myAvatarRef.current, ts: Date.now() }, true);
        }
        pingTimer = window.setInterval(() => {
          if (!document.hidden && socket?.readyState === WebSocket.OPEN) socket.send("ping");
        }, 25_000);
      });

      socket.addEventListener("message", (event) => {
        if (event.data === "pong" || typeof event.data !== "string") return;
        try {
          applyRealtimeEvent(JSON.parse(event.data) as WallRealtimeEvent);
        } catch {}
      });

      const handleDrop = () => {
        needsResyncOnOpen = true;
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (wsRef.current === socket) wsRef.current = null;
        setWsConnected(false);
        if (!closed) {
          const delay = backoffMs;
          backoffMs = Math.min(30_000, Math.round(backoffMs * 1.6));
          reconnectTimer = window.setTimeout(connect, delay);
        }
      };

      socket.addEventListener("close", handleDrop);
      socket.addEventListener("error", handleDrop);
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (pingTimer !== null) window.clearInterval(pingTimer);
      if (wsRef.current === socket) wsRef.current = null;
      try {
        socket?.close();
      } catch {}
    };
  }, [wsAvailable, applyRealtimeEvent]);

  // Adaptive polling fallback + pruning expired locks + tab-return resync so tabs never show stale empty spots
  useEffect(() => {
    if (wsConnected) {
      const onVisible = () => {
        if (!document.hidden) setPollRevision((r) => r + 1);
      };
      document.addEventListener("visibilitychange", onVisible);
      const id = hasVisibleLocked
        ? window.setInterval(() => {
            if (!document.hidden && tileCacheRef.current.pruneExpiredLocks()) {
              setCacheRevision((r) => r + 1);
            }
          }, 5000)
        : null;
      return () => {
        if (id !== null) window.clearInterval(id);
        document.removeEventListener("visibilitychange", onVisible);
      };
    }
    const delay = hasVisibleLocked ? POLL_ACTIVE_LOCK_MS : POLL_IDLE_MS;
    const pollNow = () => {
      if (document.hidden) return;
      setPollRevision((r) => r + 1);
      if (identityRef.current && identityRef.current.lastDrewDate === todayDhaka) {
        fetch("/api/artists/me", { headers: { "X-Artist-Token": identityRef.current.token } })
          .then(async (res) => {
            if (!res.ok) return;
            const me = (await res.json()) as ArtistIdentity & { todayDhaka?: string };
            if (me.todayDhaka) setTodayDhaka(me.todayDhaka);
            if (identityRef.current && (me.lastDrewDate !== identityRef.current.lastDrewDate || me.dailyDrawCount !== identityRef.current.dailyDrawCount)) {
              persistIdentity({ ...identityRef.current, ...me, recoveryCode: identityRef.current.recoveryCode });
            }
          })
          .catch(() => undefined);
      }
    };
    const id = window.setInterval(pollNow, delay);
    const onVisible = () => {
      if (!document.hidden) pollNow();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [wsConnected, hasVisibleLocked, todayDhaka, persistIdentity]);

  // Automatic 00:00 (Asia/Dhaka) daily reset
  useEffect(() => {
    const syncMidnightReset = () => {
      const currentDhaka = getDhakaDateString();
      setTodayDhaka((prev) => (prev === currentDhaka ? prev : currentDhaka));
    };

    const id = window.setInterval(syncMidnightReset, 15_000);
    const handleVisible = () => {
      if (document.visibilityState === "visible") syncMidnightReset();
    };
    document.addEventListener("visibilitychange", handleVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", handleVisible);
    };
  }, []);

  useEffect(() => {
    if (!showRecoveryModal && !postSubmitCard && !showRulesModal && !showHallOfFame) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setShowRecoveryModal(false);
        setShowRulesModal(false);
        setPostSubmitCard(null);
        setShowHallOfFame(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [showRecoveryModal, postSubmitCard, showRulesModal, showHallOfFame]);

  const sendAvatarNetwork = useCallback((avatar: AvatarState, force = false) => {
    const now = Date.now();
    if (!force && now - lastAvatarNetSentRef.current < AVATAR_MOVE_THROTTLE_MS) return;
    lastAvatarNetSentRef.current = now;
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      try {
        wsRef.current.send(JSON.stringify({ type: "avatar_state", avatar }));
        return;
      } catch {}
    }
    void fetch("/api/avatars/move", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(avatar),
      keepalive: true,
    }).catch(() => undefined);
  }, []);
  sendAvatarNetworkRef.current = sendAvatarNetwork;

  const sendAvatarLeave = useCallback((id: string) => {
    if (!id) return;
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      try {
        wsRef.current.send(JSON.stringify({ type: "avatar_leave", id }));
        return;
      } catch {}
    }
    void fetch("/api/avatars/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, ts: Date.now() }),
      keepalive: true,
    }).catch(() => undefined);
  }, []);

  const handleAvatarsSnapshot = useCallback(
    (list: AvatarState[]) => {
      const myId = identityRef.current?.id ?? guestAvatarIdRef.current;
      const now = Date.now();
      setRemoteAvatars((prev) => {
        const next: Record<string, AvatarState> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (k !== myId && now - v.ts < 26_000) {
            next[k] = v;
          }
        }
        for (const av of list) {
          if (av.id && av.id !== myId) {
            next[av.id] = normalizeRemoteAvatar(av);
          }
        }
        return next;
      });
    },
    [normalizeRemoteAvatar],
  );

  // Presence heartbeat (skipped while tab hidden) & instant re-announce when tab regains focus/visibility
  useEffect(() => {
    if (!showPencil) return;
    const announceNow = () => {
      if (document.hidden) return;
      if (myAvatarRef.current) {
        sendAvatarNetwork({ ...myAvatarRef.current, ts: Date.now() }, true);
      }
    };
    const announceTimer = window.setTimeout(announceNow, 80);
    const keepAlive = window.setInterval(announceNow, AVATAR_HEARTBEAT_MS);
    const onVisChange = () => {
      if (!document.hidden) announceNow();
    };
    window.addEventListener("focus", announceNow);
    document.addEventListener("visibilitychange", onVisChange);
    return () => {
      window.clearTimeout(announceTimer);
      window.clearInterval(keepAlive);
      window.removeEventListener("focus", announceNow);
      document.removeEventListener("visibilitychange", onVisChange);
    };
  }, [showPencil, sendAvatarNetwork]);

  // Initialize local walking pencil identity & sync name/id changes
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (!guestAvatarIdRef.current) {
        try {
          const saved = window.sessionStorage.getItem("ekta_deyal_guest_av");
          guestAvatarIdRef.current = saved || `guest-${Math.random().toString(36).slice(2, 10)}`;
          window.sessionStorage.setItem("ekta_deyal_guest_av", guestAvatarIdRef.current);
        } catch {
          guestAvatarIdRef.current = `guest-${Math.random().toString(36).slice(2, 10)}`;
        }
      }
      const nextId = identity?.id ?? guestAvatarIdRef.current;
      let savedGuestName = "";
      try {
        savedGuestName = window.localStorage.getItem("ekta_deyal_avatar_name") ?? "";
      } catch {}
      const nextName = savedGuestName || identity?.displayName || "অতিথি শিল্পী";
      const nextColor = getPencilColorForId(nextId);
      const oldAvatar = myAvatarRef.current;
      if (!oldAvatar) {
        const initialPos = parseCenterCoords(new URLSearchParams(window.location.search));
        const stagger = getAvatarSpawnOffset(nextId);
        const created: AvatarState = {
          id: nextId,
          name: nextName,
          color: nextColor,
          x: initialPos.x * TILE_PITCH + stagger.dx,
          y: initialPos.y * TILE_PITCH + stagger.dy,
          vx: 0,
          vy: 0,
          sprinting: false,
          ts: Date.now(),
        };
        myAvatarRef.current = created;
        setMyAvatar(created);
        if (showPencilRef.current) sendAvatarNetwork(created, true);
        return;
      }
      if (oldAvatar.id === nextId && oldAvatar.name === nextName && oldAvatar.color === nextColor) return;
      const promoted: AvatarState = { ...oldAvatar, id: nextId, name: nextName, color: nextColor, ts: Date.now() };
      myAvatarRef.current = promoted;
      setMyAvatar(promoted);
      if (showPencilRef.current) {
        if (oldAvatar.id && oldAvatar.id !== nextId) sendAvatarLeave(oldAvatar.id);
        sendAvatarNetwork(promoted, true);
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [identity?.id, identity?.displayName, sendAvatarLeave, sendAvatarNetwork]);

  // Prune stale remote avatars periodically
  useEffect(() => {
    const interval = window.setInterval(() => {
      const cutoff = Date.now() - 26_000;
      setRemoteAvatars((prev) => {
        const keys = Object.keys(prev);
        if (keys.length === 0) return prev;
        let changed = false;
        const next: Record<string, AvatarState> = {};
        for (const k of keys) {
          if (prev[k].ts >= cutoff) {
            next[k] = prev[k];
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 4000);
    return () => window.clearInterval(interval);
  }, []);

  // Broadcast avatar_leave when leaving tab (only needed in HTTP fallback; WS close handles cleanup in WallRoom)
  useEffect(() => {
    const onPageHide = () => {
      if (!showPencilRef.current) return;
      if (wsRef.current?.readyState === WebSocket.OPEN) return;
      const id = myAvatarRef.current?.id;
      if (!id) return;
      try {
        navigator.sendBeacon?.("/api/avatars/leave", JSON.stringify({ id }));
      } catch {}
    };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, []);

  const ensureMoveLoop = useCallback(() => {
    if (rafMoveRef.current !== null) return;
    let lastTs = performance.now();

    const step = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.004, (now - lastTs) / 1000));
      lastTs = now;

      const keys = keysPressedRef.current;
      let dx = dpadDirRef.current.dx;
      let dy = dpadDirRef.current.dy;
      if (keys.has("KeyA") || keys.has("ArrowLeft")) dx -= 1;
      if (keys.has("KeyD") || keys.has("ArrowRight")) dx += 1;
      if (keys.has("KeyW") || keys.has("ArrowUp")) dy -= 1;
      if (keys.has("KeyS") || keys.has("ArrowDown")) dy += 1;

      const sprinting = keys.has("ShiftLeft") || keys.has("ShiftRight") || mobileSprintRef.current;
      const cur = myAvatarRef.current;

      if (!cur || (dx === 0 && dy === 0)) {
        rafMoveRef.current = null;
        if (cur && (cur.vx !== 0 || cur.vy !== 0)) {
          const stopped: AvatarState = { ...cur, vx: 0, vy: 0, sprinting: false, ts: Date.now() };
          myAvatarRef.current = stopped;
          setMyAvatar(stopped);
          sendAvatarNetwork(stopped, true);
        }
        return;
      }

      const len = Math.hypot(dx, dy) || 1;
      const speed = sprinting ? 520 : 230;
      const vx = (dx / len) * speed;
      const vy = (dy / len) * speed;
      const nx = Math.round((cur.x + vx * dt) * 10) / 10;
      const ny = Math.round((cur.y + vy * dt) * 10) / 10;

      const updated: AvatarState = {
        ...cur,
        x: nx,
        y: ny,
        vx: Math.round(vx),
        vy: Math.round(vy),
        sprinting,
        ts: Date.now(),
      };
      myAvatarRef.current = updated;
      setMyAvatar(updated);
      sendAvatarNetwork(updated, false);

      // Keep camera following gently if pencil nears viewport edges
      const vp = viewportSizeRef.current;
      if (vp.width > 0 && vp.height > 0) {
        setCamera((cam) => {
          const sx = nx * cam.zoom + cam.panX;
          const sy = ny * cam.zoom + cam.panY;
          const boundX = vp.width * 0.34;
          const boundY = vp.height * 0.32;
          let nextPanX = cam.panX;
          let nextPanY = cam.panY;
          if (sx > boundX) nextPanX -= sx - boundX;
          else if (sx < -boundX) nextPanX -= sx + boundX;
          if (sy > boundY) nextPanY -= sy - boundY;
          else if (sy < -boundY) nextPanY -= sy + boundY;
          if (nextPanX === cam.panX && nextPanY === cam.panY) return cam;
          return { ...cam, panX: nextPanX, panY: nextPanY };
        });
      }

      rafMoveRef.current = window.requestAnimationFrame(step);
    };

    rafMoveRef.current = window.requestAnimationFrame(step);
  }, [sendAvatarNetwork]);

  // Keyboard WASD / Arrow keys + Shift sprint listener
  useEffect(() => {
    const moveCodes = new Set(["KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
    const onKeyDown = (e: KeyboardEvent) => {
      if (studioCoord || selectedTile || showRecoveryModal || showRulesModal || showHallOfFame) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || (e.target as HTMLElement | null)?.isContentEditable) return;

      if (moveCodes.has(e.code)) {
        e.preventDefault();
        if (!showPencilRef.current) setShowPencil(true);
        keysPressedRef.current.add(e.code);
        ensureMoveLoop();
      } else if (e.code === "ShiftLeft" || e.code === "ShiftRight") {
        keysPressedRef.current.add(e.code);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      keysPressedRef.current.delete(e.code);
    };
    const onBlur = () => {
      keysPressedRef.current.clear();
      dpadDirRef.current = { dx: 0, dy: 0 };
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      if (rafMoveRef.current !== null) window.cancelAnimationFrame(rafMoveRef.current);
      if (avatarWaveTimerRef.current !== null) window.clearTimeout(avatarWaveTimerRef.current);
      if (avatarChatTimerRef.current !== null) window.clearTimeout(avatarChatTimerRef.current);
      if (keyboardPanTimerRef.current !== null) window.clearTimeout(keyboardPanTimerRef.current);
    };
  }, [studioCoord, selectedTile, showRecoveryModal, showRulesModal, showHallOfFame, ensureMoveLoop]);

  // Pin root shell cleanly to window.visualViewport on mobile so iOS Safari never scrolls <header> off-screen or leaves a body gap above the keyboard
  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncViewportMetrics = () => {
      const compact = window.innerWidth < 640;
      setIsCompactViewport(compact);
      const vv = window.visualViewport;
      if (compact && vv) {
        if (window.scrollY !== 0 || window.scrollX !== 0) {
          window.scrollTo(0, 0);
        }
        const keyboardOrScrollActive = window.innerHeight - vv.height > 80 || vv.offsetTop > 0 || chatInputFocusedRef.current;
        if (keyboardOrScrollActive) {
          setVvBox({
            top: Math.max(0, Math.round(vv.offsetTop)),
            height: Math.max(220, Math.round(vv.height)),
          });
          return;
        }
      }
      setVvBox(null);
    };
    syncViewportMetrics();
    window.addEventListener("resize", syncViewportMetrics);
    window.addEventListener("scroll", syncViewportMetrics, { passive: true });
    window.visualViewport?.addEventListener("resize", syncViewportMetrics);
    window.visualViewport?.addEventListener("scroll", syncViewportMetrics);
    return () => {
      window.removeEventListener("resize", syncViewportMetrics);
      window.removeEventListener("scroll", syncViewportMetrics);
      window.visualViewport?.removeEventListener("resize", syncViewportMetrics);
      window.visualViewport?.removeEventListener("scroll", syncViewportMetrics);
    };
  }, []);

  const focusAvatarForMobileKeyboard = useCallback(() => {
    const cur = myAvatarRef.current;
    if (!cur || typeof window === "undefined" || window.innerWidth >= 640) return;
    if (window.scrollY !== 0 || window.scrollX !== 0) {
      window.scrollTo(0, 0);
    }
    const centerOnClearStrip = () => {
      if (window.scrollY !== 0 || window.scrollX !== 0) {
        window.scrollTo(0, 0);
      }
      const vv = window.visualViewport;
      if (vv) {
        setVvBox({
          top: Math.max(0, Math.round(vv.offsetTop)),
          height: Math.max(220, Math.round(vv.height)),
        });
      }
      const latest = myAvatarRef.current;
      if (!latest) return;
      const vvHeight = vv?.height ?? window.innerHeight;
      const clearTop = 54;
      const clearBottom = Math.max(clearTop + 90, vvHeight - 92);
      // Place avatar at ~62% of the clear strip so both avatar and its top speech bubble sit cleanly in view
      const targetScreenY = clearTop + (clearBottom - clearTop) * 0.62;
      const offsetYFromCenter = targetScreenY - vvHeight / 2;
      setCamera((prev) => ({
        ...prev,
        panX: -latest.x * prev.zoom,
        panY: -latest.y * prev.zoom + offsetYFromCenter,
      }));
    };
    if (keyboardPanTimerRef.current !== null) window.clearTimeout(keyboardPanTimerRef.current);
    keyboardPanTimerRef.current = window.setTimeout(() => {
      centerOnClearStrip();
      keyboardPanTimerRef.current = window.setTimeout(() => {
        keyboardPanTimerRef.current = null;
        centerOnClearStrip();
      }, 180);
    }, 80);
  }, []);

  const hasActiveAvatarsOrChat = useMemo(() => {
    if (showPencil) return true;
    if (lastChatSentAt > 0 && chatClock - lastChatSentAt <= CHAT_COOLDOWN_MS) return true;
    if (myAvatar?.chat) return true;
    return Object.keys(remoteAvatars).length > 0;
  }, [showPencil, lastChatSentAt, chatClock, myAvatar?.chat, remoteAvatars]);

  useEffect(() => {
    if (!hasActiveAvatarsOrChat) return;
    setChatClock(Date.now());
    const id = window.setInterval(() => {
      const now = Date.now();
      setChatClock(now);
      setRemoteAvatars((prev) => {
        let changed = false;
        const next: Record<string, AvatarState> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (v.chat && v.chatAt && now - v.chatAt > CHAT_TTL_MS) {
            next[k] = { ...v, chat: undefined, chatAt: undefined };
            changed = true;
          } else {
            next[k] = v;
          }
        }
        return changed ? next : prev;
      });
    }, 500);
    return () => window.clearInterval(id);
  }, [hasActiveAvatarsOrChat]);

  const sendAvatarChat = useCallback(
    (rawText: string) => {
      const clean = rawText.replace(/\s+/g, " ").trim().slice(0, MAX_CHAT_LENGTH);
      if (!clean) return;
      const now = Date.now();
      if (now - lastChatSentAtRef.current < CHAT_COOLDOWN_MS) {
        const waitSec = Math.ceil((CHAT_COOLDOWN_MS - (now - lastChatSentAtRef.current)) / 1000);
        showToast(`হিজিবিজি এড়াতে ${toBanglaDigits(waitSec)} সেকেন্ড পরে মেসেজ পাঠাও!`);
        return;
      }
      if (!showPencilRef.current) setShowPencil(true);
      const cur = myAvatarRef.current;
      if (!cur) return;
      lastChatSentAtRef.current = now;
      setLastChatSentAt(now);
      setChatClock(now);
      setChatDraft("");
      const chatting: AvatarState = { ...cur, chat: clean, chatAt: now, ts: now };
      myAvatarRef.current = chatting;
      setMyAvatar(chatting);
      if (soundEnabledRef.current) playWallAudioTone("chat");
      sendAvatarNetwork(chatting, true);

      if (avatarChatTimerRef.current !== null) window.clearTimeout(avatarChatTimerRef.current);
      avatarChatTimerRef.current = window.setTimeout(() => {
        const latest = myAvatarRef.current;
        if (!latest || latest.chatAt !== now) return;
        const cleared: AvatarState = { ...latest, chat: undefined, chatAt: undefined, ts: Date.now() };
        myAvatarRef.current = cleared;
        setMyAvatar(cleared);
        sendAvatarNetwork(cleared, true);
      }, CHAT_TTL_MS);
    },
    [sendAvatarNetwork, showToast],
  );

  const handleSaveCharacterName = useCallback(
    async (rawName: string) => {
      const clean = rawName.replace(/\s+/g, " ").trim().slice(0, 24);
      if (clean.length < 2) {
        showToast("নাম কমপক্ষে ২ অক্ষরের হতে হবে!");
        return;
      }
      try {
        window.localStorage.setItem("ekta_deyal_avatar_name", clean);
      } catch {}
      setAvatarNameDraft("");
      const cur = myAvatarRef.current;
      if (cur) {
        const renamed: AvatarState = { ...cur, name: clean, ts: Date.now() };
        myAvatarRef.current = renamed;
        setMyAvatar(renamed);
        sendAvatarNetwork(renamed, true);
      }
      if (identityRef.current) {
        persistIdentity({ ...identityRef.current, displayName: clean });
        if (tileCacheRef.current.updateArtistName(identityRef.current.id, clean) > 0) {
          setCacheRevision((r) => r + 1);
        }
        fetch("/api/artists/name", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Artist-Token": identityRef.current.token },
          body: JSON.stringify({ displayName: clean }),
        }).catch(() => undefined);
      }
      showToast(`তোমার ক্যারেক্টারের নাম এখন: ${clean}`);
    },
    [persistIdentity, sendAvatarNetwork, showToast],
  );

  const sendAvatarWave = useCallback(
    (emoji: string) => {
      if (!showPencilRef.current) setShowPencil(true);
      const cur = myAvatarRef.current;
      if (!cur) return;
      const waved: AvatarState = { ...cur, wave: emoji, ts: Date.now() };
      myAvatarRef.current = waved;
      setMyAvatar(waved);
      if (soundEnabledRef.current) playWallAudioTone("wave");
      sendAvatarNetwork(waved, true);
      if (avatarWaveTimerRef.current !== null) window.clearTimeout(avatarWaveTimerRef.current);
      avatarWaveTimerRef.current = window.setTimeout(() => {
        const latest = myAvatarRef.current;
        if (!latest) return;
        const cleared: AvatarState = { ...latest, wave: undefined, ts: Date.now() };
        myAvatarRef.current = cleared;
        setMyAvatar(cleared);
        sendAvatarNetwork(cleared, true);
      }, 2600);
    },
    [sendAvatarNetwork],
  );

  const handleViewportSizeChange = useCallback((size: { width: number; height: number }) => {
    viewportSizeRef.current = size;
  }, []);

  const handleCancelRecentering = useCallback(() => {
    setIsRecentering(false);
    if (recenterTimerRef.current !== null) {
      window.clearTimeout(recenterTimerRef.current);
      recenterTimerRef.current = null;
    }
  }, []);

  const jumpToCoord = useCallback((tx: number, ty: number) => {
    setIsRecentering(true);
    setCamera((prev) => cameraForTile(tx, ty, prev.zoom));
    if (recenterTimerRef.current !== null) window.clearTimeout(recenterTimerRef.current);
    recenterTimerRef.current = window.setTimeout(() => {
      setIsRecentering(false);
      recenterTimerRef.current = null;
    }, 360);
  }, []);

  const handleRecenter = useCallback(() => {
    jumpToCoord(0, 0);
  }, [jumpToCoord]);

  const handleZoomIn = useCallback(() => {
    handleCancelRecentering();
    const { width, height } = viewportSizeRef.current;
    setCamera((prev) => zoomAtScreenPoint(prev, prev.zoom * 1.25, width / 2, height / 2, width, height));
  }, [handleCancelRecentering]);

  const handleZoomOut = useCallback(() => {
    handleCancelRecentering();
    const { width, height } = viewportSizeRef.current;
    setCamera((prev) => zoomAtScreenPoint(prev, prev.zoom / 1.25, width / 2, height / 2, width, height));
  }, [handleCancelRecentering]);

  const claimCoord = useCallback(
    async (x: number, y: number): Promise<{ ok: boolean; error?: string }> => {
      try {
        const artist = await ensureIdentity();
        const res = await fetch("/api/tiles/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Artist-Token": artist.token },
          body: JSON.stringify({ x, y }),
        });
        const data = (await res.json()) as { error?: string; code?: string; lockExpiresAt?: string };
        if (!res.ok) {
          if (res.status === 409) {
            if (data.code === "TILE_LOCKED") {
              tileCacheRef.current.upsertTile({
                id: `${x},${y}`,
                x,
                y,
                status: "locked",
                lockExpiresAt: new Date(Date.now() + 60_000).toISOString(),
              });
              setCacheRevision((r) => r + 1);
            }
            setPollRevision((r) => r + 1);
          }
          return { ok: false, error: data.error ?? "টাইল লক করা যায়নি।" };
        }

        tileCacheRef.current.upsertTile({
          id: `${x},${y}`,
          x,
          y,
          status: "locked",
          lockedBy: artist.id,
          lockExpiresAt: data.lockExpiresAt,
        });
        setCacheRevision((r) => r + 1);
        return { ok: true };
      } catch {
        return { ok: false, error: "নেটওয়ার্ক সমস্যা, আবার চেষ্টা করো।" };
      }
    },
    [ensureIdentity],
  );

  const findOpenCoordNear = useCallback((startX: number, startY: number): { x: number; y: number } => {
    const isFree = (cx: number, cy: number) => {
      const existing = tileCacheRef.current.getTile(cx, cy);
      return !existing || existing.status === "frontier";
    };
    if (isFree(startX, startY)) return { x: startX, y: startY };

    for (let r = 1; r <= 24; r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (const dy of [-r, r]) {
          if (isFree(startX + dx, startY + dy)) return { x: startX + dx, y: startY + dy };
        }
      }
      for (let dy = -r + 1; dy <= r - 1; dy++) {
        for (const dx of [-r, r]) {
          if (isFree(startX + dx, startY + dy)) return { x: startX + dx, y: startY + dy };
        }
      }
    }
    return { x: startX + Math.floor(Math.random() * 40) - 20, y: startY + Math.floor(Math.random() * 40) - 20 };
  }, []);

  const handleStartDrawingAt = useCallback(
    async (targetX: number, targetY: number, autoFallback = true) => {
      const idCur = identityRef.current;
      const limitCur = idCur?.dailyLimit ?? stats?.dailyLimit ?? 5;
      const usedCur = idCur?.lastDrewDate === todayDhaka ? (idCur.dailyDrawCount ?? 1) : 0;
      const leftCur = Math.max(0, limitCur - usedCur);
      if (idCur && leftCur === 0) {
        try {
          const meRes = await fetch("/api/artists/me", { headers: { "X-Artist-Token": idCur.token } });
          if (meRes.ok) {
            const me = (await meRes.json()) as ArtistIdentity & { todayDhaka?: string };
            const curDhaka = me.todayDhaka ?? todayDhaka;
            if (me.todayDhaka) setTodayDhaka(me.todayDhaka);
            persistIdentity({ ...idCur, ...me, recoveryCode: idCur.recoveryCode });
            const srvUsed = me.lastDrewDate === curDhaka ? (me.dailyDrawCount ?? 0) : 0;
            if (srvUsed >= (me.dailyLimit ?? limitCur)) {
              showToast(`আজকের ${toBanglaDigits(me.dailyLimit ?? limitCur)}টি আঁকা হয়ে গেছে! রাত ১২:০০টায় (০:০০) রিসেট হবে।`);
              return;
            }
          } else {
            showToast(`আজকের ${toBanglaDigits(limitCur)}টি আঁকা হয়ে গেছে! রাত ১২:০০টায় (০:০০) রিসেট হবে।`);
            return;
          }
        } catch {
          showToast(`আজকের ${toBanglaDigits(limitCur)}টি আঁকা হয়ে গেছে! রাত ১২:০০টায় (০:০০) রিসেট হবে।`);
          return;
        }
      }

      let candidate = { x: targetX, y: targetY };
      for (let attempt = 0; attempt < (autoFallback ? 4 : 1); attempt++) {
        const res = await claimCoord(candidate.x, candidate.y);
        if (res.ok) {
          if (attempt > 0) {
            showToast(`আগের জায়গাটি ব্যস্ত থাকায় (${candidate.x}, ${candidate.y})-এ আঁকার জায়গা খোলা হয়েছে!`);
          }
          setStudioCoord(candidate);
          dismissOnboarding();
          return;
        }
        const latestCur = identityRef.current;
        const latestUsed = latestCur?.lastDrewDate === todayDhaka ? (latestCur.dailyDrawCount ?? 0) : 0;
        if (latestCur && latestUsed >= (latestCur.dailyLimit ?? stats?.dailyLimit ?? 5)) {
          showToast(res.error ?? "আজকের সীমা পূর্ণ হয়েছে, কাল আবার আঁকতে পারবে!");
          return;
        }
        if (!autoFallback) {
          showToast(res.error ?? "জায়গাটি দখল করা যায়নি।");
          return;
        }
        candidate = findOpenCoordNear(candidate.x + 1, candidate.y);
      }
      showToast("ব্যস্ততা বেশি — অন্য একটি খালি জায়গায় ক্লিক করো!");
    },
    [claimCoord, dismissOnboarding, findOpenCoordNear, persistIdentity, showToast, stats?.dailyLimit, todayDhaka],
  );

  const handleEmptyWallClick = useCallback(
    (x: number, y: number) => {
      void handleStartDrawingAt(x, y, false);
    },
    [handleStartDrawingAt],
  );

  const handleQuickDraw = useCallback(() => {
    const centerTileX = Math.round(-camera.panX / (TILE_PITCH * camera.zoom));
    const centerTileY = Math.round(-camera.panY / (TILE_PITCH * camera.zoom));
    const open = findOpenCoordNear(centerTileX, centerTileY);
    void handleStartDrawingAt(open.x, open.y, true);
  }, [camera.panX, camera.panY, camera.zoom, findOpenCoordNear, handleStartDrawingAt]);

  const handleLockedClick = useCallback(
    async (tile: LockedTile) => {
      if (identityRef.current && tile.lockedBy === identityRef.current.id && !studioCoord) {
        const res = await claimCoord(tile.x, tile.y);
        if (res.ok) {
          setStudioCoord({ x: tile.x, y: tile.y });
          return;
        }
      }
      showToast(`(${tile.x}, ${tile.y}) — কেউ এখন লাইভ আঁকছে…`);
    },
    [claimCoord, showToast, studioCoord],
  );

  const handleLivePreview = useCallback(
    (dataUrl: string) => {
      if (!studioCoord || !identityRef.current || !dataUrl) return;
      tileCacheRef.current.updateLockedPreview(studioCoord.x, studioCoord.y, dataUrl);
      setCacheRevision((r) => r + 1);

      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(
            JSON.stringify({
              type: "tile_preview",
              x: studioCoord.x,
              y: studioCoord.y,
              artistId: identityRef.current.id,
              image: dataUrl,
            }),
          );
          return;
        } catch {}
      }

      const now = Date.now();
      if (now - lastHttpPreviewRef.current < HTTP_PREVIEW_THROTTLE_MS) return;
      lastHttpPreviewRef.current = now;
      void fetch("/api/tiles/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Artist-Token": identityRef.current.token },
        body: JSON.stringify({ x: studioCoord.x, y: studioCoord.y, image: dataUrl }),
      }).catch(() => undefined);
    },
    [studioCoord],
  );

  const handleStudioCancel = useCallback(async () => {
    const coord = studioCoord;
    setStudioCoord(null);
    if (!coord || !identityRef.current) return;
    await fetch("/api/tiles/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Artist-Token": identityRef.current.token },
      body: JSON.stringify({ x: coord.x, y: coord.y }),
    }).catch(() => undefined);
    tileCacheRef.current.removeTile(coord.x, coord.y);
    setCacheRevision((r) => r + 1);
  }, [studioCoord]);

  useEffect(() => {
    if (!studioCoord || typeof window === "undefined") return;
    const handlePageHide = () => {
      const token = identityRef.current?.token;
      if (!token) return;
      void fetch("/api/tiles/cancel", {
        method: "POST",
        keepalive: true,
        headers: { "Content-Type": "application/json", "X-Artist-Token": token },
        body: JSON.stringify({ x: studioCoord.x, y: studioCoord.y }),
      }).catch(() => undefined);
    };
    window.addEventListener("pagehide", handlePageHide);
    return () => window.removeEventListener("pagehide", handlePageHide);
  }, [studioCoord]);

  const handleStudioSubmit = useCallback(
    async (pngDataUrl: string, title?: string): Promise<{ ok: boolean; error?: string; code?: string }> => {
      if (!studioCoord) return { ok: false, error: "কোনো টাইল সিলেক্ট করা নেই।" };
      const artist = await ensureIdentity();

      const res = await fetch("/api/tiles/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Artist-Token": artist.token },
        body: JSON.stringify({ x: studioCoord.x, y: studioCoord.y, image: pngDataUrl, title }),
      });

      const body = (await res.json()) as SubmitResponse & { error?: string; code?: string };
      if (!res.ok) return { ok: false, error: body.error ?? "জমা দেওয়া যায়নি।", code: body.code };

      tileCacheRef.current.upsertTile({ ...body.tile, isNew: true });
      setStats((prev) =>
        prev
          ? {
              ...prev,
              totalFilledTiles: prev.totalFilledTiles + 1,
              totalArtists: body.isFirstDrawing ? prev.totalArtists + 1 : prev.totalArtists,
            }
          : prev,
      );
      setCacheRevision((r) => r + 1);

      const nextCount = body.dailyDrawCount ?? ((artist.lastDrewDate === body.lastDrewDate ? (artist.dailyDrawCount ?? 0) : 0) + 1);
      const limit = body.dailyLimit ?? artist.dailyLimit ?? stats?.dailyLimit ?? 5;
      const updated: ArtistIdentity = {
        ...artist,
        lastDrewDate: body.lastDrewDate,
        dailyDrawCount: nextCount,
        dailyLimit: limit,
        hasDrawnBefore: true,
      };
      persistIdentity(updated);
      setStudioCoord(null);

      const inviteSpot = findOpenCoordNear(body.tile.x + 1, body.tile.y);
      setCopiedCode(false);
      setCopiedInvite(false);
      setPostSubmitCard({
        tile: body.tile,
        recoveryCode: body.isFirstDrawing ? updated.recoveryCode : undefined,
        inviteCoord: inviteSpot,
      });
      return { ok: true };
    },
    [ensureIdentity, findOpenCoordNear, persistIdentity, stats?.dailyLimit, studioCoord],
  );

  const handleEditTileSubmit = useCallback(
    async (pngDataUrl: string, title?: string): Promise<{ ok: boolean; error?: string; code?: string }> => {
      if (!editingTile) return { ok: false, error: "কোনো ছবি সিলেক্ট করা নেই।" };
      const artist = await ensureIdentity();

      const res = await fetch("/api/tiles/edit", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Artist-Token": artist.token },
        body: JSON.stringify({
          drawing_id: editingTile.drawingId,
          image: pngDataUrl,
          title,
          expected_image_url: editingTile.imageUrl,
        }),
      });

      const body = (await res.json()) as { ok?: boolean; tile?: FilledTile; error?: string; code?: string };
      if (!res.ok || !body.tile) return { ok: false, error: body.error ?? "আপডেট সেভ করা যায়নি।", code: body.code };

      tileCacheRef.current.upsertTile(body.tile);
      setCacheRevision((r) => r + 1);
      setEditingTile(null);
      showToast("✨ ছবিটি আপডেট হয়ে দেয়ালে সেভ হয়েছে!");
      return { ok: true };
    },
    [editingTile, ensureIdentity, showToast],
  );

  const handleSaveName = async (event: React.FormEvent) => {
    event.preventDefault();
    if (savingName || !nameInput.trim()) return;
    setSavingName(true);
    try {
      const artist = await ensureIdentity();
      const res = await fetch("/api/artists/name", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Artist-Token": artist.token },
        body: JSON.stringify({ displayName: nameInput.trim() }),
      });
      const data = (await res.json()) as { displayName?: string; error?: string };
      if (!res.ok) {
        showToast(data.error ?? "নাম পরিবর্তন করা যায়নি।");
        return;
      }
      if (data.displayName) {
        persistIdentity({ ...artist, displayName: data.displayName });
        if (tileCacheRef.current.updateArtistName(artist.id, data.displayName) > 0) {
          setCacheRevision((r) => r + 1);
        }
        setNameInput("");
        showToast(`দারুণ! তোমার নতুন নাম: ${data.displayName}`);
      }
    } catch {
      showToast("নেটওয়ার্ক সমস্যা।");
    } finally {
      setSavingName(false);
    }
  };

  const handleReact = useCallback(
    async (drawingId: string, emoji: ReactionEmoji): Promise<{ ok: boolean; mine?: ReactionEmoji | null }> => {
      try {
        const artist = await ensureIdentity();
        const res = await fetch("/api/reactions", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Artist-Token": artist.token },
          body: JSON.stringify({ drawing_id: drawingId, emoji }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          x?: number;
          y?: number;
          reactions?: { love: number; fire: number; haha: number };
          mine?: ReactionEmoji | null;
          stats?: WallStats;
        };
        if (!res.ok || !data.reactions) return { ok: false };
        if (data.x !== undefined && data.y !== undefined) {
          tileCacheRef.current.updateTileReactions(data.x, data.y, data.reactions);
        }
        if (data.stats) setStats(data.stats);
        setSelectedTile((curr) =>
          curr && curr.drawingId === drawingId ? { ...curr, reactions: data.reactions } : curr,
        );
        setCacheRevision((r) => r + 1);
        return { ok: true, mine: data.mine ?? null };
      } catch {
        return { ok: false };
      }
    },
    [ensureIdentity],
  );

  const handleRestoreIdentity = async (event: React.FormEvent) => {
    event.preventDefault();
    if (restoring) return;
    setRestoring(true);
    setRestoreFeedback(null);
    try {
      const res = await fetch("/api/artists/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: restoreCodeInput }),
      });
      const data = (await res.json()) as ArtistIdentity & { error?: string; todayDhaka?: string };
      if (!res.ok) {
        setRestoreFeedback({ ok: false, text: data.error ?? "রিকভারি করা যায়নি।" });
        return;
      }
      if (data.todayDhaka) setTodayDhaka(data.todayDhaka);
      persistIdentity(data);
      setRestoreCodeInput("");
      setRestoreFeedback({ ok: true, text: `স্বাগতম ${data.displayName}! তোমার পরিচয় ফিরে এসেছে।` });
    } catch {
      setRestoreFeedback({ ok: false, text: "নেটওয়ার্ক সমস্যা, আবার চেষ্টা করো।" });
    } finally {
      setRestoring(false);
    }
  };

  const handleAddComment = useCallback(
    async (
      drawingId: string,
      bodyText: string,
    ): Promise<{ ok: boolean; comment?: DrawingComment; error?: string }> => {
      try {
        const artist = await ensureIdentity();
        const res = await fetch("/api/comments", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Artist-Token": artist.token },
          body: JSON.stringify({ drawing_id: drawingId, body: bodyText }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          x?: number;
          y?: number;
          comment?: DrawingComment;
          commentCount?: number;
          error?: string;
        };
        if (!res.ok || !data.comment) {
          return { ok: false, error: data.error ?? "মন্তব্য পাঠানো যায়নি।" };
        }
        if (data.x !== undefined && data.y !== undefined && typeof data.commentCount === "number") {
          tileCacheRef.current.updateTileCommentCount(data.x, data.y, data.commentCount);
        }
        setSelectedTile((curr) =>
          curr && curr.drawingId === drawingId && typeof data.commentCount === "number"
            ? { ...curr, commentCount: data.commentCount }
            : curr,
        );
        setCacheRevision((r) => r + 1);
        return { ok: true, comment: data.comment };
      } catch {
        return { ok: false, error: "নেটওয়ার্ক সমস্যা, আবার চেষ্টা করো।" };
      }
    },
    [ensureIdentity],
  );

  const handleEditComment = useCallback(
    async (
      commentId: string,
      bodyText: string,
    ): Promise<{ ok: boolean; comment?: DrawingComment; error?: string }> => {
      try {
        const artist = await ensureIdentity();
        const res = await fetch("/api/comments", {
          method: "PATCH",
          headers: { "Content-Type": "application/json", "X-Artist-Token": artist.token },
          body: JSON.stringify({ comment_id: commentId, body: bodyText }),
        });
        const data = (await res.json()) as { ok?: boolean; comment?: DrawingComment; error?: string };
        if (!res.ok || !data.comment) return { ok: false, error: data.error ?? "মন্তব্য আপডেট করা যায়নি।" };
        return { ok: true, comment: data.comment };
      } catch {
        return { ok: false, error: "নেটওয়ার্ক সমস্যা।" };
      }
    },
    [ensureIdentity],
  );

  const handleDeleteComment = useCallback(
    async (commentId: string): Promise<{ ok: boolean; error?: string }> => {
      try {
        const artist = await ensureIdentity();
        const res = await fetch(`/api/comments?id=${encodeURIComponent(commentId)}`, {
          method: "DELETE",
          headers: { "X-Artist-Token": artist.token },
        });
        const data = (await res.json()) as {
          ok?: boolean;
          x?: number;
          y?: number;
          drawingId?: string;
          commentCount?: number;
          error?: string;
        };
        if (!res.ok) return { ok: false, error: data.error ?? "মন্তব্য মোছা যায়নি।" };
        if (data.x !== undefined && data.y !== undefined && typeof data.commentCount === "number") {
          tileCacheRef.current.updateTileCommentCount(data.x, data.y, data.commentCount);
        }
        setSelectedTile((curr) =>
          curr && curr.drawingId === data.drawingId && typeof data.commentCount === "number"
            ? { ...curr, commentCount: data.commentCount }
            : curr,
        );
        setCacheRevision((r) => r + 1);
        return { ok: true };
      } catch {
        return { ok: false, error: "নেটওয়ার্ক সমস্যা।" };
      }
    },
    [ensureIdentity],
  );

  const handleReportSubmit = useCallback(
    async (drawingId: string, reason: string): Promise<{ ok: boolean; error?: string }> => {
      try {
        const artist = await ensureIdentity();
        const res = await fetch("/api/reports", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Artist-Token": artist.token },
          body: JSON.stringify({ drawing_id: drawingId, reason }),
        });
        const data = (await res.json()) as { ok?: boolean; hidden?: boolean; error?: string };
        if (!res.ok) return { ok: false, error: data.error ?? "রিপোর্ট পাঠানো যায়নি।" };
        if (data.hidden && selectedTile) {
          tileCacheRef.current.markTileHidden(selectedTile.x, selectedTile.y);
          setSelectedTile((curr) => (curr ? { ...curr, isHidden: true } : null));
          setCacheRevision((r) => r + 1);
        }
        return { ok: true };
      } catch {
        return { ok: false, error: "নেটওয়ার্ক সমস্যা।" };
      }
    },
    [ensureIdentity, selectedTile],
  );

  const dailyLimit = identity?.dailyLimit ?? stats?.dailyLimit ?? 5;
  const usedToday = identity?.lastDrewDate === todayDhaka ? (identity.dailyDrawCount ?? 1) : 0;
  const remainingToday = Math.max(0, dailyLimit - usedToday);
  const drewToday = remainingToday <= 0;

  const activeStudioCoord = studioCoord ?? (editingTile ? { x: editingTile.x, y: editingTile.y } : null);
  const studioNeighbors = useMemo(() => {
    if (!activeStudioCoord) return [] as Tile[];
    const list: Tile[] = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const t = tileCacheRef.current.getTile(activeStudioCoord.x + dx, activeStudioCoord.y + dy);
        if (t && (t.status === "filled" || t.status === "locked")) list.push(t);
      }
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeStudioCoord?.x, activeStudioCoord?.y, cacheRevision]);

  const handleStatsUpdate = useCallback(
    (nextStats: WallStats) => {
      setStats(nextStats);
      if (
        identityRef.current &&
        typeof nextStats.dailyLimit === "number" &&
        identityRef.current.dailyLimit !== nextStats.dailyLimit
      ) {
        persistIdentity({ ...identityRef.current, dailyLimit: nextStats.dailyLimit });
      }
      if (
      !initialHasExplicitCenterRef.current &&
      !hasAutoCenteredFreeSpotRef.current &&
      nextStats.recommendedFreeSpot
    ) {
      hasAutoCenteredFreeSpotRef.current = true;
      const spot = nextStats.recommendedFreeSpot;
      if (spot.x !== 0 || spot.y !== 0) {
        setCamera((prev) =>
          Math.abs(prev.panX) < 4 && Math.abs(prev.panY) < 4 && Math.abs(prev.zoom - DEFAULT_ZOOM) < 0.01
            ? cameraForTile(spot.x, spot.y, DEFAULT_ZOOM)
            : prev,
        );
        setMyAvatar((prev) =>
          prev && Math.abs(prev.x) < TILE_PITCH / 2 && Math.abs(prev.y) < TILE_PITCH / 2
            ? { ...prev, x: spot.x * TILE_PITCH, y: spot.y * TILE_PITCH }
            : prev,
        );
      }
    }
  }, [persistIdentity]);

  const wallTheme: WallTheme = stats?.theme ?? DEFAULT_WALL_THEME;
  const timelapseEnabled = stats?.timelapseEnabled ?? true;
  const activeCoords = useMemo(() => {
    const raw = stats?.activeCoords ?? [];
    return raw.filter((c) => {
      const t = tileCacheRef.current.getTile(c.x, c.y);
      return !t || t.status === "locked";
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stats?.activeCoords, cacheRevision]);
  const topTile = stats?.topTile ?? null;
  const hallOfFame = stats?.hallOfFame ?? [];
  const dailyPrompt = stats?.dailyPrompt ?? null;
  const remoteAvatarList = useMemo(() => Object.values(remoteAvatars), [remoteAvatars]);
  const nearbyCount = useMemo(() => {
    const fx = myAvatar ? myAvatar.x : -camera.panX / camera.zoom;
    const fy = myAvatar ? myAvatar.y : -camera.panY / camera.zoom;
    const rSq = PROXIMITY_RANGE_PX * PROXIMITY_RANGE_PX;
    return remoteAvatarList.filter((a) => (a.x - fx) ** 2 + (a.y - fy) ** 2 <= rSq).length;
  }, [remoteAvatarList, myAvatar, camera.panX, camera.panY, camera.zoom]);
  const invitedCoord = useMemo(() => {
    if (searchParams.get("invite") !== "1") return null;
    const parsed = parseCenterCoords(searchParams);
    return parsed.hasExplicitCenter ? { x: parsed.x, y: parsed.y } : null;
  }, [searchParams]);
  const zoomPercent = Math.round(camera.zoom * 100);
  const canZoomOut = camera.zoom > MIN_ZOOM + 0.001;
  const canZoomIn = camera.zoom < MAX_ZOOM - 0.001;
  const mobileKeyboardOpen = Boolean(showAvatarControls && showPencil && isCompactViewport && chatInputFocused);

  return (
    <main
      data-wall-theme={wallTheme}
      style={vvBox ? { top: `${vvBox.top}px`, height: `${vvBox.height}px` } : { top: 0, bottom: 0 }}
      className="fixed inset-x-0 overflow-hidden text-[#1F2430]"
    >
      <header className="pointer-events-none absolute inset-x-0 top-0 z-20 p-2 pt-[max(0.5rem,env(safe-area-inset-top))] sm:p-4">
        <div className="pointer-events-auto mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-1.5 rounded-2xl border-2 border-[#1F2430] bg-[#FFFDF8]/95 px-2.5 py-1.5 shadow-[4px_4px_0_#1F2430] backdrop-blur-xs sm:gap-2 sm:px-4 sm:py-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-3">
            <div className="flex items-center gap-1.5 sm:gap-2">
              <span
                aria-hidden="true"
                className="grid h-7 w-7 shrink-0 grid-cols-2 gap-0.5 rounded-lg border-2 border-[#1F2430] bg-[#FFF7E8] p-1 shadow-[2px_2px_0_#1F2430] sm:h-8 sm:w-8"
              >
                <span className="rounded-[2px] bg-[#FF6B4A]" />
                <span className="rounded-[2px] bg-[#FFC53D]" />
                <span className="rounded-[2px] bg-[#0E9594]" />
                <span className="rounded-[2px] border border-dashed border-[#1F2430]/50 bg-[#FFFDF8]" />
              </span>
              <h1 className="font-heading text-base font-bold tracking-tight text-[#1F2430] sm:text-xl">
                একটা দেয়াল
              </h1>
            </div>

            <span
              data-testid="online-count-badge"
              title={`এখন ${toBanglaDigits(onlineCount)} জন অনলাইনে দেখছে`}
              aria-label={`এখন ${toBanglaDigits(onlineCount)} জন অনলাইনে দেখছে`}
              className="inline-flex items-center gap-1 rounded-full border-[1.5px] border-[#1F2430] bg-[#E6F7F5] px-2 py-0.5 text-[11px] font-bold text-[#0E9594] sm:px-2.5 sm:py-0.5 sm:text-xs"
            >
              <span aria-hidden="true" className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-[#10B981]" />
              <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0">
                <path
                  d="M2 10s3-5 8-5 8 5 8 5-3 5-8 5-8-5-8-5Z"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinejoin="round"
                />
                <circle cx="10" cy="10" r="2.2" fill="currentColor" />
              </svg>
              <span className="tabular-nums">{toBanglaDigits(onlineCount)}</span>
            </span>

            <span
              data-testid="daily-status-pill"
              className={`${mobileKeyboardOpen ? "hidden sm:inline-flex" : "inline-flex"} items-center gap-1 rounded-full border-[1.5px] border-[#1F2430] px-2 py-0.5 text-[11px] font-semibold sm:gap-1.5 sm:px-3 sm:py-1 sm:text-xs ${
                drewToday ? "bg-[#0E9594]/15 text-[#1F2430]" : "bg-[#FFC53D]/45 text-[#1F2430]"
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full border border-[#1F2430] ${
                  drewToday ? "bg-[#0E9594]" : "bg-[#FF6B4A]"
                }`}
              />
              <span>
                {drewToday
                  ? "আজ আঁকা হয়ে গেছে, কাল আবার"
                  : `আজ আঁকা বাকি (${toBanglaDigits(remainingToday)}/${toBanglaDigits(dailyLimit)})`}
              </span>
            </span>
          </div>

          <nav aria-label="দেয়াল মেনু" className={`${mobileKeyboardOpen ? "hidden sm:flex" : "flex"} flex-wrap items-center gap-1.5 sm:gap-2`}>
            <button
              type="button"
              data-testid="toggle-3d-btn"
              aria-pressed={is3dMode}
              onClick={() => {
                setIs3dMode((v) => {
                  const next = !v;
                  showToast(next ? "🪞 3D গ্যালারি দেয়াল চালু হয়েছে — মাউস ঘোরাও!" : "2D ফ্ল্যাট দেয়ালে ফিরে এসেছো।");
                  return next;
                });
              }}
              className={`wall-btn cursor-pointer px-2 py-1 text-[11px] font-semibold sm:px-3 sm:py-1.5 sm:text-sm ${
                is3dMode ? "bg-[#FF6B4A] text-white" : "bg-[#FFF7E8] text-[#1F2430] hover:bg-[#FFC53D]/30"
              }`}
            >
              🪞 3D
            </button>
            <button
              type="button"
              data-testid="toggle-avatar-btn"
              aria-label="হাঁটো ও লাইভ চ্যাট করো"
              title="পেন্সিল ক্যারেক্টার নিয়ে দেয়ালে ঘোরো ও লাইভ চ্যাট করো"
              aria-pressed={showPencil}
              onClick={() => {
                if (showPencil) {
                  setShowPencil(false);
                  setShowAvatarControls(false);
                  if (myAvatarRef.current) sendAvatarLeave(myAvatarRef.current.id);
                } else {
                  setShowPencil(true);
                  setShowAvatarControls(true);
                  const cur = myAvatarRef.current;
                  if (cur) {
                    const camCenterX = Math.round((-camera.panX / camera.zoom) * 10) / 10;
                    const camCenterY = Math.round((-camera.panY / camera.zoom) * 10) / 10;
                    const offScreen = Math.hypot(cur.x - camCenterX, cur.y - camCenterY) > 450;
                    const stagger = getAvatarSpawnOffset(cur.id);
                    const synced: AvatarState = offScreen
                      ? { ...cur, x: camCenterX + stagger.dx, y: camCenterY + stagger.dy, vx: 0, vy: 0, ts: Date.now() }
                      : { ...cur, ts: Date.now() };
                    myAvatarRef.current = synced;
                    setMyAvatar(synced);
                  }
                }
              }}
              className={`wall-btn relative inline-flex cursor-pointer items-center justify-center gap-1 px-2 py-1 text-[11px] font-semibold sm:gap-1.5 sm:px-3 sm:py-1.5 sm:text-sm ${
                showPencil ? "bg-[#FFC53D] text-[#1F2430]" : "bg-[#FFF7E8] text-[#1F2430] hover:bg-[#FFC53D]/30"
              }`}
            >
              <svg width="16" height="18" viewBox="0 0 20 24" fill="none" aria-hidden="true" className="sm:h-5 sm:w-[18px]">
                <rect x="6" y="1.5" width="8" height="3.5" rx="1.7" fill="#FF758F" stroke="#1F2430" strokeWidth="1.5" />
                <rect x="6" y="5" width="8" height="11" fill="#0E9594" stroke="#1F2430" strokeWidth="1.5" />
                <polygon points="6,16 14,16 10,21" fill="#F4D5A6" stroke="#1F2430" strokeWidth="1.5" strokeLinejoin="round" />
                <circle cx="8.5" cy="9.5" r="1" fill="#FFFDF8" />
                <circle cx="11.5" cy="9.5" r="1" fill="#FFFDF8" />
                <path d="M8.2 21.5 L7.5 23.2 M11.8 21.5 L12.5 23.2" stroke="#1F2430" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
              <span className="whitespace-nowrap">{showPencil ? "চ্যাট চালু" : "হাঁটো ও চ্যাট"}</span>
              {nearbyCount > 0 ? (
                <span className="rounded-full bg-[#FF6B4A] px-1.5 py-0.2 text-[10px] font-bold text-white">
                  {toBanglaDigits(nearbyCount)}
                </span>
              ) : null}
            </button>
            <button
              type="button"
              data-testid="rules-btn"
              onClick={() => setShowRulesModal(true)}
              className="wall-btn cursor-pointer bg-[#FFF7E8] px-2 py-1 text-[11px] font-semibold text-[#1F2430] hover:bg-[#FFC53D]/30 sm:px-3.5 sm:py-1.5 sm:text-sm"
            >
              নিয়মকানুন
            </button>
            <button
              type="button"
              onClick={() => {
                void ensureIdentity().catch(() => undefined);
                setRestoreFeedback(null);
                setCopiedCode(false);
                setShowRecoveryModal(true);
              }}
              className="wall-btn cursor-pointer bg-[#FFF7E8] px-2 py-1 text-[11px] font-semibold text-[#1F2430] hover:bg-[#FFC53D]/30 sm:px-3.5 sm:py-1.5 sm:text-sm"
            >
              রিকভারি কোড
            </button>
            {timelapseEnabled ? (
              <Link
                href="/timelapse"
                data-testid="timelapse-link"
                className="wall-btn bg-[#0E9594] px-2 py-1 text-[11px] font-semibold text-white hover:bg-[#0d8685] sm:px-3.5 sm:py-1.5 sm:text-sm"
              >
                টাইমল্যাপ্স
              </Link>
            ) : null}
          </nav>
        </div>

        {dailyPrompt ? (
          <div className={`pointer-events-none mt-2 justify-center ${mobileKeyboardOpen ? "hidden sm:flex" : "flex"}`}>
            <button
              type="button"
              data-testid="daily-prompt-banner"
              onClick={handleQuickDraw}
              className="pointer-events-auto wall-card inline-flex cursor-pointer items-center gap-1.5 bg-[#FFC53D]/95 px-3.5 py-1 text-xs font-bold text-[#1F2430] backdrop-blur-xs hover:scale-[1.02]"
            >
              <span>🎯 আজকের চ্যালেঞ্জ:</span>
              <span className="underline decoration-[#1F2430]/40 underline-offset-2">{dailyPrompt}</span>
            </button>
          </div>
        ) : null}
      </header>

      <WallCanvas
        camera={camera}
        onCameraChange={setCamera}
        isRecentering={isRecentering}
        onCancelRecentering={handleCancelRecentering}
        onRecenterAnimationEnd={handleCancelRecentering}
        tileCacheRef={tileCacheRef}
        cacheRevision={cacheRevision}
        pollRevision={pollRevision}
        onStatsUpdate={handleStatsUpdate}
        onAvatarsSnapshot={handleAvatarsSnapshot}
        onWsAvailable={setWsAvailable}
        onViewportSizeChange={handleViewportSizeChange}
        onHasVisibleLockedChange={setHasVisibleLocked}
        onSelectTile={(tile) => setSelectedTile(tile)}
        onEmptyWallClick={handleEmptyWallClick}
        onLockedClick={handleLockedClick}
        totalFilledTiles={stats?.totalFilledTiles}
        wallTheme={wallTheme}
        invitedCoord={invitedCoord}
        is3dMode={is3dMode}
        avatars={showPencil && !hideOtherAvatars ? remoteAvatarList : []}
        myAvatar={showPencil ? myAvatar : null}
        chatClock={chatClock}
      />

      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex flex-col gap-1.5 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:gap-2 sm:p-4">
      {showAvatarControls && showPencil ? (
        <div
          data-testid="avatar-control-bar"
          className="pointer-events-auto mx-auto flex w-full max-w-[740px] flex-col gap-1.5 rounded-2xl border-2 border-[#1F2430] bg-[#FFFDF8]/95 px-2.5 py-2 shadow-[4px_4px_0_#1F2430] backdrop-blur-xs sm:gap-2 sm:px-3 sm:py-2.5"
        >
          <div className={`${mobileKeyboardOpen ? "hidden sm:flex" : "flex"} flex-wrap items-center justify-between gap-1.5 sm:gap-2`}>
            <div className="flex items-center gap-1 text-xs font-bold">
              {(
                [
                  { label: "←", dx: -1, dy: 0, aria: "বামে হাঁটো" },
                  { label: "↑", dx: 0, dy: -1, aria: "উপরে হাঁটো" },
                  { label: "↓", dx: 0, dy: 1, aria: "নিচে হাঁটো" },
                  { label: "→", dx: 1, dy: 0, aria: "ডানে হাঁটো" },
                ] as const
              ).map((btn) => (
                <button
                  key={btn.aria}
                  type="button"
                  aria-label={btn.aria}
                  onPointerDown={() => {
                    dpadDirRef.current = { dx: btn.dx, dy: btn.dy };
                    ensureMoveLoop();
                  }}
                  onPointerUp={() => {
                    dpadDirRef.current = { dx: 0, dy: 0 };
                  }}
                  onPointerLeave={() => {
                    dpadDirRef.current = { dx: 0, dy: 0 };
                  }}
                  onPointerCancel={() => {
                    dpadDirRef.current = { dx: 0, dy: 0 };
                  }}
                  className="flex h-9 w-9 touch-none select-none cursor-pointer items-center justify-center rounded-xl border border-[#1F2430] bg-[#FFF7E8] text-sm font-bold active:bg-[#FFC53D] sm:h-8 sm:w-8"
                >
                  {btn.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              data-testid="avatar-sprint-toggle"
              aria-pressed={mobileSprint}
              onClick={() => setMobileSprint((v) => !v)}
              className={`cursor-pointer rounded-xl border border-[#1F2430] px-2.5 py-1.5 text-xs font-bold sm:py-1 ${
                mobileSprint ? "bg-[#FF6B4A] text-white" : "bg-[#FFF7E8] text-[#1F2430]"
              }`}
            >
              ⚡ দৌড়াও
            </button>

            <div className="flex items-center gap-1">
              {["👋", "🔥", "😂", "❤️"].map((em) => (
                <button
                  key={em}
                  type="button"
                  aria-label={`ইমোজি ${em}`}
                  onClick={() => sendAvatarWave(em)}
                  className="h-8 w-8 cursor-pointer rounded-lg border border-[#1F2430]/25 bg-[#FFF7E8] text-sm hover:scale-110 sm:h-7 sm:w-7"
                >
                  {em}
                </button>
              ))}
            </div>

            {!drewToday && myAvatar ? (
              <button
                type="button"
                data-testid="draw-at-pencil-btn"
                onClick={() => {
                  const px = Math.round(myAvatar.x / TILE_PITCH);
                  const py = Math.round(myAvatar.y / TILE_PITCH);
                  void handleStartDrawingAt(px === 0 ? 0 : px, py === 0 ? 0 : py, true);
                }}
                className="cursor-pointer rounded-xl border border-[#1F2430] bg-[#0E9594] px-2.5 py-1 text-xs font-bold text-white"
              >
                📍 এখানে আঁকো
              </button>
            ) : null}

            <button
              type="button"
              data-testid="toggle-name-edit-btn"
              aria-expanded={showMobileNameEdit}
              onClick={() => setShowMobileNameEdit((v) => !v)}
              className={`cursor-pointer rounded-xl border border-[#1F2430] px-2 py-1 text-[11px] font-bold sm:hidden ${
                showMobileNameEdit ? "bg-[#FFC53D] text-[#1F2430]" : "bg-[#FFF7E8] text-[#1F2430]"
              }`}
            >
              ✏️ নাম
            </button>

            <button
              type="button"
              data-testid="toggle-focus-mode-btn"
              aria-pressed={hideOtherAvatars}
              onClick={() => setHideOtherAvatars((v) => !v)}
              className={`cursor-pointer rounded-xl border border-[#1F2430] px-2.5 py-1 text-[11px] font-bold ${
                hideOtherAvatars ? "bg-[#1F2430] text-white" : "bg-[#FFF7E8] text-[#1F2430]"
              }`}
            >
              {hideOtherAvatars ? "👁️ অন্যরা লুকানো" : "🤫 ভিড় লুকাও"}
            </button>

            <button
              type="button"
              onClick={() => {
                setShowPencil(false);
                setShowAvatarControls(false);
                setChatInputFocused(false);
                if (myAvatarRef.current) sendAvatarLeave(myAvatarRef.current.id);
              }}
              className="cursor-pointer text-[11px] font-bold text-[#1F2430]/60 underline"
            >
              লুকাও
            </button>
          </div>

          {mobileKeyboardOpen ? (
            <div className="flex items-center justify-between gap-2 text-[11px] font-bold text-[#0E9594] sm:hidden">
              <span>
                {nearbyCount > 0
                  ? `👥 আশেপাশে ${toBanglaDigits(nearbyCount)} জন`
                  : "💬 সরাসরি মেসেজ লেখো"}
              </span>
              <button
                type="button"
                data-testid="close-chat-keyboard-btn"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  chatInputFocusedRef.current = false;
                  setChatInputFocused(false);
                  setVvBox(null);
                  chatInputRef.current?.blur();
                }}
                className="cursor-pointer rounded-lg border border-[#1F2430]/40 bg-[#FFF7E8] px-2 py-0.5 text-[11px] font-bold text-[#1F2430]"
              >
                ✕ কীবোর্ড বন্ধ
              </button>
            </div>
          ) : null}

          <div className={`flex-wrap items-center justify-between gap-2 text-[11px] font-bold text-[#0E9594] ${!mobileKeyboardOpen && nearbyCount > 0 ? "flex" : "hidden sm:flex"}`}>
            <span>
              {nearbyCount > 0
                ? `👥 আশেপাশে ${toBanglaDigits(nearbyCount)} জন আছে — কথা বলতে নিচে লিখো!`
                : "🚶 রেঞ্জের ভেতর কেউ এলে এখানে দেখা যাবে (মেসেজ ১০ সেকেন্ড পর গায়েব হবে)"}
            </span>
          </div>

          <div className={`flex flex-wrap items-center gap-2 ${mobileKeyboardOpen ? "" : "border-t border-[#1F2430]/12 pt-2"}`}>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                sendAvatarChat(chatDraft);
                if (isCompactViewport) focusAvatarForMobileKeyboard();
              }}
              className="flex min-w-[200px] flex-1 items-center gap-1.5"
            >
              <input
                ref={chatInputRef}
                type="text"
                maxLength={MAX_CHAT_LENGTH}
                data-testid="avatar-chat-input"
                value={chatDraft}
                onChange={(e) => setChatDraft(e.target.value)}
                onFocus={() => {
                  chatInputFocusedRef.current = true;
                  setChatInputFocused(true);
                  focusAvatarForMobileKeyboard();
                }}
                onBlur={() => {
                  chatInputFocusedRef.current = false;
                  setChatInputFocused(false);
                  window.setTimeout(() => {
                    if (!chatInputFocusedRef.current && window.visualViewport) {
                      const vv = window.visualViewport;
                      if (window.innerHeight - vv.height <= 80 && vv.offsetTop === 0) {
                        setVvBox(null);
                      }
                    }
                  }, 150);
                }}
                placeholder="💬 মেসেজ পাঠাও (১০ সেকেন্ড থাকবে)…"
                className="min-w-0 flex-1 rounded-xl border border-[#1F2430]/40 bg-[#FFF7E8] px-2.5 py-1.5 text-base font-semibold focus:outline-none focus:ring-2 focus:ring-[#0E9594] sm:py-1 sm:text-xs"
              />
              <button
                type="submit"
                data-testid="avatar-chat-send"
                disabled={!chatDraft.trim()}
                onMouseDown={(e) => e.preventDefault()}
                className="cursor-pointer rounded-xl border border-[#1F2430] bg-[#FF6B4A] px-3 py-1.5 text-xs font-bold text-white disabled:opacity-45 sm:px-2.5 sm:py-1"
              >
                {lastChatSentAt > 0 && chatClock - lastChatSentAt < CHAT_COOLDOWN_MS
                  ? `${toBanglaDigits(Math.ceil((CHAT_COOLDOWN_MS - (chatClock - lastChatSentAt)) / 1000))}s`
                  : "পাঠাও"}
              </button>
            </form>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleSaveCharacterName(avatarNameDraft);
                setShowMobileNameEdit(false);
              }}
              className={`${showMobileNameEdit && !mobileKeyboardOpen ? "flex w-full sm:w-auto" : "hidden sm:flex"} items-center gap-1.5`}
            >
              <input
                type="text"
                maxLength={24}
                data-testid="avatar-name-input"
                value={avatarNameDraft}
                onChange={(e) => setAvatarNameDraft(e.target.value)}
                placeholder={myAvatar?.name ? `নাম: ${myAvatar.name}` : "তোমার নাম…"}
                className="min-w-0 flex-1 rounded-xl border border-[#1F2430]/40 bg-[#FFF7E8] px-2.5 py-1 text-base font-semibold focus:outline-none focus:ring-2 focus:ring-[#0E9594] sm:w-36 sm:flex-none sm:text-xs"
              />
              <button
                type="submit"
                data-testid="avatar-name-save-btn"
                disabled={avatarNameDraft.trim().length < 2}
                className="cursor-pointer rounded-xl border border-[#1F2430] bg-[#FFC53D] px-2.5 py-1 text-xs font-bold text-[#1F2430] disabled:opacity-45"
              >
                নাম রাখো
              </button>
            </form>
          </div>
        </div>
      ) : null}

      <aside aria-label="দেয়াল তথ্য ও নিয়ন্ত্রণ" className={`${mobileKeyboardOpen ? "hidden sm:block" : "block"} pointer-events-none`}>
        <div className="mx-auto flex max-w-5xl flex-wrap items-end justify-between gap-2">
          <div className="pointer-events-auto flex flex-wrap items-center gap-2">
            <div
              aria-live="polite"
              className="wall-card inline-flex items-center gap-2 bg-[#FFFDF8]/95 px-3 py-2 text-xs font-semibold text-[#1F2430] backdrop-blur-xs sm:px-4 sm:py-2.5 sm:text-sm"
            >
              <span
                aria-hidden="true"
                title={wsConnected ? "লাইভ যুক্ত" : "পোলিং মোড"}
                className={`h-2.5 w-2.5 shrink-0 rounded-full border border-[#1F2430] ${
                  wsConnected ? "bg-[#0E9594]" : "bg-[#FFC53D]"
                }`}
              />
              {stats ? (
                <span>এখন পর্যন্ত {stats.totalFilledTiles}টা ছবি, {stats.totalArtists} জন শিল্পী</span>
              ) : (
                <span>দেয়াল লোড হচ্ছে…</span>
              )}
            </div>

            {activeCoords.length > 0 ? (
              <button
                type="button"
                data-testid="live-radar-btn"
                onClick={() => {
                  const target = activeCoords[radarIndex % activeCoords.length];
                  setRadarIndex((i) => i + 1);
                  jumpToCoord(target.x, target.y);
                  showToast(`(${target.x}, ${target.y})-এ এখন লাইভ আঁকা চলছে!`);
                }}
                className="wall-btn inline-flex cursor-pointer items-center gap-1.5 bg-[#FFFDF8]/95 px-3 py-2 text-xs font-bold text-[#1F2430] hover:bg-[#FEE2E2]"
              >
                <span className="h-2 w-2 animate-pulse rounded-full bg-[#FF6B4A]" />
                <span>{toBanglaDigits(activeCoords.length)} জন আঁকছে — দেখো</span>
              </button>
            ) : null}

            {topTile ? (
              <button
                type="button"
                data-testid="popular-tile-btn"
                onClick={() => {
                  jumpToCoord(topTile.x, topTile.y);
                  showToast(`সবচেয়ে জনপ্রিয় ছবি (${topTile.x}, ${topTile.y})!`);
                }}
                className="wall-btn inline-flex cursor-pointer items-center gap-1 bg-[#FFC53D]/90 px-3 py-2 text-xs font-bold text-[#1F2430]"
              >
                <span>🔥 জনপ্রিয়</span>
              </button>
            ) : null}

            <button
              type="button"
              data-testid="hall-of-fame-btn"
              onClick={() => {
                setPollRevision((r) => r + 1);
                setShowHallOfFame(true);
              }}
              className="wall-btn inline-flex cursor-pointer items-center gap-1 bg-[#FFFDF8]/95 px-3 py-2 text-xs font-bold text-[#1F2430] hover:bg-[#FFC53D]/35"
            >
              <span>🏆 সেরা</span>
            </button>

            <button
              type="button"
              data-testid="toggle-sound-btn"
              aria-pressed={soundEnabled}
              aria-label={soundEnabled ? "সাউন্ড মিউট করো" : "চ্যাট সাউন্ড চালু করো"}
              title={soundEnabled ? "চ্যাট ও আড্ডার সাউন্ড মিউট করো" : "চ্যাট ও আড্ডার সাউন্ড চালু করো"}
              onClick={handleToggleSound}
              className={`wall-btn inline-flex cursor-pointer items-center gap-1 px-2.5 py-2 text-xs font-bold ${
                soundEnabled ? "bg-[#E6F7F5] text-[#0E9594]" : "bg-[#FFFDF8]/95 text-[#1F2430]/75 hover:bg-[#FFC53D]/35"
              }`}
            >
              <span>{soundEnabled ? "🔊 সাউন্ড" : "🔇 মিউট"}</span>
            </button>
          </div>

          <div className="pointer-events-auto flex flex-wrap items-center gap-2">
            {!drewToday ? (
              <button
                type="button"
                data-testid="quick-draw-btn"
                onClick={handleQuickDraw}
                className="wall-btn inline-flex cursor-pointer items-center gap-1.5 bg-[#0E9594] px-3 py-2 text-xs font-bold text-white hover:bg-[#0c807f] sm:px-4 sm:py-2.5 sm:text-sm"
              >
                <span>দেয়ালে আঁকো</span>
              </button>
            ) : null}

            <button
              type="button"
              onClick={handleRecenter}
              className="wall-btn inline-flex cursor-pointer items-center gap-1.5 bg-[#FF6B4A] px-3 py-2 text-xs font-bold text-white hover:bg-[#f45f3e] sm:px-4 sm:py-2.5 sm:text-sm"
            >
              <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-4 w-4 shrink-0">
                <circle cx="10" cy="10" r="6" stroke="currentColor" strokeWidth="1.8" />
                <circle cx="10" cy="10" r="2" fill="currentColor" />
                <path d="M10 1.5V4M10 16V18.5M1.5 10H4M16 10H18.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              </svg>
              <span>কেন্দ্রে ফিরো</span>
            </button>

            <div role="group" aria-label="জুম নিয়ন্ত্রণ" className="wall-card flex items-center bg-[#FFFDF8]/95 p-0.5 backdrop-blur-xs">
              <button
                type="button"
                onClick={handleZoomOut}
                disabled={!canZoomOut}
                aria-label="জুম কমাও"
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-xl text-base font-bold text-[#1F2430] hover:bg-[#FFC53D]/30 disabled:cursor-not-allowed disabled:opacity-40 sm:h-9 sm:w-9"
              >
                −
              </button>
              <span aria-live="polite" className="min-w-[3rem] px-1 text-center text-xs font-bold tabular-nums text-[#1F2430] sm:min-w-[3.5rem] sm:text-sm">
                {zoomPercent}%
              </span>
              <button
                type="button"
                onClick={handleZoomIn}
                disabled={!canZoomIn}
                aria-label="জুম বাড়াও"
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-xl text-base font-bold text-[#1F2430] hover:bg-[#FFC53D]/30 disabled:cursor-not-allowed disabled:opacity-40 sm:h-9 sm:w-9"
              >
                +
              </button>
            </div>
          </div>
        </div>
      </aside>
      </div>

      {toastMessage ? (
        <div role="status" aria-live="polite" className="pointer-events-none fixed inset-x-0 top-24 z-30 flex justify-center px-4 sm:top-20">
          <div className="wall-card bg-[#FFC53D] px-4 py-2 text-center text-xs font-bold text-[#1F2430] sm:text-sm">
            {toastMessage}
          </div>
        </div>
      ) : null}

      {onboardingStep !== null &&
      !showAvatarControls &&
      !studioCoord &&
      !editingTile &&
      !selectedTile &&
      !showRecoveryModal &&
      !showRulesModal &&
      !showHallOfFame &&
      !postSubmitCard ? (
        <aside
          data-testid="first-visitor-guide"
          aria-label="প্রথম ভিজিটর গাইড"
          className="pointer-events-auto fixed bottom-28 left-1/2 z-30 w-[min(92vw,320px)] -translate-x-1/2 rounded-2xl border-2 border-[#1F2430] bg-[#FFFDF8]/95 p-3.5 shadow-[5px_5px_0_#1F2430] backdrop-blur-xs sm:bottom-auto sm:left-auto sm:right-5 sm:top-20 sm:translate-x-0"
        >
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="rounded-full border border-[#1F2430]/25 bg-[#FFC53D]/60 px-2 py-0.5 text-[10px] font-bold text-[#1F2430]">
              গাইড {toBanglaDigits(onboardingStep + 1)}/{toBanglaDigits(ONBOARDING_STEPS.length)}
            </span>
            <button
              type="button"
              data-testid="onboarding-skip-btn"
              onClick={dismissOnboarding}
              className="cursor-pointer text-[11px] font-bold text-[#1F2430]/65 underline hover:text-[#1F2430]"
            >
              বাদ দাও (Skip)
            </button>
          </div>
          <p className="font-heading text-sm font-bold text-[#1F2430]">
            {ONBOARDING_STEPS[onboardingStep]?.title}
          </p>
          <p className="mt-1 text-xs leading-relaxed text-[#1F2430]/80">
            {ONBOARDING_STEPS[onboardingStep]?.body}
          </p>
          <div className="mt-3 flex items-center justify-between gap-2">
            <div className="flex gap-1">
              {ONBOARDING_STEPS.map((s, idx) => (
                <span
                  key={s.title}
                  className={`h-1.5 rounded-full transition-all ${
                    idx === onboardingStep ? "w-5 bg-[#FF6B4A]" : "w-1.5 bg-[#1F2430]/20"
                  }`}
                />
              ))}
            </div>
            <button
              type="button"
              data-testid="onboarding-next-btn"
              onClick={() => {
                if (onboardingStep + 1 >= ONBOARDING_STEPS.length) {
                  dismissOnboarding();
                } else {
                  setOnboardingStep(onboardingStep + 1);
                }
              }}
              className="wall-btn cursor-pointer bg-[#0E9594] px-3 py-1 text-xs font-bold text-white"
            >
              {onboardingStep + 1 >= ONBOARDING_STEPS.length ? "বুঝেছি!" : "পরবর্তী →"}
            </button>
          </div>
        </aside>
      ) : null}

      <TileDetailSheet
        tile={selectedTile}
        wallTheme={wallTheme}
        myArtistId={identity?.id ?? null}
        liveCommentPatch={liveCommentPatch}
        onClose={() => setSelectedTile(null)}
        onEditTile={(t) => {
          setSelectedTile(null);
          setEditingTile(t);
        }}
        onReact={handleReact}
        onAddComment={handleAddComment}
        onEditComment={handleEditComment}
        onDeleteComment={handleDeleteComment}
        onReportSubmit={handleReportSubmit}
      />

      {studioCoord ? (
        <DrawingStudio
          x={studioCoord.x}
          y={studioCoord.y}
          neighborTiles={studioNeighbors}
          wallTheme={wallTheme}
          dailyPrompt={dailyPrompt}
          onLivePreview={handleLivePreview}
          onSubmitDrawing={handleStudioSubmit}
          onCancel={handleStudioCancel}
          onReclaimLock={() => claimCoord(studioCoord.x, studioCoord.y)}
        />
      ) : editingTile ? (
        <DrawingStudio
          x={editingTile.x}
          y={editingTile.y}
          neighborTiles={studioNeighbors}
          wallTheme={wallTheme}
          dailyPrompt={dailyPrompt}
          initialImageUrl={editingTile.imageUrl}
          initialTitle={editingTile.title ?? ""}
          isEditing
          onSubmitDrawing={handleEditTileSubmit}
          onCancel={() => setEditingTile(null)}
          onReclaimLock={async () => ({ ok: true })}
        />
      ) : null}

      {postSubmitCard ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F2430]/50 p-4 backdrop-blur-[2px]" onClick={() => setPostSubmitCard(null)}>
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="post-submit-title"
            data-testid={postSubmitCard.recoveryCode ? "first-draw-recovery-card" : "share-draw-card"}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-2xl border-2 border-[#1F2430] bg-[#FFFDF8] p-5 shadow-[6px_6px_0_#1F2430]"
          >
            <div className="flex items-start gap-3">
              <img
                src={postSubmitCard.tile.imageUrl}
                alt={`(${postSubmitCard.tile.x}, ${postSubmitCard.tile.y})`}
                width={72}
                height={72}
                className="h-18 w-18 shrink-0 rounded-xl border-2 border-[#1F2430] bg-[#FFF7E8] object-contain"
              />
              <div className="min-w-0 flex-1">
                <h2 id="post-submit-title" className="font-heading text-lg font-bold text-[#1F2430] sm:text-xl">
                  {postSubmitCard.recoveryCode ? "তোমার code screenshot নিয়ে রাখো" : "ছবিটি দেয়ালে বসে গেছে! 🎉"}
                </h2>
                <p className="mt-1 text-xs text-[#1F2430]/80">
                  {postSubmitCard.recoveryCode
                    ? "অন্য কোনো ডিভাইস বা ব্রাউজারে পরিচয় ফিরে পেতে গোপন কোডটি সংরক্ষণ করো।"
                    : `আজ আরও ${toBanglaDigits(remainingToday)}টি আঁকার সুযোগ বাকি আছে।`}
                </p>
              </div>
            </div>

            {postSubmitCard.recoveryCode ? (
              <div className="my-3 flex items-center justify-between gap-2 rounded-xl border-2 border-dashed border-[#1F2430] bg-[#FFF7E8] px-3 py-2">
                <code data-testid="first-draw-code-value" className="font-mono text-sm font-bold tracking-wider text-[#0E9594] sm:text-base">
                  {postSubmitCard.recoveryCode}
                </code>
                <button
                  type="button"
                  onClick={async () => {
                    if (!postSubmitCard.recoveryCode) return;
                    const ok = await copyText(postSubmitCard.recoveryCode);
                    if (ok) setCopiedCode(true);
                  }}
                  className="wall-btn cursor-pointer bg-[#FFC53D] px-3 py-1 text-xs font-bold"
                >
                  {copiedCode ? "কপি হয়েছে!" : "কপি করো"}
                </button>
              </div>
            ) : null}

            <div className="mt-3 space-y-2 rounded-xl border border-[#1F2430]/20 bg-[#FFF7E8] p-3">
              <p className="text-xs font-bold text-[#1F2430]">বন্ধুকে তোমার পাশে আঁকতে ডাকো!</p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  data-testid="copy-invite-btn"
                  onClick={async () => {
                    const origin = typeof window !== "undefined" ? window.location.origin : "";
                    const inviteUrl = `${origin}/?x=${postSubmitCard.inviteCoord.x}&y=${postSubmitCard.inviteCoord.y}&invite=1`;
                    if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
                      try {
                        await navigator.share({
                          title: "একটা দেয়াল — আমার পাশে আঁকো!",
                          text: "দেয়ালে আমার ঠিক পাশেই তোমার জন্য জায়গা রাখা আছে ✨",
                          url: inviteUrl,
                        });
                        return;
                      } catch {}
                    }
                    const ok = await copyText(inviteUrl);
                    if (ok) setCopiedInvite(true);
                  }}
                  className="wall-btn flex-1 cursor-pointer bg-[#0E9594] px-3 py-1.5 text-xs font-bold text-white"
                >
                  {copiedInvite ? "ইনভাইট লিঙ্ক কপি হয়েছে!" : "বন্ধুকে পাশে ডাকো (লিঙ্ক)"}
                </button>
                <button
                  type="button"
                  data-testid="post-submit-postcard-btn"
                  onClick={() => {
                    void import("./TileDetailSheet").then((m) =>
                      m.downloadTilePostcard(postSubmitCard.tile, wallTheme),
                    );
                  }}
                  className="wall-btn cursor-pointer bg-[#FFC53D] px-3 py-1.5 text-xs font-bold text-[#1F2430]"
                >
                  পোস্টকার্ড সেভ
                </button>
              </div>
            </div>

            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={() => setPostSubmitCard(null)}
                className="wall-btn cursor-pointer bg-[#FF6B4A] px-4 py-2 text-sm font-bold text-white"
              >
                ঠিক আছে
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {showRecoveryModal ? (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-[#1F2430]/45 p-4 backdrop-blur-[2px]" onClick={() => setShowRecoveryModal(false)}>
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="recovery-modal-title"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border-2 border-[#1F2430] bg-[#FFFDF8] p-5 shadow-[6px_6px_0_#1F2430]"
          >
            <div className="mb-3 flex items-start justify-between gap-3">
              <div>
                <h2 id="recovery-modal-title" className="font-heading text-xl font-bold text-[#1F2430]">
                  রিকভারি কোড ও পরিচয়
                </h2>
                {identity ? <p className="text-xs font-semibold text-[#0E9594]">{identity.displayName}</p> : null}
              </div>
              <button
                type="button"
                onClick={() => setShowRecoveryModal(false)}
                aria-label="বন্ধ করো"
                className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-xl border-2 border-[#1F2430] bg-[#FFF7E8] text-sm font-bold"
              >
                ✕
              </button>
            </div>

            {identity?.recoveryCode ? (
              <div className="mb-4 rounded-xl border-2 border-dashed border-[#1F2430]/70 bg-[#FFF7E8] p-3">
                <p className="mb-1 text-xs font-semibold text-[#1F2430]/75">তোমার code screenshot নিয়ে রাখো</p>
                <div className="flex items-center justify-between gap-2">
                  <code data-testid="my-recovery-code" className="font-mono text-sm font-bold tracking-wider text-[#0E9594]">
                    {identity.recoveryCode}
                  </code>
                  <button
                    type="button"
                    onClick={async () => {
                      if (!identity.recoveryCode) return;
                      const ok = await copyText(identity.recoveryCode);
                      if (ok) setCopiedCode(true);
                    }}
                    className="wall-btn cursor-pointer bg-[#FFC53D] px-2.5 py-1 text-xs font-bold"
                  >
                    {copiedCode ? "কপি হয়েছে!" : "কপি করো"}
                  </button>
                </div>
              </div>
            ) : null}

            {identity ? (
              <form onSubmit={handleSaveName} className="mb-3 space-y-1.5 rounded-xl border border-[#1F2430]/20 bg-[#FFFDF8] p-3">
                <label htmlFor="artist-name-input" className="block text-xs font-bold text-[#1F2430]">
                  তোমার ডাকনাম বদলাও (সবাই দেয়ালে দেখবে)
                </label>
                <div className="flex gap-2">
                  <input
                    id="artist-name-input"
                    type="text"
                    maxLength={32}
                    data-testid="artist-name-input"
                    value={nameInput}
                    onChange={(e) => setNameInput(e.target.value)}
                    placeholder={identity.displayName}
                    className="min-w-0 flex-1 rounded-xl border-2 border-[#1F2430] bg-[#FFF7E8] px-3 py-1.5 text-xs font-bold focus:outline-none focus:ring-2 focus:ring-[#0E9594]"
                  />
                  <button
                    type="submit"
                    disabled={savingName || nameInput.trim().length < 2}
                    data-testid="save-artist-name-btn"
                    className="wall-btn cursor-pointer bg-[#FFC53D] px-3 py-1.5 text-xs font-bold disabled:opacity-50"
                  >
                    {savingName ? "সেভ হচ্ছে…" : "নাম সেভ"}
                  </button>
                </div>
              </form>
            ) : null}

            <form onSubmit={handleRestoreIdentity} className="space-y-2.5 border-t border-[#1F2430]/15 pt-3">
              <label htmlFor="restore-code-input" className="block text-xs font-bold text-[#1F2430]">
                পুরনো রিকভারি কোড দিয়ে পরিচয় ফিরিয়ে আনো
              </label>
              <div className="flex gap-2">
                <input
                  id="restore-code-input"
                  type="text"
                  value={restoreCodeInput}
                  onChange={(e) => setRestoreCodeInput(e.target.value)}
                  placeholder="DEYAL-XXXX-XXXX"
                  className="min-w-0 flex-1 rounded-xl border-2 border-[#1F2430] bg-[#FFF7E8] px-3 py-2 font-mono text-xs font-bold uppercase focus:outline-none focus:ring-2 focus:ring-[#0E9594]"
                />
                <button
                  type="submit"
                  disabled={restoring || !restoreCodeInput.trim()}
                  className="wall-btn cursor-pointer bg-[#0E9594] px-3.5 py-2 text-xs font-bold text-white disabled:opacity-50"
                >
                  {restoring ? "যাচাই হচ্ছে…" : "ফিরিয়ে আনো"}
                </button>
              </div>
              {restoreFeedback ? (
                <p role="status" className={`text-xs font-semibold ${restoreFeedback.ok ? "text-[#0E9594]" : "text-[#DC2626]"}`}>
                  {restoreFeedback.text}
                </p>
              ) : null}
            </form>
          </div>
        </div>
      ) : null}

      {showRulesModal ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F2430]/45 p-4 backdrop-blur-[2px]"
          onClick={() => setShowRulesModal(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="rules-modal-title"
            data-testid="rules-modal"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg rounded-2xl border-2 border-[#1F2430] bg-[#FFFDF8] p-5 shadow-[6px_6px_0_#1F2430]"
          >
            <div className="mb-3 flex items-start justify-between gap-3">
              <div>
                <h2 id="rules-modal-title" className="font-heading text-xl font-bold text-[#1F2430]">
                  একটা দেয়ালের নিয়মকানুন ✨
                </h2>
                <p className="text-xs font-semibold text-[#0E9594]">
                  মজার ও সুন্দর একটা দেয়াল গড়তে সবাই মিলে এই নিয়মগুলো মানি
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowRulesModal(false)}
                aria-label="নিয়মকানুন বন্ধ করো"
                className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-xl border-2 border-[#1F2430] bg-[#FFF7E8] text-sm font-bold"
              >
                ✕
              </button>
            </div>

            <ul className="space-y-2 text-xs leading-relaxed text-[#1F2430]/90 sm:text-sm">
              <li className="rounded-xl border border-[#1F2430]/15 bg-[#FFF7E8] px-3 py-2">
                🎨 <strong>মজার ও সৃজনশীল আঁকা:</strong> এমন ছবি বা লেখা দাও যাতে সব বয়সের মানুষ দেখে মজা পায় ও হাসে।
              </li>
              <li className="rounded-xl border border-[#1F2430]/15 bg-[#FFF7E8] px-3 py-2">
                🚫 <strong>কোনো অশ্লীলতা বা ঘৃণা নয়:</strong> গালিগালাজ, বুলিং, রাজনৈতিক/ধর্মীয় উসকানি বা আক্রমণাত্মক কিছু আঁকা নিষেধ।
              </li>
              <li className="rounded-xl border border-[#1F2430]/15 bg-[#FFF7E8] px-3 py-2">
                🔒 <strong>ব্যক্তিগত তথ্য গোপন রাখো:</strong> নিজের বা অন্য কারো ফোন নম্বর, ঠিকানা বা গোপন তথ্য দেয়ালে লিখবে না।
              </li>
              <li className="rounded-xl border border-[#1F2430]/15 bg-[#FFF7E8] px-3 py-2">
                🛡️ <strong>কমিউনিটি ও মডারেশন:</strong> খারাপ বা স্প্যাম ছবি দেখলে ক্লিক করে <strong>রিপোর্ট</strong> করো — ৩টি রিপোর্টে ছবি অটো-লুকিয়ে যায় এবং অ্যাডমিন স্থায়ীভাবে মুছে দেন।
              </li>
              <li className="rounded-xl border border-[#1F2430]/15 bg-[#FFF7E8] px-3 py-2">
                ✏️ <strong>হাঁটো ও লাইভ চ্যাট:</strong> উপরের <strong>&ldquo;হাঁটো ও চ্যাট&rdquo;</strong> বাটনে ক্লিক করলে পেন্সিল ক্যারেক্টার আসবে — ঘুরে ঘুরে অন্যদের সাথে কথা বলতে পারবে।
              </li>
              <li className="rounded-xl border border-[#1F2430]/15 bg-[#FFF7E8] px-3 py-2">
                ⏳ <strong>দৈনিক সুযোগ:</strong> প্রতিদিন নির্দিষ্ট সংখ্যক টাইল আঁকা বা লেখা যাবে (রাত ১২:০০টায় রিসেট), সময়ের কোনো তাড়া নেই — নিজের আঁকা ছবিতে ক্লিক করে যেকোনো সময় এডিট করতে পারবে।
              </li>
            </ul>

            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={() => setShowRulesModal(false)}
                className="wall-btn cursor-pointer bg-[#FF6B4A] px-4 py-2 text-sm font-bold text-white"
              >
                বুঝেছি, চলো আঁকি!
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {showHallOfFame ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F2430]/45 p-4 backdrop-blur-[2px]"
          onClick={() => setShowHallOfFame(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="hall-of-fame-title"
            data-testid="hall-of-fame-modal"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg max-h-[88dvh] overflow-y-auto rounded-2xl border-2 border-[#1F2430] bg-[#FFFDF8] p-5 shadow-[6px_6px_0_#1F2430]"
          >
            <div className="mb-3 flex items-start justify-between gap-3">
              <div>
                <h2 id="hall-of-fame-title" className="font-heading text-xl font-bold text-[#1F2430]">
                  🏆 দেয়ালের সেরা আঁকা (Hall of Fame)
                </h2>
                <p className="text-xs font-semibold text-[#0E9594]">
                  মানুষের সবচেয়ে বেশি রিয়্যাকশন পাওয়া ছবিগুলো
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowHallOfFame(false)}
                aria-label="সেরা আঁকা বন্ধ করো"
                className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-xl border-2 border-[#1F2430] bg-[#FFF7E8] text-sm font-bold"
              >
                ✕
              </button>
            </div>

            {hallOfFame.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[#1F2430]/35 bg-[#FFF7E8] p-6 text-center text-xs font-semibold text-[#1F2430]/75">
                এখনো কোনো ছবিতে রিয়্যাকশন পড়েনি — দেয়ালে ক্লিক করে ❤️ 🔥 😂 দাও, এখানে সেরাদের দেখা যাবে!
              </div>
            ) : (
              <ul className="space-y-2.5">
                {hallOfFame.map((item, idx) => {
                  const medal = idx === 0 ? "🥇" : idx === 1 ? "🥈" : idx === 2 ? "🥉" : `#${toBanglaDigits(idx + 1)}`;
                  return (
                    <li
                      key={item.id}
                      data-testid={`hall-item-${item.x}-${item.y}`}
                      className="flex items-center gap-3 rounded-xl border border-[#1F2430]/20 bg-[#FFF7E8] p-2.5"
                    >
                      <span className="w-7 text-center text-base font-bold">{medal}</span>
                      <img
                        src={item.imageUrl}
                        alt={item.caption ?? `(${item.x}, ${item.y})`}
                        width={56}
                        height={56}
                        className="h-14 w-14 shrink-0 rounded-lg border border-[#1F2430]/30 bg-white object-cover"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-bold text-[#1F2430]">
                          {item.caption || `(${item.x}, ${item.y}) এর আঁকা`}
                        </p>
                        <p className="truncate text-[11px] font-semibold text-[#0E9594]">{item.artistName}</p>
                        <p className="mt-0.5 text-[11px] font-bold text-[#1F2430]/75">
                          ❤️ {item.reactions.love} · 🔥 {item.reactions.fire} · 😂 {item.reactions.haha}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setShowHallOfFame(false);
                          jumpToCoord(item.x, item.y);
                          const existing = tileCacheRef.current.getTile(item.x, item.y);
                          if (existing?.status === "filled") {
                            setSelectedTile(existing);
                          }
                        }}
                        className="wall-btn shrink-0 cursor-pointer bg-[#FFC53D] px-2.5 py-1 text-xs font-bold text-[#1F2430]"
                      >
                        দেখো
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </main>
  );
}
