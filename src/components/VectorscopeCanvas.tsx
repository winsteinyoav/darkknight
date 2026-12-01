import React, { useEffect, useRef, useState } from "react";
import type { HistogramData } from "../engine/colorPipeline";
import { computePhysicalCanvasSize, getEffectiveDpr } from "../engine/hidpi";
import * as histogramChannel from "../store/histogramChannel";

export type SkinToneStatus = "none" | "aligned" | "green-cast" | "magenta-cast";
export interface SkinToneHint { status: SkinToneStatus; message: string; meanDeg: number | null; coveragePct: number; }
export interface VectorscopeSample { cb2: number; cr2: number; r: number; g: number; b: number; }
export interface VectorscopeAnalysis { samples: VectorscopeSample[]; skinHint: SkinToneHint; }

const BT709_TARGETS_75 = [
  { label: "R", cb: -0.114572 * 0.75, cr: 0.5 * 0.75, color: "#ef5350" },
  { label: "Mg", cb: 0.385428 * 0.75, cr: 0.454153 * 0.75, color: "#e066c4" },
  { label: "B", cb: 0.5 * 0.75, cr: -0.045847 * 0.75, color: "#5c9cff" },
  { label: "Cy", cb: 0.114572 * 0.75, cr: -0.5 * 0.75, color: "#4dd0e1" },
  { label: "G", cb: -0.385428 * 0.75, cr: -0.454153 * 0.75, color: "#66bb6a" },
  { label: "Yl", cb: -0.5 * 0.75, cr: 0.045847 * 0.75, color: "#ffd54f" },
] as const;

const SKIN_I_LINE_DEG = 123;
const DEFAULT_W = 256;
const DEFAULT_H = 172;
const EMPTY_HINT: SkinToneHint = { status: "none", message: "No skin tones detected", meanDeg: null, coveragePct: 0 };

type PixelBuf = Uint8Array | Uint8ClampedArray;
type FrameLike = PixelBuf | { rgba?: PixelBuf; pixels?: PixelBuf; data?: PixelBuf } | null | undefined;
type OptionalChannel = {
  subscribeVectorscope?: (l: () => void) => () => void;
  subscribeVectorscopeFrame?: (l: () => void) => () => void;
  subscribeReadbackFrame?: (l: () => void) => () => void;
  getLatestScopeReadbackFrame?: () => FrameLike;
  getLatestReadbackFrame?: () => FrameLike;
  getCurrentReadbackFrame?: () => FrameLike;
};

function readChannelFramePixels(): PixelBuf | null {
  const ch = histogramChannel as unknown as OptionalChannel;
  const getter = ch.getLatestScopeReadbackFrame ?? ch.getLatestReadbackFrame ?? ch.getCurrentReadbackFrame;
  if (typeof getter !== "function") return null;
  try {
    const frame = getter();
    if (!frame) return null;
    const buf = frame instanceof Uint8Array || frame instanceof Uint8ClampedArray ? frame : (frame.rgba ?? frame.pixels ?? frame.data);
    return buf && buf.length >= 4 ? buf : null;
  } catch { return null; }
}

export function analyzeVectorscopePixels(rgba: PixelBuf): VectorscopeAnalysis {
  const totalPixels = Math.floor(rgba.length / 4);
  if (totalPixels <= 0) return { samples: [], skinHint: EMPTY_HINT };
  const stridePx = Math.max(1, Math.floor(totalPixels / 4800));
  const samples: VectorscopeSample[] = [];
  let visited = 0, skinCount = 0, skinDegSum = 0;

  for (let p = 0; p < totalPixels; p += stridePx) {
    const idx = p << 2;
    const r = rgba[idx] / 255, g = rgba[idx + 1] / 255, b = rgba[idx + 2] / 255;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const cb = -0.114572 * r - 0.385428 * g + 0.5 * b;
    const cr = 0.5 * r - 0.454153 * g - 0.045847 * b;
    const cb2 = cb * 2, cr2 = cr * 2;
    visited++;
    samples.push({ cb2, cr2, r: rgba[idx], g: rgba[idx + 1], b: rgba[idx + 2] });
    if (y >= 0.15 && y <= 0.85) {
      const chroma = Math.hypot(cb2, cr2);
      if (chroma >= 0.08 && chroma <= 0.55) {
        const deg = ((Math.atan2(cr, cb) * 180) / Math.PI + 360) % 360;
        if (deg >= 95 && deg <= 150) { skinCount++; skinDegSum += deg; }
      }
    }
  }
  const coverage = visited > 0 ? skinCount / visited : 0;
  const coveragePct = Math.round(coverage * 100);
  if (coverage < 0.02 || skinCount === 0) return { samples, skinHint: { ...EMPTY_HINT, coveragePct } };
  const meanDeg = skinDegSum / skinCount;
  if (Math.abs(meanDeg - SKIN_I_LINE_DEG) <= 7) return { samples, skinHint: { status: "aligned", message: "Skin tones aligned on I-line", meanDeg, coveragePct } };
  if (meanDeg > 130) return { samples, skinHint: { status: "green-cast", message: "Skin tones lean green — try +Tint", meanDeg, coveragePct } };
  return { samples, skinHint: { status: "magenta-cast", message: "Skin tones lean magenta — try -Tint", meanDeg, coveragePct } };
}

