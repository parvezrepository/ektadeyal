"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  CANVAS_SIZE,
  CURATED_COLORS,
  DEFAULT_WALL_THEME,
  FUN_STAMPS,
  MAX_HISTORY_STEPS,
  STUDIO_DURATION_SECONDS,
  drawShapeOnContext,
  floodFillPixels,
  getWallSurfaceStyle,
  hexToRgba,
  type StudioTool,
  type Tile,
  type WallTheme,
} from "@/lib/wall";

interface DrawingStudioProps {
  x: number;
  y: number;
  neighborTiles?: Tile[];
  wallTheme?: WallTheme;
  dailyPrompt?: string | null;
  onLivePreview?: (dataUrl: string) => void;
  onSubmitDrawing: (pngDataUrl: string, title?: string) => Promise<{ ok: boolean; error?: string; code?: string }>;
  onCancel: () => Promise<void> | void;
  onReclaimLock: () => Promise<{ ok: boolean; error?: string }>;
}

const TOOL_ITEMS: readonly { id: StudioTool; label: string; keyHint?: string }[] = [
  { id: "brush", label: "ব্রাশ", keyHint: "B" },
  { id: "eraser", label: "ইরেজার", keyHint: "E" },
  { id: "fill", label: "ফিল", keyHint: "F" },
  { id: "line", label: "লাইন", keyHint: "L" },
  { id: "rect", label: "আয়ত", keyHint: "R" },
  { id: "circle", label: "বৃত্ত", keyHint: "C" },
  { id: "triangle", label: "ত্রিভুজ" },
  { id: "text", label: "লেখা", keyHint: "T" },
  { id: "stamp", label: "স্টিকার" },
];

