/**
 * Sprint 04 — Batch Export, Color Grading (Split Toning) & Detail/Grain Types
 *
 * Delegates canonical BatchExport* & ExportFormat types to `src/types/darkknight.ts`
 * and shares numeric clamping utilities from `src/types/editsPrimitives.ts`.
 */

export type {
  BatchExportItemResult,
  BatchExportOptions,
  BatchExportResult,
  ExportFormat,
} from "./darkknight";

import type { ExportFormat } from "./darkknight";
import { cleanZero } from "./editsPrimitives";

export type BatchExportFormat = ExportFormat;

export interface SplitToningSettings {
  splitHighlightHue: number;
  splitHighlightSat: number;
  splitShadowHue: number;
  splitShadowSat: number;
  splitBalance: number;
}

export interface DetailSettings {
  sharpness: number;
  grainAmount: number;
  grainSize?: number;
}

export interface ColorGradingSlice extends SplitToningSettings, DetailSettings {}

export type ColorGradingPatch = Partial<ColorGradingSlice>;
export type SplitToningKey = keyof SplitToningSettings;
export type DetailKey = keyof DetailSettings;
export type ColorGradingKey = keyof ColorGradingSlice;

export const DEFAULT_GRAIN_SIZE = 25;

export const DEFAULT_SPLIT_TONING: Readonly<SplitToningSettings> = Object.freeze({
  splitHighlightHue: 0,
  splitHighlightSat: 0,
  splitShadowHue: 0,
  splitShadowSat: 0,
  splitBalance: 0,
});

export const DEFAULT_DETAIL_SETTINGS: Readonly<Required<DetailSettings>> =
  Object.freeze({ sharpness: 0, grainAmount: 0, grainSize: DEFAULT_GRAIN_SIZE });

export const DEFAULT_COLOR_GRADING_SLICE: Readonly<ColorGradingSlice> =
  Object.freeze({
    ...DEFAULT_SPLIT_TONING,
    ...DEFAULT_DETAIL_SETTINGS,
  });

export function createDefaultColorGradingSlice(): ColorGradingSlice {
  return { ...DEFAULT_COLOR_GRADING_SLICE };
}

export interface BatchExportFormOptions {
  format: BatchExportFormat;
  quality: number;
  resizeEnabled: boolean;
  maxEdge: number | null;
  namingTemplate: string;
  outputPath: string;
  outputDir: string;
}

export interface NamingTemplatePreset {
  label: string;
  template: string;
}

export const EXPORT_NAMING_PRESETS: readonly NamingTemplatePreset[] =
  Object.freeze([
    { label: "Original + Edited", template: "{original}_edited" },
    { label: "Date + Seq + Original", template: "{date}_{seq}_{original}" },
    { label: "DarkKnight Sequence", template: "DarkKnight_{seq}" },
  ]);

export const EXPORT_MAX_EDGE_PRESETS: readonly number[] = Object.freeze([
  1080, 1920, 2048, 3840,
]);

export const DEFAULT_NAMING_TEMPLATE = "{original}_edited";
export const DEFAULT_EXPORT_QUALITY = 90;
export const DEFAULT_EXPORT_MAX_EDGE = 2048;

export function clampHue(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return cleanZero(Math.min(360, Math.max(0, value)), 100);
}

export function clampPercent(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return cleanZero(Math.min(100, Math.max(0, value)), 100);
}

export function clampBalance(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return cleanZero(Math.min(100, Math.max(-100, value)), 100);
}

export function clampGrainSize(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_GRAIN_SIZE;
  }
  return cleanZero(Math.min(100, Math.max(1, value)), 100);
}

export function clampQuality(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_EXPORT_QUALITY;
  }
  return Math.round(Math.min(100, Math.max(1, value)));
}

export function clampMaxEdge(value: number | undefined | null): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.round(Math.min(16384, Math.max(64, value)));
}

export function clampSplitToning(
  input?: Partial<SplitToningSettings> | null
): SplitToningSettings {
  const src = input ?? {};
  return {
    splitHighlightHue: clampHue(src.splitHighlightHue),
    splitHighlightSat: clampPercent(src.splitHighlightSat),
    splitShadowHue: clampHue(src.splitShadowHue),
    splitShadowSat: clampPercent(src.splitShadowSat),
    splitBalance: clampBalance(src.splitBalance),
  };
}