function buildFallbackPixels(data: HistogramData | null, scratchRef: React.MutableRefObject<HTMLCanvasElement | null>): PixelBuf | null {
  if (typeof document !== "undefined") {
    const stage = document.querySelector<HTMLCanvasElement>('[data-testid="develop-canvas"]');
    if (stage && stage.width > 0 && stage.height > 0) {
      try {
        if (!scratchRef.current) scratchRef.current = Object.assign(document.createElement("canvas"), { width: 64, height: 48 });
        const ctx = scratchRef.current.getContext("2d", { willReadFrequently: true });
        if (ctx) {
          ctx.clearRect(0, 0, 64, 48); ctx.drawImage(stage, 0, 0, 64, 48);
          const img = ctx.getImageData(0, 0, 64, 48).data;
          for (let i = 3; i < img.length; i += 16) if (img[i] > 0) return img;
        }
      } catch { /* ignore headless/jsdom canvas limitations */ }
    }
  }
  if (!data || data.pixelCount <= 0) return null;
  const count = 256, rgba = new Uint8Array(count * 4);
  const quant = (bins: Uint32Array): Uint8Array => {
    const out = new Uint8Array(count);
    let total = 0;
    for (let i = 0; i < 256; i++) total += bins[i];
    if (total === 0) return out;
    for (let q = 0, acc = 0, bin = 0; q < count; q++) {
      const target = ((q + 0.5) / count) * total;
      while (bin < 255 && acc + bins[bin] < target) { acc += bins[bin]; bin++; }
      out[q] = bin;
    }
    return out;
  };
  const rq = quant(data.r), gq = quant(data.g), bq = quant(data.b);
  for (let i = 0; i < count; i++) {
    const o = i << 2;
    rgba[o] = rq[i]; rgba[o + 1] = gq[i]; rgba[o + 2] = bq[i]; rgba[o + 3] = 255;
  }
  return rgba;
}

export interface VectorscopeCanvasProps { data?: HistogramData | null; pixels?: PixelBuf | null; }

