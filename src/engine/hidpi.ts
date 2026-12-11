/**
 * HiDPI (`devicePixelRatio`) & Idle Prefetch Utilities (Deepening Sprint D3 / ARCH-024 / v0.87.0)
 * Caps effective DPR at 3x to match high-density Android OLED & Retina screens without OS upscaling.
 */

import { isMobileMemoryConstrained } from "./deviceProfile";

export const MAX_EFFECTIVE_DPR = 3;
export const MOBILE_FIT_MAX_DPR = 2;
export const BASE_UPLOAD_MAX_DIM = 1600;
export const MAX_HIDPI_UPLOAD_DIM = 3200;
export const MOBILE_MAX_UPLOAD_DIM = 1600;
export const FULL_RES_MOBILE_UPLOAD_DIM = 4096;
export const FULL_RES_DESKTOP_UPLOAD_DIM = 8192;

export interface PhysicalCanvasSize { width: number; height: number; }
export interface True1to1CssSize { cssWidth: number; cssHeight: number; }

function sanitizeDpr(dpr: number): number {
  return Number.isFinite(dpr) && dpr > 0
    ? Math.min(MAX_EFFECTIVE_DPR, Math.max(1, dpr))
    : 1;
}

export function getEffectiveDpr(): number {
  const raw =
    typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio)
      ? window.devicePixelRatio
      : 1;
  return Math.min(MAX_EFFECTIVE_DPR, Math.max(1, raw));
}

/**
 * Effective DPR for Fit-view canvases: caps mobile Fit view at 2x (cutting fragment shader
 * pixel work by 2.25x on 3x OLED phones) while keeping Desktop & 1:1 native zoom at up to 3x.
 */
export function getFitEffectiveDpr(isMobile = isMobileMemoryConstrained()): number {
  const dpr = getEffectiveDpr();
  return isMobile ? Math.min(MOBILE_FIT_MAX_DPR, dpr) : dpr;
}

export function computePhysicalCanvasSize(
  cssW: number,
  cssH: number,
  dpr: number
): PhysicalCanvasSize {
  const safeDpr = sanitizeDpr(dpr);
  const safeW = Number.isFinite(cssW) && cssW > 0 ? cssW : 1;
  const safeH = Number.isFinite(cssH) && cssH > 0 ? cssH : 1;
  return {
    width: Math.max(1, Math.round(safeW * safeDpr)),
    height: Math.max(1, Math.round(safeH * safeDpr)),
  };
}

export function computeHiDpiUploadMaxDim(
  dpr: number,
  isMobile = isMobileMemoryConstrained()
): number {
  const safeDpr = sanitizeDpr(dpr);
  const cap = isMobile ? MOBILE_MAX_UPLOAD_DIM : MAX_HIDPI_UPLOAD_DIM;
  return Math.min(cap, Math.round(BASE_UPLOAD_MAX_DIM * safeDpr));
}

/**
 * Full-quality WebGL upload ceiling used when the user zooms in to inspect fine patterns.
 * Uses 4096px on mobile (~11–16 MP, safe inside Safari WebKit VRAM) and 8192px on desktop
 * (clamped automatically against `gl.MAX_TEXTURE_SIZE` inside `DevelopRenderer`).
 */
export function computeFullResUploadMaxDim(
  isMobile = isMobileMemoryConstrained()
): number {
  return isMobile ? FULL_RES_MOBILE_UPLOAD_DIM : FULL_RES_DESKTOP_UPLOAD_DIM;
}

export function computeTrue1to1CssSize(
  imgW: number,
  imgH: number,
  dpr: number
): True1to1CssSize {
  const safeDpr = sanitizeDpr(dpr);
  const safeW = Number.isFinite(imgW) && imgW > 0 ? imgW : 1;
  const safeH = Number.isFinite(imgH) && imgH > 0 ? imgH : 1;
  return { cssWidth: safeW / safeDpr, cssHeight: safeH / safeDpr };
}

export function computeHiDpiBackingSize(
  outW: number,
  outH: number,
  cssW: number,
  cssH: number,
  dpr: number,
  maxDimOverride?: number
): PhysicalCanvasSize {
  const safeOutW = Math.max(1, Math.round(Number.isFinite(outW) && outW > 0 ? outW : 1));
  const safeOutH = Math.max(1, Math.round(Number.isFinite(outH) && outH > 0 ? outH : 1));
  const safeDpr = sanitizeDpr(dpr);
  if (safeDpr <= 1) return { width: safeOutW, height: safeOutH };

  const maxDim =
    typeof maxDimOverride === "number" && Number.isFinite(maxDimOverride) && maxDimOverride > 0
      ? Math.round(maxDimOverride)
      : computeHiDpiUploadMaxDim(safeDpr);
  let targetW = safeOutW;
  let targetH = safeOutH;

  if (Number.isFinite(cssW) && cssW > 0 && Number.isFinite(cssH) && cssH > 0) {
    const scaleUp = Math.max(
      1,
      Math.round(cssW * safeDpr) / safeOutW,
      Math.round(cssH * safeDpr) / safeOutH
    );
    targetW = Math.round(safeOutW * scaleUp);
    targetH = Math.round(safeOutH * scaleUp);
  } else {
    targetW = Math.round(safeOutW * safeDpr);
    targetH = Math.round(safeOutH * safeDpr);
  }

  const maxSide = Math.max(targetW, targetH);
  if (maxSide > maxDim) {
    const clampScale = maxDim / maxSide;
    targetW = Math.max(1, Math.round(targetW * clampScale));
    targetH = Math.max(1, Math.round(targetH * clampScale));
  }
  return { width: Math.max(1, targetW), height: Math.max(1, targetH) };
}

export function scheduleCancellableIdle(
  callback: () => void,
  fallbackDelayMs = 80
): () => void {
  if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(() => callback(), {
      timeout: Math.max(fallbackDelayMs, 250),
    });
    return () => {
      if (typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(id);
      }
    };
  }
  const timer = setTimeout(callback, fallbackDelayMs);
  return () => clearTimeout(timer);
}
