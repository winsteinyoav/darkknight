/**
 * Sprint 06 — Optical Lens Corrections & Export Watermark Types
 *
 * Delegates canonical watermark types & lens edit detection to `src/types/darkknight.ts`.
 */

export { hasLensCorrectionsEdits } from "./darkknight";
export type {
  ExportWatermark,
  WatermarkOptions,
  WatermarkPosition,
} from "./darkknight";

import type {
  ExportWatermark,
  WatermarkOptions,
  WatermarkPosition,
} from "./darkknight";
import { cleanZero } from "./editsPrimitives";

export type LensCorrectionKey =
  | "lensDistortion"
  | "lensDistortionK2"
  | "lensChromaticAberration"
  | "lensDefringe"
  | "lensVignette";

export interface LensCorrectionsSlice {
  lensDistortion: number;
  lensDistortionK2?: number;
  lensConstrainCrop?: boolean;
  lensChromaticAberration: number;
  lensDefringe: number;
  lensVignette: number;
}

export interface NormalizedLensCorrectionsSlice {
  lensDistortion: number;
  lensDistortionK2: number;
  lensConstrainCrop: boolean;
  lensChromaticAberration: number;
  lensDefringe: number;
  lensVignette: number;
}

export type LensCorrectionsPatch = Partial<LensCorrectionsSlice>;

export interface LensSliderSpec {
  key: LensCorrectionKey;
  label: string;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  signed: boolean;
  hint: string;
  trackClass?: string;
}

export const DEFAULT_LENS_CORRECTIONS: Readonly<NormalizedLensCorrectionsSlice> =
  Object.freeze({
    lensDistortion: 0,
    lensDistortionK2: 0,
    lensConstrainCrop: true,
    lensChromaticAberration: 0,
    lensDefringe: 0,
    lensVignette: 0,
  });

export const LENS_SLIDER_SPECS: readonly LensSliderSpec[] = Object.freeze([
  { key: "lensDistortion", label: "Distortion", min: -100, max: 100, step: 1, defaultValue: 0, signed: true, hint: "Primary radial barrel (+) or pincushion (-) optical distortion (k1)" },
  { key: "lensDistortionK2", label: "2nd-Order Distortion (k2)", min: -100, max: 100, step: 1, defaultValue: 0, signed: true, hint: "2nd-order Brown-Conrady mustache & extreme corner distortion (k2·r⁴)" },
  { key: "lensChromaticAberration", label: "Chromatic Aberration", min: -100, max: 100, step: 1, defaultValue: 0, signed: true, hint: "Radial Red/Blue channel alignment along frame edges", trackClass: "slider-track-lens-ca" },
  { key: "lensDefringe", label: "Defringe", min: 0, max: 100, step: 1, defaultValue: 0, signed: false, hint: "Suppress purple/magenta fringing on high-contrast edges", trackClass: "slider-track-lens-defringe" },
  { key: "lensVignette", label: "Lens Vignette", min: -100, max: 100, step: 1, defaultValue: 0, signed: true, hint: "Pre-crop optical corner falloff compensation", trackClass: "slider-track-vignette" },
]);

export function createDefaultLensCorrections(): NormalizedLensCorrectionsSlice {
  return { ...DEFAULT_LENS_CORRECTIONS };
}

export const WATERMARK_POSITIONS: readonly WatermarkPosition[] = Object.freeze([
  "top-left", "top-center", "top-right",
  "middle-left", "center", "middle-right",
  "bottom-left", "bottom-center", "bottom-right",
]);

export const WATERMARK_POSITION_LABELS: Readonly<
  Record<WatermarkPosition, string>
> = Object.freeze({
  "top-left": "Top Left",
  "top-center": "Top Center",
  "top-right": "Top Right",
  "middle-left": "Middle Left",
  center: "Center",
  "middle-right": "Middle Right",
  "bottom-left": "Bottom Left",
  "bottom-center": "Bottom Center",
  "bottom-right": "Bottom Right",
});