export function DrawingStudio({
  x,
  y,
  neighborTiles = [],
  wallTheme = DEFAULT_WALL_THEME,
  dailyPrompt,
  onLivePreview,
  onSubmitDrawing,
  onCancel,
  onReclaimLock,
}: DrawingStudioProps) {
  const canvasDim = CANVAS_SIZE;
  const baseCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const strokeBufferRef = useRef<HTMLCanvasElement | null>(null);
  const preEraseSnapRef = useRef<ImageData | null>(null);
  const liveThumbRef = useRef<HTMLCanvasElement | null>(null);
  const lastPreviewSentRef = useRef<number>(0);
  const onLivePreviewRef = useRef(onLivePreview);
  onLivePreviewRef.current = onLivePreview;

  const [tool, setTool] = useState<StudioTool>("brush");
  const [color, setColor] = useState<string>("#1F2430");
  const [brushSize, setBrushSize] = useState<number>(8);
  const [eraserSize, setEraserSize] = useState<number>(16);
  const [opacity, setOpacity] = useState<number>(1);
  const [shapeFilled, setShapeFilled] = useState<boolean>(false);
  const [canvasZoom, setCanvasZoom] = useState<number>(1);
  const [canvasPan, setCanvasPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [showNeighbors, setShowNeighbors] = useState<boolean>(true);

  const [secondsLeft, setSecondsLeft] = useState<number>(STUDIO_DURATION_SECONDS);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [errorInfo, setErrorInfo] = useState<{ message: string; expired?: boolean } | null>(null);
  const [showClearConfirm, setShowClearConfirm] = useState<boolean>(false);
  const [showCancelConfirm, setShowCancelConfirm] = useState<boolean>(false);
  const [caption, setCaption] = useState<string>("");
  const [activeStamp, setActiveStamp] = useState<string>(FUN_STAMPS[0]);
  const [pendingTextCoord, setPendingTextCoord] = useState<{ x: number; y: number } | null>(null);
  const [textInput, setTextInput] = useState<string>("");

  const historyRef = useRef<ImageData[]>([]);
  const historyIndexRef = useRef<number>(-1);
  const [historyMeta, setHistoryMeta] = useState<{ index: number; length: number }>({
    index: 0,
    length: 1,
  });

  // Active pointer tracking for strict palm rejection (ignore second touch while drawing)
  const activePointerIdRef = useRef<number | null>(null);
  const startPointRef = useRef<{ x: number; y: number } | null>(null);
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);
  const strokePointsRef = useRef<{ x: number; y: number }[]>([]);
  const isSubmittingRef = useRef<boolean>(false);
  const hasAutoSubmittedRef = useRef<boolean>(false);

  const syncHistoryMeta = useCallback(() => {
    setHistoryMeta({
      index: historyIndexRef.current,
      length: historyRef.current.length,
    });
  }, []);

  const pushSnapshot = useCallback(() => {
    const canvas = baseCanvasRef.current;
    const ctx = canvas?.getContext("2d", { willReadFrequently: true });
    if (!canvas || !ctx) return;

    const snap = ctx.getImageData(0, 0, canvasDim, canvasDim);
    const trimmed = historyRef.current.slice(0, historyIndexRef.current + 1);
    trimmed.push(snap);
    if (trimmed.length > MAX_HISTORY_STEPS) {
      trimmed.shift();
    }
    historyRef.current = trimmed;
    historyIndexRef.current = trimmed.length - 1;
    syncHistoryMeta();
  }, [canvasDim, syncHistoryMeta]);

  // Initialize transparent 512x512 (or 1024x1024 for 2x2 big space) canvas over wall surface
  useEffect(() => {
    const base = baseCanvasRef.current;
    const ctx = base?.getContext("2d", { willReadFrequently: true });
    if (!base || !ctx) return;

    ctx.clearRect(0, 0, canvasDim, canvasDim);

    const offscreen = document.createElement("canvas");
    offscreen.width = canvasDim;
    offscreen.height = canvasDim;
    strokeBufferRef.current = offscreen;

    const initialSnap = ctx.getImageData(0, 0, canvasDim, canvasDim);
    historyRef.current = [initialSnap];
    historyIndexRef.current = 0;
    syncHistoryMeta();
  }, [canvasDim, syncHistoryMeta]);

  const emitLivePreview = useCallback((force: boolean, includeActiveStroke: boolean) => {
    const fn = onLivePreviewRef.current;
    const base = baseCanvasRef.current;
    if (!fn || !base) return;
    const now = performance.now();
    if (!force && now - lastPreviewSentRef.current < 750) return;
    lastPreviewSentRef.current = now;

    if (!liveThumbRef.current) {
      const c = document.createElement("canvas");
      c.width = 192;
      c.height = 192;
      liveThumbRef.current = c;
    }
    const thumb = liveThumbRef.current;
    const tCtx = thumb.getContext("2d");
    if (!tCtx) return;

    tCtx.clearRect(0, 0, 192, 192);
    tCtx.drawImage(base, 0, 0, 192, 192);
    if (includeActiveStroke && previewCanvasRef.current) {
      tCtx.drawImage(previewCanvasRef.current, 0, 0, 192, 192);
    }
    fn(thumb.toDataURL("image/png"));
  }, []);

  const handleUndo = useCallback(() => {
    if (historyIndexRef.current <= 0) return;
    const canvas = baseCanvasRef.current;
    const ctx = canvas?.getContext("2d", { willReadFrequently: true });
    if (!canvas || !ctx) return;
    historyIndexRef.current -= 1;
    ctx.putImageData(historyRef.current[historyIndexRef.current], 0, 0);
    syncHistoryMeta();
    emitLivePreview(true, false);
  }, [emitLivePreview, syncHistoryMeta]);

  const handleRedo = useCallback(() => {
    if (historyIndexRef.current >= historyRef.current.length - 1) return;
    const canvas = baseCanvasRef.current;
    const ctx = canvas?.getContext("2d", { willReadFrequently: true });
    if (!canvas || !ctx) return;
    historyIndexRef.current += 1;
    ctx.putImageData(historyRef.current[historyIndexRef.current], 0, 0);
    syncHistoryMeta();
    emitLivePreview(true, false);
  }, [emitLivePreview, syncHistoryMeta]);

  const handleRequestCancel = useCallback(() => {
    if (submitting) return;
    if (historyIndexRef.current > 0 || caption.trim().length > 0) {
      setShowCancelConfirm(true);
      return;
    }
    void onCancel();
  }, [caption, onCancel, submitting]);

  const handleConfirmClear = useCallback(() => {
    const canvas = baseCanvasRef.current;
    const ctx = canvas?.getContext("2d", { willReadFrequently: true });
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvasDim, canvasDim);
    pushSnapshot();
    setShowClearConfirm(false);
    emitLivePreview(true, false);
  }, [canvasDim, emitLivePreview, pushSnapshot]);

  const executeSubmit = useCallback(async () => {
    if (isSubmittingRef.current) return;
    const canvas = baseCanvasRef.current;
    if (!canvas) return;

    isSubmittingRef.current = true;
    setSubmitting(true);
    setErrorInfo(null);

    try {
      const cleanTitle = caption.trim() || undefined;
      const res = await onSubmitDrawing(canvas.toDataURL("image/png"), cleanTitle);
      if (!res.ok) {
        const isExpired = res.code === "LOCK_EXPIRED";
        setErrorInfo({
          message: res.error ?? "ছবি জমা দেওয়া যায়নি, আবার চেষ্টা করো।",
          expired: isExpired,
        });
      }
    } finally {
      isSubmittingRef.current = false;
      setSubmitting(false);
    }
  }, [caption, onSubmitDrawing]);

  // 60-second countdown timer + auto-submit at 0
  useEffect(() => {
    const timer = window.setInterval(() => {
      setSecondsLeft((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (secondsLeft === 0 && !hasAutoSubmittedRef.current) {
      hasAutoSubmittedRef.current = true;
      void executeSubmit();
    }
  }, [secondsLeft, executeSubmit]);

  // Keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
        return;
      }
      if (showClearConfirm) {
        if (event.key === "Escape") setShowClearConfirm(false);
        return;
      }
      if (showCancelConfirm) {
        if (event.key === "Escape") setShowCancelConfirm(false);
        return;
      }

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) {
          handleRedo();
        } else {
          handleUndo();
        }
        return;
      }

      if (event.ctrlKey || event.metaKey || event.altKey) return;

      const key = event.key.toLowerCase();
      if (key === "b") setTool("brush");
      else if (key === "e") setTool("eraser");
      else if (key === "f") setTool("fill");
      else if (key === "l") setTool("line");
      else if (key === "r") setTool("rect");
      else if (key === "c") setTool("circle");
      else if (key === "t") setTool("text");
      else if (key === "[") {
        setBrushSize((s) => Math.max(2, s - 2));
        setEraserSize((s) => Math.max(2, s - 2));
      } else if (key === "]") {
        setBrushSize((s) => Math.min(40, s + 2));
        setEraserSize((s) => Math.min(40, s + 2));
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleRedo, handleUndo, showCancelConfirm, showClearConfirm]);

  const toCanvasCoords = (event: React.PointerEvent<HTMLCanvasElement>): { x: number; y: number } => {
    const canvas = previewCanvasRef.current ?? baseCanvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvasDim / Math.max(1, rect.width);
    const scaleY = canvasDim / Math.max(1, rect.height);
    return {
      x: Math.max(0, Math.min(canvasDim, (event.clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.min(canvasDim, (event.clientY - rect.top) * scaleY)),
    };
  };

  const clearPreview = () => {
    const preview = previewCanvasRef.current;
    const pCtx = preview?.getContext("2d");
    if (preview && pCtx) {
      pCtx.clearRect(0, 0, canvasDim, canvasDim);
    }
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    event.preventDefault();
    if (event.pointerType === "mouse" && event.button !== 0) return;

    // Palm rejection: ignore any second touch/pointer while a stroke is active
    if (activePointerIdRef.current !== null) {
      return;
    }

    activePointerIdRef.current = event.pointerId;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore unsupported capture
    }

    const pt = toCanvasCoords(event);
    startPointRef.current = pt;
    lastPointRef.current = pt;

    const base = baseCanvasRef.current;
    const baseCtx = base?.getContext("2d", { willReadFrequently: true });
    if (!base || !baseCtx) return;

    if (tool === "stamp") {
      baseCtx.save();
      baseCtx.globalAlpha = opacity;
      const px = Math.max(28, brushSize * 2.8);
      baseCtx.font = `${px}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
      baseCtx.textAlign = "center";
      baseCtx.textBaseline = "middle";
      baseCtx.fillText(activeStamp, pt.x, pt.y);
      baseCtx.restore();
      pushSnapshot();
      emitLivePreview(true, false);
      activePointerIdRef.current = null;
      return;
    }

    if (tool === "text") {
      setPendingTextCoord(pt);
      setTextInput("");
      activePointerIdRef.current = null;
      return;
    }

    if (tool === "fill") {
      const imgData = baseCtx.getImageData(0, 0, canvasDim, canvasDim);
      const changed = floodFillPixels(
        imgData.data,
        canvasDim,
        canvasDim,
        pt.x,
        pt.y,
        hexToRgba(color, opacity * 255),
      );
      if (changed) {
        baseCtx.putImageData(imgData, 0, 0);
        pushSnapshot();
        emitLivePreview(true, false);
      }
      activePointerIdRef.current = null;
      return;
    }

    if (tool === "brush" || tool === "eraser") {
      strokePointsRef.current = [pt];
      const strokeCanvas = strokeBufferRef.current;
      const sCtx = strokeCanvas?.getContext("2d");
      const pCtx = previewCanvasRef.current?.getContext("2d");
      if (!strokeCanvas || !sCtx || !pCtx) return;

      if (tool === "eraser") {
        preEraseSnapRef.current = baseCtx.getImageData(0, 0, canvasDim, canvasDim);
      } else {
        preEraseSnapRef.current = null;
      }

      sCtx.clearRect(0, 0, canvasDim, canvasDim);
      sCtx.strokeStyle = tool === "eraser" ? "#000000" : color;
      sCtx.fillStyle = tool === "eraser" ? "#000000" : color;
      sCtx.lineWidth = tool === "eraser" ? eraserSize : brushSize;
      sCtx.lineCap = "round";
      sCtx.lineJoin = "round";
      sCtx.beginPath();
      sCtx.arc(pt.x, pt.y, sCtx.lineWidth / 2, 0, Math.PI * 2);
      sCtx.fill();

      pCtx.clearRect(0, 0, canvasDim, canvasDim);
      if (tool === "eraser" && preEraseSnapRef.current) {
        baseCtx.putImageData(preEraseSnapRef.current, 0, 0);
        baseCtx.save();
        baseCtx.globalCompositeOperation = "destination-out";
        baseCtx.globalAlpha = 1;
        baseCtx.drawImage(strokeCanvas, 0, 0);
        baseCtx.restore();
      } else {
        pCtx.save();
        pCtx.globalAlpha = opacity;
        pCtx.drawImage(strokeCanvas, 0, 0);
        pCtx.restore();
      }
      emitLivePreview(false, true);
    }
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    event.preventDefault();
    if (activePointerIdRef.current !== event.pointerId) return;

    const pt = toCanvasCoords(event);
    const start = startPointRef.current ?? pt;

    if (tool === "brush" || tool === "eraser") {
      const pts = strokePointsRef.current;
      const prev = pts[pts.length - 1];
      if (prev && Math.hypot(pt.x - prev.x, pt.y - prev.y) < 1.2) return;
      pts.push(pt);

      const strokeCanvas = strokeBufferRef.current;
      const sCtx = strokeCanvas?.getContext("2d");
      const pCtx = previewCanvasRef.current?.getContext("2d");
      if (!strokeCanvas || !sCtx || !pCtx) return;

      // Smooth quadratic Bezier curve across collected points for natural freehand feel
      sCtx.clearRect(0, 0, canvasDim, canvasDim);
      sCtx.beginPath();
      if (pts.length === 1) {
        sCtx.arc(pts[0].x, pts[0].y, sCtx.lineWidth / 2, 0, Math.PI * 2);
        sCtx.fill();
      } else {
        sCtx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length - 1; i++) {
          const midX = (pts[i].x + pts[i + 1].x) / 2;
          const midY = (pts[i].y + pts[i + 1].y) / 2;
          sCtx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
        }
        const tail = pts[pts.length - 1];
        sCtx.lineTo(tail.x, tail.y);
        sCtx.stroke();
      }

      pCtx.clearRect(0, 0, canvasDim, canvasDim);
      if (tool === "eraser" && preEraseSnapRef.current) {
        const baseCtx = baseCanvasRef.current?.getContext("2d", { willReadFrequently: true });
        if (baseCtx) {
          baseCtx.putImageData(preEraseSnapRef.current, 0, 0);
          baseCtx.save();
          baseCtx.globalCompositeOperation = "destination-out";
          baseCtx.globalAlpha = 1;
          baseCtx.drawImage(strokeCanvas, 0, 0);
          baseCtx.restore();
        }
      } else {
        pCtx.save();
        pCtx.globalAlpha = opacity;
        pCtx.drawImage(strokeCanvas, 0, 0);
        pCtx.restore();
      }
      emitLivePreview(false, true);
    } else if (tool === "line" || tool === "rect" || tool === "circle" || tool === "triangle") {
      const pCtx = previewCanvasRef.current?.getContext("2d");
      if (pCtx) {
        pCtx.clearRect(0, 0, canvasDim, canvasDim);
        drawShapeOnContext(pCtx, tool, start.x, start.y, pt.x, pt.y, {
          color,
          lineWidth: brushSize,
          opacity,
          filled: shapeFilled,
        });
        emitLivePreview(false, true);
      }
    }

    lastPointRef.current = pt;
  };

  const handlePointerUpOrCancel = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (activePointerIdRef.current !== event.pointerId) return;

    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore
    }

    const pt = toCanvasCoords(event);
    const start = startPointRef.current ?? pt;
    const baseCtx = baseCanvasRef.current?.getContext("2d", { willReadFrequently: true });

    if (baseCtx && event.type === "pointercancel" && tool === "eraser" && preEraseSnapRef.current) {
      baseCtx.putImageData(preEraseSnapRef.current, 0, 0);
    }

    if (baseCtx && event.type !== "pointercancel") {
      if (tool === "brush" || tool === "eraser") {
        const strokeCanvas = strokeBufferRef.current;
        if (strokeCanvas) {
          if (tool === "eraser" && preEraseSnapRef.current) {
            baseCtx.putImageData(preEraseSnapRef.current, 0, 0);
          }
          baseCtx.save();
          if (tool === "eraser") {
            baseCtx.globalCompositeOperation = "destination-out";
            baseCtx.globalAlpha = 1;
          } else {
            baseCtx.globalAlpha = opacity;
          }
          baseCtx.drawImage(strokeCanvas, 0, 0);
          baseCtx.restore();
          pushSnapshot();
        }
      } else if (tool === "line" || tool === "rect" || tool === "circle" || tool === "triangle") {
        drawShapeOnContext(baseCtx, tool, start.x, start.y, pt.x, pt.y, {
          color,
          lineWidth: brushSize,
          opacity,
          filled: shapeFilled,
        });
        pushSnapshot();
      }
    }

    preEraseSnapRef.current = null;
    clearPreview();
    if (baseCtx && event.type !== "pointercancel") {
      emitLivePreview(true, false);
    }
    activePointerIdRef.current = null;
    startPointRef.current = null;
    lastPointRef.current = null;
    strokePointsRef.current = [];
  };

  const handleReclaim = async () => {
    setErrorInfo(null);
    const res = await onReclaimLock();
    if (!res.ok) {
      setErrorInfo({ message: res.error ?? "আবার লক নেওয়া যায়নি।" });
      return;
    }
    setSecondsLeft(STUDIO_DURATION_SECONDS);
    hasAutoSubmittedRef.current = false;
  };

  const isUrgent = secondsLeft <= 10;
  const mins = Math.floor(secondsLeft / 60);
  const secs = secondsLeft % 60;
  const formattedTime = `${mins}:${String(secs).padStart(2, "0")}`;
  const ringRadius = 18;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringProgress = ringCircumference * (1 - secondsLeft / STUDIO_DURATION_SECONDS);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="ছবি আঁকার স্টুডিও"
      data-testid="drawing-studio"
      className="fixed inset-0 z-50 flex flex-col bg-[#FFF7E8] text-[#1F2430]"
    >
      {/* Top Bar */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-[#1F2430] bg-[#FFFDF8] px-3 py-2 sm:px-5">
        <div className="flex items-center gap-2.5">
          <span className="rounded-xl border-2 border-[#1F2430] bg-[#FFC53D] px-2.5 py-1 font-mono text-xs font-bold shadow-[2px_2px_0_#1F2430]">
            টাইল ({x}, {y})
          </span>

          {/* 60-second Countdown Ring */}
          <div
            data-testid="studio-timer"
            data-urgent={isUrgent ? "true" : "false"}
            className={`flex items-center gap-1.5 rounded-full border-2 border-[#1F2430] px-2.5 py-0.5 ${
              isUrgent ? "animate-pulse bg-[#FEE2E2] text-[#DC2626]" : "bg-[#FFF7E8] text-[#1F2430]"
            }`}
          >
            <svg className="h-8 w-8 -rotate-90" viewBox="0 0 44 44" aria-hidden="true">
              <circle
                cx="22"
                cy="22"
                r={ringRadius}
                fill="none"
                stroke="rgba(31,36,48,0.15)"
                strokeWidth="4"
              />
              <circle
                cx="22"
                cy="22"
                r={ringRadius}
                fill="none"
                stroke={isUrgent ? "#DC2626" : "#0E9594"}
                strokeWidth="4"
                strokeLinecap="round"
                strokeDasharray={ringCircumference}
                strokeDashoffset={ringProgress}
              />
            </svg>
            <span className="min-w-[2.6rem] font-mono text-sm font-bold tabular-nums">
              {formattedTime}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleRequestCancel}
            disabled={submitting}
            className="wall-btn cursor-pointer bg-[#FFF7E8] px-3 py-1.5 text-xs font-bold text-[#1F2430] disabled:opacity-50 sm:text-sm"
          >
            বাতিল
          </button>
          <button
            type="button"
            onClick={() => void executeSubmit()}
            disabled={submitting}
            className="wall-btn cursor-pointer bg-[#FF6B4A] px-3.5 py-1.5 text-xs font-bold text-white hover:bg-[#f25d3b] disabled:opacity-60 sm:text-sm"
          >
            {submitting ? "বসানো হচ্ছে…" : "দেয়ালে বসাও"}
          </button>
        </div>
      </header>

      {errorInfo ? (
        <div
          role="alert"
          className="mx-auto mt-2 flex w-[min(94vw,540px)] flex-wrap items-center justify-between gap-2 rounded-2xl border-2 border-[#1F2430] bg-[#FEE2E2] px-4 py-2 text-xs font-semibold text-[#991B1B] shadow-[3px_3px_0_#1F2430]"
        >
          <span>{errorInfo.message}</span>
          {errorInfo.expired ? (
            <button
              type="button"
              onClick={() => void handleReclaim()}
              className="wall-btn cursor-pointer bg-[#FFC53D] px-3 py-1 text-xs font-bold text-[#1F2430]"
            >
              আবার লক নাও
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Main Workspace: Responsive Canvas + Controls */}
      <div className="flex min-h-0 flex-1 flex-col items-center justify-between gap-2 overflow-y-auto px-2 py-2 sm:px-4 sm:py-3">
        {/* Gentle community reminder strip inside Studio */}
        <p
          data-testid="studio-rules-banner"
          className="rounded-full border border-[#1F2430]/15 bg-[#FFC53D]/25 px-3 py-0.5 text-center text-[11px] font-semibold text-[#1F2430]/85"
        >
          🤝 মজার ও সুন্দর কিছু আঁকো — অশ্লীল, ঘৃণাত্মক বা ব্যক্তিগত তথ্য দিলে রিপোর্টে মুছে যাবে
        </p>

        {/* Canvas Zoom + Neighbor Wall Toggle */}
        <div className="flex flex-wrap items-center justify-center gap-2 text-xs font-bold">
          <span className="text-[#1F2430]/70">ক্যানভাস জুম:</span>
          {[1, 2, 3].map((z) => (
            <button
              key={z}
              type="button"
              onClick={() => {
                setCanvasZoom(z);
                if (z === 1) setCanvasPan({ x: 0, y: 0 });
              }}
              className={`cursor-pointer rounded-lg border-2 border-[#1F2430] px-2 py-0.5 ${
                canvasZoom === z ? "bg-[#0E9594] text-white" : "bg-[#FFFDF8] text-[#1F2430]"
              }`}
            >
              {z}x
            </button>
          ))}
          <button
            type="button"
            data-testid="toggle-neighbors-btn"
            aria-pressed={showNeighbors}
            onClick={() => setShowNeighbors((v) => !v)}
            className={`cursor-pointer rounded-lg border-2 border-[#1F2430] px-2.5 py-0.5 ${
              showNeighbors ? "bg-[#FFC53D] text-[#1F2430]" : "bg-[#FFFDF8] text-[#1F2430]/70"
            }`}
          >
            পাশের দেয়াল: {showNeighbors ? "চালু" : "বন্ধ"}
          </button>
          {canvasZoom > 1 ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label="বামে সরাও"
                onClick={() => setCanvasPan((p) => ({ ...p, x: Math.min(180, p.x + 48) }))}
                className="cursor-pointer rounded-lg border border-[#1F2430] bg-[#FFFDF8] px-1.5 py-0.5"
              >
                ←
              </button>
              <button
                type="button"
                aria-label="উপরে সরাও"
                onClick={() => setCanvasPan((p) => ({ ...p, y: Math.min(180, p.y + 48) }))}
                className="cursor-pointer rounded-lg border border-[#1F2430] bg-[#FFFDF8] px-1.5 py-0.5"
              >
                ↑
              </button>
              <button
                type="button"
                aria-label="নিচে সরাও"
                onClick={() => setCanvasPan((p) => ({ ...p, y: Math.max(-180, p.y - 48) }))}
                className="cursor-pointer rounded-lg border border-[#1F2430] bg-[#FFFDF8] px-1.5 py-0.5"
              >
                ↓
              </button>
              <button
                type="button"
                aria-label="ডানে সরাও"
                onClick={() => setCanvasPan((p) => ({ ...p, x: Math.max(-180, p.x - 48) }))}
                className="cursor-pointer rounded-lg border border-[#1F2430] bg-[#FFFDF8] px-1.5 py-0.5"
              >
                →
              </button>
            </div>
          ) : null}
        </div>

        {/* Connected flat wall surface: bigger roomy drawing square + live neighbor art flush around it */}
        {dailyPrompt ? (
          <div
            data-testid="studio-daily-prompt"
            className="rounded-full border border-[#1F2430]/25 bg-[#FFC53D]/70 px-3 py-0.5 text-[11px] font-bold text-[#1F2430]"
          >
            🎯 আজকের থিম: {dailyPrompt}
          </div>
        ) : null}
        <div
          style={getWallSurfaceStyle(wallTheme)}
          className="relative flex w-full max-w-4xl flex-1 min-h-[290px] items-center justify-center overflow-hidden rounded-2xl shadow-[inset_0_0_24px_rgba(31,36,48,0.08)] ring-1 ring-[#1F2430]/15"
        >
          <div className="relative flex h-[min(88vw,56dvh,512px)] w-[min(88vw,56dvh,512px)] items-center justify-center">
            <div
              style={{
                transform: `translate(${canvasPan.x}px, ${canvasPan.y}px) scale(${canvasZoom})`,
                transformOrigin: "center center",
              }}
              className="relative h-full w-full"
            >
              {/* Surrounding artists' drawings glued seamlessly around your spot */}
              {showNeighbors
                ? neighborTiles.map((nt) => {
                    const dx = nt.x - x;
                    const dy = nt.y - y;
                    if (dx === 0 && dy === 0) return null;
                    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) return null;
                    return (
                      <div
                        key={nt.id}
                        aria-hidden="true"
                        data-testid={`studio-neighbor-${nt.x}-${nt.y}`}
                        style={{
                          left: `${dx * 100}%`,
                          top: `${dy * 100}%`,
                          width: "100%",
                          height: "100%",
                        }}
                        className="pointer-events-none absolute select-none overflow-hidden"
                      >
                        {nt.status === "filled" && !nt.isHidden ? (
                          <img
                            src={nt.imageUrl}
                            alt=""
                            draggable={false}
                            className="block h-[calc(100%+1px)] w-[calc(100%+1px)] max-w-none object-cover opacity-90"
                          />
                        ) : nt.status === "locked" ? (
                          <div className="flex h-full w-full items-center justify-center bg-[#FFF3CC]/55 text-xs font-bold text-[#1F2430]/60">
                            কেউ আঁকছে…
                          </div>
                        ) : null}
                      </div>
                    );
                  })
                : null}

              {/* Subtle corner brackets marking your active drawing square */}
              <span aria-hidden="true" className="pointer-events-none absolute left-0 top-0 z-10 h-3.5 w-3.5 border-l-2 border-t-2 border-[#FF6B4A]/70" />
              <span aria-hidden="true" className="pointer-events-none absolute right-0 top-0 z-10 h-3.5 w-3.5 border-r-2 border-t-2 border-[#FF6B4A]/70" />
              <span aria-hidden="true" className="pointer-events-none absolute bottom-0 left-0 z-10 h-3.5 w-3.5 border-b-2 border-l-2 border-[#FF6B4A]/70" />
              <span aria-hidden="true" className="pointer-events-none absolute bottom-0 right-0 z-10 h-3.5 w-3.5 border-b-2 border-r-2 border-[#FF6B4A]/70" />

              <canvas
                ref={baseCanvasRef}
                width={canvasDim}
                height={canvasDim}
                data-testid="studio-canvas"
                className="relative z-[1] block h-full w-full"
              />
              <canvas
                ref={previewCanvasRef}
                width={canvasDim}
                height={canvasDim}
                data-testid="studio-preview-canvas"
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUpOrCancel}
                onPointerCancel={handlePointerUpOrCancel}
                onLostPointerCapture={handlePointerUpOrCancel}
                style={{ touchAction: "none" }}
                className="absolute inset-0 z-[2] h-full w-full cursor-crosshair select-none"
              />
            </div>
          </div>
        </div>

        {/* Bottom Tools & Palette Dock */}
        <div className="w-full max-w-3xl space-y-2 rounded-2xl border-2 border-[#1F2430] bg-[#FFFDF8] p-2.5 shadow-[4px_4px_0_#1F2430] sm:p-3">
          {/* Tools + History */}
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {TOOL_ITEMS.map((item) => {
                const active = tool === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`tool-${item.id}`}
                    aria-pressed={active}
                    onClick={() => setTool(item.id)}
                    className={`cursor-pointer rounded-xl border-2 border-[#1F2430] px-2.5 py-1 text-xs font-bold transition-transform active:translate-y-0.5 ${
                      active
                        ? "bg-[#FFC53D] text-[#1F2430] shadow-[2px_2px_0_#1F2430]"
                        : "bg-[#FFF7E8] text-[#1F2430] hover:bg-[#FFC53D]/35"
                    }`}
                  >
                    {item.label}
                    {item.keyHint ? (
                      <span className="ml-1 hidden opacity-60 sm:inline">[{item.keyHint}]</span>
                    ) : null}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleUndo}
                disabled={historyMeta.index <= 0}
                data-testid="studio-undo"
                className="cursor-pointer rounded-xl border-2 border-[#1F2430] bg-[#FFF7E8] px-2.5 py-1 text-xs font-bold disabled:opacity-40"
              >
                Undo
              </button>
              <button
                type="button"
                onClick={handleRedo}
                disabled={historyMeta.index >= historyMeta.length - 1}
                data-testid="studio-redo"
                className="cursor-pointer rounded-xl border-2 border-[#1F2430] bg-[#FFF7E8] px-2.5 py-1 text-xs font-bold disabled:opacity-40"
              >
                Redo
              </button>
              <button
                type="button"
                onClick={() => setShowClearConfirm(true)}
                data-testid="studio-clear"
                className="cursor-pointer rounded-xl border-2 border-[#1F2430] bg-[#FEE2E2] px-2.5 py-1 text-xs font-bold text-[#991B1B]"
              >
                Clear
              </button>
            </div>
          </div>

          {/* Sliders, Shape Toggle, Stamps & Caption */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-semibold">
            <div className="flex flex-wrap items-center gap-3">
              {tool === "eraser" ? (
                <label className="flex items-center gap-2">
                  <span>ইরেজার সাইজ: {eraserSize}px</span>
                  <input
                    type="range"
                    min={2}
                    max={40}
                    value={eraserSize}
                    onChange={(e) => setEraserSize(Number(e.target.value))}
                    aria-label="ইরেজার সাইজ"
                    className="accent-[#FF6B4A]"
                  />
                </label>
              ) : (
                <>
                  <label className="flex items-center gap-2">
                    <span>সাইজ: {brushSize}px</span>
                    <input
                      type="range"
                      min={2}
                      max={40}
                      value={brushSize}
                      onChange={(e) => setBrushSize(Number(e.target.value))}
                      aria-label="ব্রাশ সাইজ"
                      className="accent-[#FF6B4A]"
                    />
                  </label>
                  <label className="flex items-center gap-2">
                    <span>অপাসিটি: {Math.round(opacity * 100)}%</span>
                    <input
                      type="range"
                      min={0.1}
                      max={1}
                      step={0.05}
                      value={opacity}
                      onChange={(e) => setOpacity(Number(e.target.value))}
                      aria-label="অপাসিটি"
                      className="accent-[#0E9594]"
                    />
                  </label>
                </>
              )}

              {(tool === "rect" || tool === "circle" || tool === "triangle") ? (
                <button
                  type="button"
                  data-testid="shape-fill-toggle"
                  aria-pressed={shapeFilled}
                  onClick={() => setShapeFilled((v) => !v)}
                  className={`cursor-pointer rounded-xl border-2 border-[#1F2430] px-2.5 py-1 text-xs font-bold ${
                    shapeFilled ? "bg-[#0E9594] text-white" : "bg-[#FFF7E8] text-[#1F2430]"
                  }`}
                >
                  {shapeFilled ? "Filled" : "Outline"}
                </button>
              ) : null}
            </div>

            <input
              type="text"
              value={caption}
              maxLength={60}
              data-testid="studio-title-input"
              onChange={(e) => setCaption(e.target.value)}
              placeholder="ছবির ক্যাপশন লিখো (ঐচ্ছিক)…"
              aria-label="ছবির ক্যাপশন"
              className="w-full rounded-xl border-2 border-[#1F2430]/35 bg-[#FFF7E8] px-3 py-1 text-xs font-semibold text-[#1F2430] focus:border-[#0E9594] focus:outline-none sm:w-56"
            />
          </div>

          {tool === "stamp" ? (
            <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-[#1F2430]/15 bg-[#FFF7E8] px-2.5 py-1.5 text-xs font-bold">
              <span className="mr-1 text-[#1F2430]/75">স্টিকার বাছো:</span>
              {FUN_STAMPS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  data-testid={`stamp-${emoji}`}
                  onClick={() => setActiveStamp(emoji)}
                  className={`cursor-pointer rounded-lg px-2 py-0.5 text-base transition-transform ${
                    activeStamp === emoji ? "scale-110 bg-[#FFC53D] ring-2 ring-[#1F2430]" : "hover:bg-[#FFC53D]/35"
                  }`}
                >
                  {emoji}
                </button>
              ))}
              <span className="ml-auto text-[11px] text-[#0E9594]">এবার ক্যানভাসে ট্যাপ করো</span>
            </div>
          ) : null}

          {tool === "text" && !pendingTextCoord ? (
            <p className="rounded-xl border border-[#1F2430]/15 bg-[#E6F7F5] px-3 py-1 text-xs font-semibold text-[#0E9594]">
              ✍️ যেখানে বাংলা বা ইংরেজি লিখতে চাও, ক্যানভাসের সেই জায়গায় ক্লিক/ট্যাপ করো!
            </p>
          ) : null}

          {/* 12 Curated Colours + Full Picker */}
          <div className="flex flex-wrap items-center gap-1.5">
            {CURATED_COLORS.map((swatch) => {
              const selected = color.toLowerCase() === swatch.hex.toLowerCase();
              return (
                <button
                  key={swatch.hex}
                  type="button"
                  title={swatch.label}
                  aria-label={swatch.label}
                  aria-pressed={selected}
                  onClick={() => {
                    setColor(swatch.hex);
                    if (tool === "eraser") setTool("brush");
                  }}
                  style={{ backgroundColor: swatch.hex }}
                  className={`h-7 w-7 cursor-pointer rounded-lg border-2 border-[#1F2430] transition-transform ${
                    selected ? "scale-110 ring-2 ring-[#FF6B4A] ring-offset-1" : "hover:scale-105"
                  }`}
                />
              );
            })}
            <label className="ml-1 flex cursor-pointer items-center gap-1.5 rounded-xl border-2 border-[#1F2430] bg-[#FFF7E8] px-2 py-1 text-xs font-bold">
              <span>রঙ বাছো</span>
              <input
                type="color"
                aria-label="কাস্টম রঙ বাছো"
                value={color}
                onChange={(e) => {
                  setColor(e.target.value);
                  if (tool === "eraser") setTool("brush");
                }}
                className="h-5 w-6 cursor-pointer border-0 bg-transparent p-0"
              />
            </label>
          </div>
        </div>
      </div>

      {/* Inline Text Tool Prompt */}
      {pendingTextCoord ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F2430]/45 p-4" onClick={() => setPendingTextCoord(null)}>
          <form
            data-testid="studio-text-prompt"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              const clean = textInput.trim();
              const baseCtx = baseCanvasRef.current?.getContext("2d", { willReadFrequently: true });
              if (clean && baseCtx) {
                baseCtx.save();
                baseCtx.globalAlpha = opacity;
                baseCtx.fillStyle = color;
                const fontPx = Math.max(20, Math.min(72, brushSize * 2 + 12));
                baseCtx.font = `700 ${fontPx}px "Hind Siliguri", "Fredoka", sans-serif`;
                baseCtx.textAlign = "center";
                baseCtx.textBaseline = "middle";
                baseCtx.fillText(clean, pendingTextCoord.x, pendingTextCoord.y, canvasDim - 24);
                baseCtx.restore();
                pushSnapshot();
                emitLivePreview(true, false);
              }
              setPendingTextCoord(null);
              setTextInput("");
            }}
            className="w-full max-w-sm space-y-3 rounded-2xl border-2 border-[#1F2430] bg-[#FFFDF8] p-4 shadow-[6px_6px_0_#1F2430]"
          >
            <h3 className="font-heading text-base font-bold">ক্যানভাসে কী লিখবে?</h3>
            <input
              type="text"
              autoFocus
              maxLength={48}
              value={textInput}
              onChange={(e) => setTextInput(e.target.value)}
              placeholder="বাংলা বা ইংরেজিতে লিখো…"
              className="w-full rounded-xl border-2 border-[#1F2430] bg-[#FFF7E8] px-3 py-2 text-sm font-bold focus:outline-none focus:ring-2 focus:ring-[#0E9594]"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingTextCoord(null)}
                className="wall-btn cursor-pointer bg-[#FFF7E8] px-3 py-1.5 text-xs font-bold"
              >
                বাতিল
              </button>
              <button
                type="submit"
                disabled={!textInput.trim()}
                className="wall-btn cursor-pointer bg-[#0E9594] px-3.5 py-1.5 text-xs font-bold text-white disabled:opacity-50"
              >
                লেখা বসাও
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* Cancel Confirmation Dialog */}
      {showCancelConfirm ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F2430]/50 p-4">
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="cancel-confirm-title"
            data-testid="cancel-confirm-dialog"
            className="w-full max-w-xs rounded-2xl border-2 border-[#1F2430] bg-[#FFFDF8] p-4 shadow-[6px_6px_0_#1F2430]"
          >
            <h3 id="cancel-confirm-title" className="font-heading text-lg font-bold">
              আঁকা বাতিল করতে নিশ্চিত?
            </h3>
            <p className="mt-1 text-xs text-[#1F2430]/80">
              এখন বের হয়ে গেলে তোমার আঁকা ছবিটি হারিয়ে যাবে।
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowCancelConfirm(false)}
                className="wall-btn cursor-pointer bg-[#FFF7E8] px-3 py-1.5 text-xs font-bold"
              >
                না, আঁকতে থাকো
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowCancelConfirm(false);
                  void onCancel();
                }}
                data-testid="confirm-cancel-btn"
                className="wall-btn cursor-pointer bg-[#FF6B4A] px-3 py-1.5 text-xs font-bold text-white"
              >
                হ্যাঁ, বাতিল করো
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Clear Confirmation Dialog */}
      {showClearConfirm ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F2430]/50 p-4">
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="clear-confirm-title"
            className="w-full max-w-xs rounded-2xl border-2 border-[#1F2430] bg-[#FFFDF8] p-4 shadow-[6px_6px_0_#1F2430]"
          >
            <h3 id="clear-confirm-title" className="font-heading text-lg font-bold">
              সব মুছে ফেলবে?
            </h3>
            <p className="mt-1 text-xs text-[#1F2430]/80">
              ক্যানভাস সাদা হয়ে যাবে (তবে Undo দিয়ে ফেরত আনতে পারবে)।
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowClearConfirm(false)}
                className="wall-btn cursor-pointer bg-[#FFF7E8] px-3 py-1.5 text-xs font-bold"
              >
                না
              </button>
              <button
                type="button"
                onClick={handleConfirmClear}
                data-testid="confirm-clear-btn"
                className="wall-btn cursor-pointer bg-[#FF6B4A] px-3 py-1.5 text-xs font-bold text-white"
              >
                হ্যাঁ, মুছে দাও
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
