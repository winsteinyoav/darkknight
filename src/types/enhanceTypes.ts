/**
 * Sprint 10 — Standalone Types for AI Super Resolution (2× / 4×) & Multi-Scale Night Denoise.
 *
 * Matches `docs/sprints/sprint-10.md` Section 3 verbatim while remaining 100% isolated
 * from Sprint 1–9 type files for zero-conflict parallel branch integration.
 */

import type { PhotoRecord } from "./photo";

export type SuperResScale = 2 | 4;

export type SuperResEngineUsed = "edge-ibp" | "onnx";

export interface SuperResolutionOptions {
  /** Upscaling factor: 2 (4× pixel count) or 4 (16× pixel count). */
  scale: SuperResScale;
  /** Pre-upscale noise cleanup strength in [0, 100] (default 25). */
  denoiseStrength: number;
  /** Halo-free Sobel edge-guided detail synthesis in [0, 100] (default 55). */
  sharpenStrength: number;
  /** Optional local Real-ESRGAN / SwinIR `.onnx` model path or file name. */
  onnxModelPath?: string | null;
}

/** Convenience alias matching Branch C specs. */
export type SuperResOptions = SuperResolutionOptions;

export interface SuperResolutionResult {
  /** Newly created high-resolution photo persisted in the catalog. */
  photo: PhotoRecord;
  sourcePhotoId: string;
  scale: SuperResScale;
  engineUsed: SuperResEngineUsed;
  durationMs: number;
}

/** Convenience alias matching Branch C specs. */
export type SuperResResult = SuperResolutionResult;

/** Raw RGBA pixel output produced by the pure-TS Super Resolution engine. */
export interface SuperResPixelResult {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  scale: SuperResScale;
  engineUsed: SuperResEngineUsed;
  durationMs: number;
  onnxNotice: string | null;
}

/** Parsed header metadata & validation status for user-supplied `.onnx` models. */
export interface OnnxModelInfo {
  valid: boolean;
  fileName: string;
  byteLength: number;
  irVersion: number | null;
  producerName: string | null;
  producerVersion: string | null;
  domain: string | null;
  graphName: string | null;
  engineLabel: string;
  notice: string;
  error: string | null;
}

/** Multi-scale Night Denoise fields added to EditSettings in Sprint 10. */
export interface NightDenoiseSlice {
  nrLuminance: number;
  nrColor: number;
  /** Edge & star preservation in [0, 100], default 50. */
  nrDetail: number;
  /** Wide-radius night chroma smoothing in [0, 100], default 50. */
  nrSmoothness: number;
  /** Engages 2-pass multi-scale NLM pyramid, default false. */
  nrNightMode: boolean;
}

export type NightDenoisePatch = Partial<NightDenoiseSlice>;

export type NightDenoiseSliderKey = "nrDetail" | "nrSmoothness";

export interface NightDenoiseSliderSpec {
  key: NightDenoiseSliderKey;
  label: string;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  hint: string;
  trackClass: string;
}

export const DEFAULT_SUPER_RES_OPTIONS: Readonly<SuperResolutionOptions> =
  Object.freeze({
    scale: 2,
    denoiseStrength: 25,
    sharpenStrength: 55,
    onnxModelPath: null,
  });

export const DEFAULT_NIGHT_DENOISE_SLICE: Readonly<NightDenoiseSlice> =
  Object.freeze({
    nrLuminance: 0,
    nrColor: 0,
    nrDetail: 50,
    nrSmoothness: 50,
    nrNightMode: false,
  });

/**
 * One-click Night Denoise preset values per `docs/sprints/sprint-10.md` Section 4.3 & AC-10.8.
 */
export const NIGHT_DENOISE_PRESET: Readonly<NightDenoiseSlice> = Object.freeze({
  nrNightMode: true,
  nrLuminance: 65,
  nrColor: 80,
  nrDetail: 60,
  nrSmoothness: 75,
});

export const NIGHT_DENOISE_SLIDER_SPECS: readonly NightDenoiseSliderSpec[] =
  Object.freeze([
    {
      key: "nrDetail",
      label: "Detail Preservation",
      min: 0,
      max: 100,
      step: 1,
      defaultValue: 50,
      hint: "Preserves stars, architectural edges, and fine textures during night luminance denoising",
      trackClass: "slider-track-nr-detail",
    },
    {
      key: "nrSmoothness",
      label: "Color Smoothness",
      min: 0,
      max: 100,
      step: 1,
      defaultValue: 50,
      hint: "Controls wide-radius multi-scale YCbCr chroma blotch suppression in dark skies",
      trackClass: "slider-track-nr-smoothness",
    },
  ]);

