import { useSyncExternalStore } from "react";
import { HistogramData } from "../engine/colorPipeline";
import {
  VectorscopeData,
  computeVectorscopeData,
} from "../engine/vectorscopeMath";

export interface HistogramChannelState {
  histogram: HistogramData | null;
  sourceHistogram: HistogramData | null;
}

export interface ScopeReadbackFrame {
  rgba: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

export interface CursorRgbSample {
  rPct: number;
  gPct: number;
  bPct: number;
  lStar: number;
}

type Listener = () => void;

let currentState: HistogramChannelState = {
  histogram: null,
  sourceHistogram: null,
};

let currentCursorRgb: CursorRgbSample | null = null;
let latestScopeFrame: ScopeReadbackFrame | null = null;
let latestScopeFrameVersion = 0;
let cachedVectorscope: VectorscopeData | null = null;
let cachedVectorscopeVersion = -1;

const histogramListeners = new Set<Listener>();
const sourceHistogramListeners = new Set<Listener>();
const cursorRgbListeners = new Set<Listener>();
const vectorscopeListeners = new Set<Listener>();
const anyListeners = new Set<Listener>();

function emit(set: Set<Listener>): void {
  for (const listener of set) {
    listener();
  }
}

function srgbChannelToLinear(c: number): number {
  const clamped = Number.isFinite(c) ? Math.max(0, Math.min(1, c)) : 0;
  return clamped <= 0.04045
    ? clamped / 12.92
    : Math.pow((clamped + 0.055) / 1.055, 2.4);
}

/**
 * Computes perceptual CIE 1976 L* (0..100) from normalized sRGB [0..1]
 * via linear Rec.709 luminance Y = 0.2126 R + 0.7152 G + 0.0722 B.
 */
export function computeCieLStar(r01: number, g01: number, b01: number): number {
  const y =
    0.2126 * srgbChannelToLinear(r01) +
    0.7152 * srgbChannelToLinear(g01) +
    0.0722 * srgbChannelToLinear(b01);
  const lStar = y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y;
  return Math.max(0, Math.min(100, lStar));
}

export function publishHistogram(data: HistogramData | null): void {
  if (currentState.histogram === data) return;
  currentState = {
    ...currentState,
    histogram: data,
  };
  emit(histogramListeners);
  emit(anyListeners);
}

export function publishSourceHistogram(data: HistogramData | null): void {
  if (currentState.sourceHistogram === data) return;
  currentState = {
    ...currentState,
    sourceHistogram: data,
  };
  emit(sourceHistogramListeners);
  emit(anyListeners);
}

export function publishCursorRgb(sample: CursorRgbSample | null): void {
  if (currentCursorRgb === null && sample === null) return;
  if (
    currentCursorRgb !== null &&
    sample !== null &&
    currentCursorRgb.rPct === sample.rPct &&
    currentCursorRgb.gPct === sample.gPct &&
    currentCursorRgb.bPct === sample.bPct &&
    currentCursorRgb.lStar === sample.lStar
  ) {
    return;
  }
  currentCursorRgb = sample;
  emit(cursorRgbListeners);
}

export function getHistogramSnapshot(): HistogramChannelState {
  return currentState;
}

export function getCurrentHistogram(): HistogramData | null {
  return currentState.histogram;
}

export function getCurrentSourceHistogram(): HistogramData | null {
  return currentState.sourceHistogram;
}

export function getCurrentCursorRgb(): CursorRgbSample | null {
  return currentCursorRgb;
}

export function subscribeHistogram(listener: Listener): () => void {
  histogramListeners.add(listener);
  return () => {
    histogramListeners.delete(listener);
  };
}

export function subscribeSourceHistogram(listener: Listener): () => void {
  sourceHistogramListeners.add(listener);
  return () => {
    sourceHistogramListeners.delete(listener);
  };
}

export function subscribeCursorRgb(listener: Listener): () => void {
  cursorRgbListeners.add(listener);
  return () => {
    cursorRgbListeners.delete(listener);
  };
}

export function subscribeHistogramChannel(listener: Listener): () => void {
  anyListeners.add(listener);
  return () => {
    anyListeners.delete(listener);
  };
}

export function useHistogramData(): HistogramData | null {
  return useSyncExternalStore(
    subscribeHistogram,
    getCurrentHistogram,
    getCurrentHistogram
  );
}

export function useSourceHistogramData(): HistogramData | null {
  return useSyncExternalStore(
    subscribeSourceHistogram,
    getCurrentSourceHistogram,
    getCurrentSourceHistogram
  );
}

export function useCursorRgb(): CursorRgbSample | null {
  return useSyncExternalStore(
    subscribeCursorRgb,
    getCurrentCursorRgb,
    getCurrentCursorRgb
  );
}

export function publishScopeReadbackFrame(
  rgba: Uint8Array | Uint8ClampedArray | null,
  width = 0,
  height = 0
): void {
  if (!rgba || width <= 0 || height <= 0) {
    if (latestScopeFrame === null && cachedVectorscope === null) return;
    latestScopeFrame = null;
    latestScopeFrameVersion += 1;
    cachedVectorscope = null;
    cachedVectorscopeVersion = latestScopeFrameVersion;
    if (vectorscopeListeners.size > 0) emit(vectorscopeListeners);
    return;
  }
  latestScopeFrame = { rgba, width, height };
  latestScopeFrameVersion += 1;
  if (vectorscopeListeners.size > 0) {
    cachedVectorscope = computeVectorscopeData(rgba, width, height);
    cachedVectorscopeVersion = latestScopeFrameVersion;
    emit(vectorscopeListeners);
  }
}

export function publishVectorscope(data: VectorscopeData | null): void {
  if (cachedVectorscope === data && cachedVectorscopeVersion === latestScopeFrameVersion) {
    return;
  }
  if (data === null) latestScopeFrame = null;
  latestScopeFrameVersion += 1;
  cachedVectorscope = data;
  cachedVectorscopeVersion = latestScopeFrameVersion;
  emit(vectorscopeListeners);
}

export function getLatestScopeReadbackFrame(): ScopeReadbackFrame | null {
  return latestScopeFrame;
}

export function getCurrentVectorscope(): VectorscopeData | null {
  if (cachedVectorscopeVersion === latestScopeFrameVersion) {
    return cachedVectorscope;
  }
  if (!latestScopeFrame) {
    cachedVectorscope = null;
    cachedVectorscopeVersion = latestScopeFrameVersion;
    return null;
  }
  cachedVectorscope = computeVectorscopeData(
    latestScopeFrame.rgba,
    latestScopeFrame.width,
    latestScopeFrame.height
  );
  cachedVectorscopeVersion = latestScopeFrameVersion;
  return cachedVectorscope;
}

export function subscribeVectorscope(listener: Listener): () => void {
  vectorscopeListeners.add(listener);
  return () => {
    vectorscopeListeners.delete(listener);
  };
}

export function useVectorscopeData(): VectorscopeData | null {
  return useSyncExternalStore(
    subscribeVectorscope,
    getCurrentVectorscope,
    getCurrentVectorscope
  );
}

export function resetHistogramChannel(): void {
  const hadHistogram = currentState.histogram !== null;
  const hadSource = currentState.sourceHistogram !== null;
  const hadCursor = currentCursorRgb !== null;
  const hadScope = latestScopeFrame !== null || cachedVectorscope !== null;
  if (!hadHistogram && !hadSource && !hadCursor && !hadScope) return;
  if (hadHistogram || hadSource) {
    currentState = {
      histogram: null,
      sourceHistogram: null,
    };
  }
  currentCursorRgb = null;
  latestScopeFrame = null;
  latestScopeFrameVersion += 1;
  cachedVectorscope = null;
  cachedVectorscopeVersion = latestScopeFrameVersion;
  if (hadHistogram) emit(histogramListeners);
  if (hadSource) emit(sourceHistogramListeners);
  if (hadCursor) emit(cursorRgbListeners);
  if (hadScope) emit(vectorscopeListeners);
  if (hadHistogram || hadSource) emit(anyListeners);
}