export const VectorscopeCanvas: React.FC<VectorscopeCanvasProps> = ({ data, pixels }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const scratchRef = useRef<HTMLCanvasElement | null>(null);
  const dpr = getEffectiveDpr();
  const [frameTick, setFrameTick] = useState(0);
  const [cssSize, setCssSize] = useState({ width: DEFAULT_W, height: DEFAULT_H });
  const [skinHint, setSkinHint] = useState<SkinToneHint>(EMPTY_HINT);

  useEffect(() => {
    const ch = histogramChannel as unknown as OptionalChannel;
    const bump = () => setFrameTick((t) => (t + 1) & 0x7fffffff);
    const unsubs: Array<() => void> = [histogramChannel.subscribeHistogram(bump)];
    if (typeof ch.subscribeVectorscope === "function") unsubs.push(ch.subscribeVectorscope(bump));
    else if (typeof ch.subscribeVectorscopeFrame === "function") unsubs.push(ch.subscribeVectorscopeFrame(bump));
    else if (typeof ch.subscribeReadbackFrame === "function") unsubs.push(ch.subscribeReadbackFrame(bump));
    return () => { for (const unsub of unsubs) unsub(); };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const sync = () => {
      const rect = typeof canvas.getBoundingClientRect === "function" ? canvas.getBoundingClientRect() : null;
      const nextW = rect && rect.width > 0 ? Math.round(rect.width) : DEFAULT_W;
      const nextH = rect && rect.height > 0 ? Math.round(rect.height) : DEFAULT_H;
      setCssSize((p) => (p.width === nextW && p.height === nextH ? p : { width: nextW, height: nextH }));
    };
    sync();
    if (typeof ResizeObserver !== "undefined") {
      const obs = new ResizeObserver(sync); obs.observe(canvas); return () => obs.disconnect();
    }
    return undefined;
  }, []);

  const physSize = computePhysicalCanvasSize(cssSize.width, cssSize.height, dpr);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const { width: cssW, height: cssH } = cssSize;
    const { width: physW, height: physH } = computePhysicalCanvasSize(cssW, cssH, dpr);
    if (canvas.width !== physW || canvas.height !== physH) { canvas.width = physW; canvas.height = physH; }
    if (typeof ctx.setTransform === "function") ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const cx = cssW / 2, cy = cssH / 2, radius = Math.max(24, Math.min(cx, cy) - 14);
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#141414"; ctx.fillRect(0, 0, cssW, cssH);

    // 100% & 75% Rec.709 saturation rings + Cb/Cr axes
    ctx.strokeStyle = "#343434"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(cx, cy, radius, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
    ctx.beginPath(); ctx.arc(cx, cy, radius * 0.75, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.1)";
    ctx.beginPath(); ctx.moveTo(cx - radius, cy); ctx.lineTo(cx + radius, cy); ctx.moveTo(cx, cy - radius); ctx.lineTo(cx, cy + radius); ctx.stroke();

    // 123° Skin-Tone I-Line + 6 Rec.709 75% target boxes (R, Mg, B, Cy, G, Yl)
    const iRad = (SKIN_I_LINE_DEG * Math.PI) / 180;
    ctx.strokeStyle = "#e5a657"; ctx.lineWidth = 1.25;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(iRad) * radius, cy - Math.sin(iRad) * radius); ctx.stroke();
    ctx.font = "600 8.5px Inter, system-ui, sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    for (const t of BT709_TARGETS_75) {
      const tx = cx + t.cb * 2 * radius, ty = cy - t.cr * 2 * radius;
      ctx.strokeStyle = t.color; ctx.lineWidth = 1; ctx.strokeRect(tx - 4.5, ty - 4.5, 9, 9);
      ctx.fillStyle = t.color; ctx.fillText(t.label, tx + (tx >= cx ? 11 : -11), ty);
    }

    const activePixels = pixels ?? readChannelFramePixels() ?? buildFallbackPixels(data ?? null, scratchRef);
    const analysis = activePixels ? analyzeVectorscopePixels(activePixels) : { samples: [], skinHint: EMPTY_HINT };
    for (const s of analysis.samples) {
      ctx.fillStyle = `rgba(${s.r}, ${s.g}, ${s.b}, 0.58)`;
      ctx.fillRect(cx + s.cb2 * radius - 0.75, cy - s.cr2 * radius - 0.75, 1.5, 1.5);
    }
    setSkinHint((prev) => (prev.status === analysis.skinHint.status && prev.message === analysis.skinHint.message ? prev : analysis.skinHint));
  }, [data, pixels, frameTick, cssSize, dpr]);

  return (
    <div className="vectorscope-wrapper">
      <canvas ref={canvasRef} data-testid="vectorscope-canvas" data-dpr={String(dpr)} width={physSize.width} height={physSize.height} className="vectorscope-canvas" aria-label="Broadcast BT.709 Vectorscope with 123 degree skin-tone I-line" />
      <div data-testid="vectorscope-skin-hint" data-skin-status={skinHint.status} className={`vectorscope-skin-hint is-${skinHint.status}`} role="status">
        <span className="vectorscope-skin-dot" aria-hidden="true" />
        <span className="vectorscope-skin-text">{skinHint.message}</span>
        <span className="vectorscope-iline-badge tabular-nums">I · 123°</span>
      </div>
    </div>
  );
};