export const WATERMARK_OPACITY_MIN = 10;
export const WATERMARK_OPACITY_MAX = 100;
export const WATERMARK_FONT_SIZE_MIN = 12;
export const WATERMARK_FONT_SIZE_MAX = 96;
export const WATERMARK_MAX_TEXT_LENGTH = 120;

export const DEFAULT_WATERMARK_OPTIONS: Readonly<WatermarkOptions> =
  Object.freeze({
    enabled: false,
    text: "© DarkKnight Studio",
    opacity: 65,
    position: "bottom-right",
    fontSize: 28,
  });

export const DEFAULT_EXPORT_WATERMARK: Readonly<ExportWatermark> =
  DEFAULT_WATERMARK_OPTIONS;

export function createDefaultWatermarkOptions(): WatermarkOptions {
  return { ...DEFAULT_WATERMARK_OPTIONS };
}

const WATERMARK_POSITION_SET: ReadonlySet<string> = new Set(WATERMARK_POSITIONS);

export function clampLensSigned100(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return cleanZero(Math.min(100, Math.max(-100, value)), 100);
}

export function clampLensUnsigned100(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return cleanZero(Math.min(100, Math.max(0, value)), 100);
}

export function clampLensValue(
  key: LensCorrectionKey,
  value: number | undefined | null
): number {
  return key === "lensDefringe"
    ? clampLensUnsigned100(value)
    : clampLensSigned100(value);
}

export function clampLensCorrections(
  input?: Partial<LensCorrectionsSlice> | null
): NormalizedLensCorrectionsSlice {
  const src = input ?? {};
  return {
    lensDistortion: clampLensSigned100(src.lensDistortion),
    lensDistortionK2: clampLensSigned100(src.lensDistortionK2),
    lensConstrainCrop:
      typeof src.lensConstrainCrop === "boolean" ? src.lensConstrainCrop : true,
    lensChromaticAberration: clampLensSigned100(src.lensChromaticAberration),
    lensDefringe: clampLensUnsigned100(src.lensDefringe),
    lensVignette: clampLensSigned100(src.lensVignette),
  };
}

export function formatLensValue(key: LensCorrectionKey, value: number): string {
  const clamped = clampLensValue(key, value);
  const rounded = Math.abs(clamped) < 1e-6 ? 0 : Math.round(clamped);
  if (key === "lensDefringe") return String(rounded);
  return rounded > 0 ? `+${rounded}` : String(rounded);
}

export function isWatermarkPosition(value: unknown): value is WatermarkPosition {
  return typeof value === "string" && WATERMARK_POSITION_SET.has(value);
}

export function clampWatermarkOpacity(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_WATERMARK_OPTIONS.opacity;
  }
  return Math.round(
    Math.min(WATERMARK_OPACITY_MAX, Math.max(WATERMARK_OPACITY_MIN, value))
  );
}

export function clampWatermarkFontSize(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_WATERMARK_OPTIONS.fontSize;
  }
  return Math.round(
    Math.min(WATERMARK_FONT_SIZE_MAX, Math.max(WATERMARK_FONT_SIZE_MIN, value))
  );
}

export function clampWatermarkOptions(
  input?: Partial<WatermarkOptions> | null
): WatermarkOptions {
  const src = input ?? {};
  const rawText =
    typeof src.text === "string"
      ? src.text.slice(0, WATERMARK_MAX_TEXT_LENGTH)
      : DEFAULT_WATERMARK_OPTIONS.text;
  return {
    enabled: Boolean(src.enabled),
    text: rawText,
    opacity: clampWatermarkOpacity(src.opacity),
    position: isWatermarkPosition(src.position)
      ? src.position
      : DEFAULT_WATERMARK_OPTIONS.position,
    fontSize: clampWatermarkFontSize(src.fontSize),
  };
}

export function isWatermarkActive(
  watermark?: Partial<WatermarkOptions> | null
): boolean {
  if (!watermark || !watermark.enabled) return false;
  return typeof watermark.text === "string" && watermark.text.trim().length > 0;
}
