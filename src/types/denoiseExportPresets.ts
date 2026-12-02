/**
 * Sprint 08 — Noise Reduction & Export Presets Types
 *
 * Delegates canonical ExportPresetRecord, BUILT_IN_EXPORT_PRESETS, and
 * hasNoiseReductionEdits to `src/types/darkknight.ts`.
 */

export {
  BUILT_IN_EXPORT_PRESETS,
  hasNoiseReductionEdits,
} from "./darkknight";
export type {
  CreateExportPresetInput,
  ExportColorSpace,
  ExportFormat,
  ExportPresetRecord,
  ExportWatermark,
  OutputSharpenAmount,
  OutputSharpenTarget,
  OutputSharpeningOptions,
} from "./darkknight";

import {
  BUILT_IN_EXPORT_PRESETS,
  BUILT_IN_EXPORT_PRESET_IDS,
  CreateExportPresetInput,
  ExportFormat,
  ExportPresetRecord,
  sanitizeExportColorSpace,
  sanitizeOutputSharpeningOptions,
} from "./darkknight";
import { cleanZero } from "./editsPrimitives";
import { clampWatermarkOptions } from "./lensWatermark";

export type NoiseReductionKey = "nrLuminance" | "nrColor";

export interface NoiseReductionSlice {
  nrLuminance: number;
  nrColor: number;
}

export type NoiseReductionPatch = Partial<NoiseReductionSlice>;

export interface NoiseReductionSliderSpec {
  key: NoiseReductionKey;
  label: string;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  hint: string;
  trackClass?: string;
}

export const DEFAULT_NOISE_REDUCTION: Readonly<NoiseReductionSlice> =
  Object.freeze({ nrLuminance: 0, nrColor: 0 });

export const NR_SLIDER_SPECS: readonly NoiseReductionSliderSpec[] =
  Object.freeze([
    {
      key: "nrLuminance",
      label: "Luminance NR",
      min: 0,
      max: 100,
      step: 1,
      defaultValue: 0,
      hint: "Edge-preserving bilateral smoothing for high-ISO luminance grain",
      trackClass: "slider-track-nr-luminance",
    },
    {
      key: "nrColor",
      label: "Color NR",
      min: 0,
      max: 100,
      step: 1,
      defaultValue: 0,
      hint: "YCbCr chrominance speckle reduction preserving luminance detail",
      trackClass: "slider-track-nr-color",
    },
  ]);

export function createDefaultNoiseReduction(): NoiseReductionSlice {
  return { ...DEFAULT_NOISE_REDUCTION };
}

export const EXPORT_PRESET_NAME_MAX_LENGTH = 64;
export const EXPORT_PRESET_QUALITY_MIN = 1;
export const EXPORT_PRESET_QUALITY_MAX = 100;
export const DEFAULT_EXPORT_PRESET_QUALITY = 90;
export const EXPORT_PRESET_MAX_EDGE_MIN = 64;
export const EXPORT_PRESET_MAX_EDGE_MAX = 16384;
export const DEFAULT_EXPORT_PRESET_NAMING_TEMPLATE = "{original}_edited";

export const BUILTIN_EXPORT_PRESETS: readonly ExportPresetRecord[] =
  BUILT_IN_EXPORT_PRESETS;

export const VALID_EXPORT_FORMATS: ReadonlySet<string> = new Set([
  "jpeg",
  "png",
  "webp",
  "avif",
  "tiff16",
  "tiff32f",
  "ultraHdrJpeg",
  "hdrAvif",
]);

export function clampNrValue(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return cleanZero(Math.min(100, Math.max(0, value)), 100);
}

export function clampNoiseReduction(
  input?: Partial<NoiseReductionSlice> | null
): NoiseReductionSlice {
  const src = input ?? {};
  return {
    nrLuminance: clampNrValue(src.nrLuminance),
    nrColor: clampNrValue(src.nrColor),
  };
}

export function formatNrValue(value: number): string {
  const clamped = clampNrValue(value);
  return String(Math.abs(clamped) < 1e-6 ? 0 : Math.round(clamped));
}

export function isExportFormat(value: unknown): value is ExportFormat {
  return typeof value === "string" && VALID_EXPORT_FORMATS.has(value);
}

export function isBuiltinExportPresetId(id: string): boolean {
  return BUILT_IN_EXPORT_PRESET_IDS.has(id);
}

export function sanitizeExportPresetName(name: string | undefined | null): string {
  if (typeof name !== "string") return "";
  return name.trim().slice(0, EXPORT_PRESET_NAME_MAX_LENGTH).trim();
}

export function clampExportPresetQuality(
  quality: number | undefined | null
): number {
  if (typeof quality !== "number" || !Number.isFinite(quality)) {
    return DEFAULT_EXPORT_PRESET_QUALITY;
  }
  return Math.round(
    Math.min(EXPORT_PRESET_QUALITY_MAX, Math.max(EXPORT_PRESET_QUALITY_MIN, quality))
  );
}

export function clampExportPresetMaxEdge(
  maxEdge: number | undefined | null
): number | null {
  if (typeof maxEdge !== "number" || !Number.isFinite(maxEdge) || maxEdge <= 0) {
    return null;
  }
  return Math.round(
    Math.min(EXPORT_PRESET_MAX_EDGE_MAX, Math.max(EXPORT_PRESET_MAX_EDGE_MIN, maxEdge))
  );
}

export function sanitizeCreateExportPresetInput(
  input: CreateExportPresetInput
): CreateExportPresetInput {
  const rawTemplate =
    typeof input.namingTemplate === "string" ? input.namingTemplate.trim() : "";
  const outputSharpening = sanitizeOutputSharpeningOptions(
    input.outputSharpening
  );
  const colorSpace =
    input.colorSpace !== undefined
      ? sanitizeExportColorSpace(input.colorSpace)
      : undefined;
  return {
    name: sanitizeExportPresetName(input.name),
    format: isExportFormat(input.format) ? input.format : "jpeg",
    quality: clampExportPresetQuality(input.quality),
    maxEdge: clampExportPresetMaxEdge(input.maxEdge),
    namingTemplate:
      rawTemplate.length > 0 ? rawTemplate : DEFAULT_EXPORT_PRESET_NAMING_TEMPLATE,
    watermark: input.watermark != null ? clampWatermarkOptions(input.watermark) : null,
    ...(outputSharpening ? { outputSharpening } : {}),
    ...(colorSpace ? { colorSpace } : {}),
  };
}

export function clampExportPresetRecord(
  record: ExportPresetRecord
): ExportPresetRecord {
  const sanitized = sanitizeCreateExportPresetInput(record);
  return {
    id: record.id,
    name: sanitized.name || "Untitled Preset",
    isBuiltin: Boolean(record.isBuiltin || isBuiltinExportPresetId(record.id)),
    format: sanitized.format,
    quality: sanitized.quality,
    maxEdge: sanitized.maxEdge,
    namingTemplate: sanitized.namingTemplate,
    watermark: sanitized.watermark ?? null,
    ...(sanitized.outputSharpening
      ? { outputSharpening: sanitized.outputSharpening }
      : {}),
    ...(sanitized.colorSpace ? { colorSpace: sanitized.colorSpace } : {}),
    createdAt: record.createdAt,
  };
}

export function sortExportPresets(
  presets: readonly ExportPresetRecord[]
): ExportPresetRecord[] {
  return [...presets].sort((a, b) => {
    if (a.isBuiltin !== b.isBuiltin) return a.isBuiltin ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}