export function clampDetailSettings(
  input?: Partial<DetailSettings> | null
): Required<DetailSettings> {
  const src = input ?? {};
  return {
    sharpness: clampPercent(src.sharpness),
    grainAmount: clampPercent(src.grainAmount),
    grainSize: clampGrainSize(src.grainSize),
  };
}

export function clampColorGradingSlice(
  input?: Partial<ColorGradingSlice> | null
): ColorGradingSlice {
  const src = input ?? {};
  return { ...clampSplitToning(src), ...clampDetailSettings(src) };
}

export function hasSplitToningEdits(
  slice?: Partial<SplitToningSettings> | null
): boolean {
  if (!slice) return false;
  return (
    Math.abs(slice.splitHighlightHue ?? 0) > 1e-4 ||
    Math.abs(slice.splitHighlightSat ?? 0) > 1e-4 ||
    Math.abs(slice.splitShadowHue ?? 0) > 1e-4 ||
    Math.abs(slice.splitShadowSat ?? 0) > 1e-4 ||
    Math.abs(slice.splitBalance ?? 0) > 1e-4
  );
}

export function hasDetailEdits(slice?: Partial<DetailSettings> | null): boolean {
  if (!slice) return false;
  return (
    Math.abs(slice.sharpness ?? 0) > 1e-4 ||
    Math.abs(slice.grainAmount ?? 0) > 1e-4
  );
}

export function hasColorGradingEdits(
  slice?: Partial<ColorGradingSlice> | null
): boolean {
  if (!slice) return false;
  return hasSplitToningEdits(slice) || hasDetailEdits(slice);
}

export function getFormatExtension(
  format: BatchExportFormat
): "jpg" | "png" | "webp" | "avif" | "tif" {
  if (format === "png") return "png";
  if (format === "webp") return "webp";
  if (format === "avif" || format === "hdrAvif") return "avif";
  if (format === "tiff16" || format === "tiff32f") return "tif";
  return "jpg";
}

export function formatDateStamp(dateStr?: string | null): string {
  const trimmed = typeof dateStr === "string" ? dateStr.trim() : "";
  if (/^\d{8}$/.test(trimmed)) return trimmed;
  const isoPrefix = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
  if (isoPrefix) return `${isoPrefix[1]}${isoPrefix[2]}${isoPrefix[3]}`;
  const parsed = trimmed ? new Date(trimmed) : new Date();
  const d = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

function extractFilenameStem(photoName: string): string {
  const lastSep = Math.max(photoName.lastIndexOf("/"), photoName.lastIndexOf("\\"));
  const trimmed = (lastSep >= 0 ? photoName.slice(lastSep + 1) : photoName).trim();
  const dotIdx = trimmed.lastIndexOf(".");
  return (dotIdx > 0 ? trimmed.slice(0, dotIdx) : trimmed) || "photo";
}

function sanitizeFilenameStem(raw: string): string {
  return raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/^\.+|\.+$/g, "")
    .trim();
}

export function formatExportFilename(
  template: string,
  photoName: string,
  seq: number,
  dateStr: string | null | undefined,
  format: BatchExportFormat
): string {
  const ext = getFormatExtension(format);
  const effectiveTemplate =
    typeof template === "string" && template.trim().length > 0
      ? template.trim()
      : DEFAULT_NAMING_TEMPLATE;
  const originalStem = extractFilenameStem(photoName || "photo");
  const safeSeq = Number.isFinite(seq) ? Math.max(1, Math.floor(seq)) : 1;
  const paddedSeq = String(safeSeq).padStart(3, "0");
  const substituted = effectiveTemplate
    .replace(/\{original\}/g, originalStem)
    .replace(/\{date\}/g, formatDateStamp(dateStr))
    .replace(/\{seq\}/g, paddedSeq);
  const withoutExt = substituted.replace(/\.(jpe?g|png|webp|tiff?)$/i, "");
  return `${sanitizeFilenameStem(withoutExt) || `photo_${paddedSeq}`}.${ext}`;
}