export function clampSuperResScale(
  scale: number | undefined | null
): SuperResScale {
  return scale === 4 ? 4 : 2;
}

export function clampStrength100(
  value: number | undefined | null,
  fallback = 0
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  const clamped = Math.min(100, Math.max(0, value));
  return Math.abs(clamped) < 1e-6 ? 0 : Math.round(clamped);
}

export function clampSuperResolutionOptions(
  input?: Partial<SuperResolutionOptions> | null
): SuperResolutionOptions {
  const src = input ?? {};
  const rawPath =
    typeof src.onnxModelPath === "string" ? src.onnxModelPath.trim() : "";
  return {
    scale: clampSuperResScale(src.scale),
    denoiseStrength: clampStrength100(
      src.denoiseStrength,
      DEFAULT_SUPER_RES_OPTIONS.denoiseStrength
    ),
    sharpenStrength: clampStrength100(
      src.sharpenStrength,
      DEFAULT_SUPER_RES_OPTIONS.sharpenStrength
    ),
    onnxModelPath: rawPath.length > 0 ? rawPath : null,
  };
}

export function clampNightDenoiseSlice(
  input?: Partial<NightDenoiseSlice> | null
): NightDenoiseSlice {
  const src = input ?? {};
  return {
    nrLuminance: clampStrength100(src.nrLuminance, 0),
    nrColor: clampStrength100(src.nrColor, 0),
    nrDetail: clampStrength100(src.nrDetail, 50),
    nrSmoothness: clampStrength100(src.nrSmoothness, 50),
    nrNightMode: Boolean(src.nrNightMode),
  };
}

export function hasNightDenoiseEdits(
  input?: Partial<NightDenoiseSlice> | null
): boolean {
  if (!input) return false;
  const clamped = clampNightDenoiseSlice(input);
  return (
    clamped.nrNightMode ||
    clamped.nrLuminance > 0 ||
    clamped.nrColor > 0 ||
    clamped.nrDetail !== 50 ||
    clamped.nrSmoothness !== 50
  );
}

export function formatNightSliderValue(value: number, fallback = 50): string {
  return String(clampStrength100(value, fallback));
}

export interface SuperResDimensionsInfo {
  srcWidth: number;
  srcHeight: number;
  outWidth: number;
  outHeight: number;
  megapixels: number;
  capped: boolean;
}

/**
 * Computes exact output pixel dimensions for 2× or 4× Super Resolution.
 * If `maxEdge` is explicitly supplied, caps longest output side proportionally.
 */
export function computeSuperResOutputDimensions(
  srcW: number,
  srcH: number,
  scale: SuperResScale,
  maxEdge?: number
): SuperResDimensionsInfo {
  const safeW = Math.max(1, Math.round(Number.isFinite(srcW) ? srcW : 1));
  const safeH = Math.max(1, Math.round(Number.isFinite(srcH) ? srcH : 1));
  const s = clampSuperResScale(scale);

  let outWidth = safeW * s;
  let outHeight = safeH * s;
  let capped = false;

  if (
    typeof maxEdge === "number" &&
    Number.isFinite(maxEdge) &&
    maxEdge >= 16 &&
    Math.max(outWidth, outHeight) > maxEdge
  ) {
    const ratio = maxEdge / Math.max(outWidth, outHeight);
    outWidth = Math.max(1, Math.round(outWidth * ratio));
    outHeight = Math.max(1, Math.round(outHeight * ratio));
    capped = true;
  }

  const megapixels = (outWidth * outHeight) / 1_000_000;
  return { srcWidth: safeW, srcHeight: safeH, outWidth, outHeight, megapixels, capped };
}

export function formatSuperResDimensions(
  srcW: number,
  srcH: number,
  scale: SuperResScale,
  maxEdge?: number
): string {
  const dims = computeSuperResOutputDimensions(srcW, srcH, scale, maxEdge);
  const mpLabel =
    dims.megapixels >= 10
      ? dims.megapixels.toFixed(1)
      : dims.megapixels >= 0.1
        ? dims.megapixels.toFixed(1)
        : dims.megapixels.toFixed(2);
  return `${dims.srcWidth} × ${dims.srcHeight} → ${dims.outWidth} × ${dims.outHeight} px (${mpLabel} MP)`;
}
