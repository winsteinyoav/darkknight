import type { EditSettings } from "./editSchema";
import type {
  ExportBorderOptions,
  ExportColorSpace,
  OutputSharpeningOptions,
} from "./ipc";

export type ExportFormat =
  | "jpeg"
  | "png"
  | "webp"
  | "avif"
  | "tiff16"
  | "tiff32f"
  | "ultraHdrJpeg"
  | "hdrAvif";

export type WatermarkPosition =
  | "top-left"
  | "top-center"
  | "top-right"
  | "middle-left"
  | "center"
  | "middle-right"
  | "bottom-left"
  | "bottom-center"
  | "bottom-right";

export interface ExportWatermark {
  enabled: boolean; // default false
  text: string; // e.g. "© DarkKnight Studio"
  opacity: number; // 10..100, default 65
  position: WatermarkPosition; // default "bottom-right"
  fontSize: number; // 12..96 (scaled relative to 1920px long edge), default 28
}

export type WatermarkOptions = ExportWatermark;

export interface DkPresetFile {
  format: "darkknight-preset";
  version: 1;
  name: string;
  category: string;
  edits: EditSettings;
}

export type PresetExportFile = DkPresetFile;

export interface PresetRecord {
  id: string;
  name: string;
  category: string;
  isBuiltin: boolean;
  edits: EditSettings;
  createdAt: string;
}

export interface CreatePresetInput {
  name: string;
  category?: string | null;
  edits: EditSettings;
}

export interface SnapshotRecord {
  id: string;
  photoId: string;
  name: string;
  edits: EditSettings;
  createdAt: string;
}

export interface CreateSnapshotInput {
  photoId: string;
  name: string;
  edits: EditSettings;
}

export interface ExportPresetRecord {
  id: string; // Built-in slug or UUID v4
  name: string; // Non-empty trimmed name (max 64 chars)
  isBuiltin: boolean; // true for the 4 built-in presets
  format: ExportFormat;
  quality: number; // 1..100
  maxEdge: number | null; // null = full resolution
  namingTemplate: string; // e.g. "{original}_web"
  watermark: ExportWatermark | null;
  outputSharpening?: OutputSharpeningOptions | null;
  colorSpace?: ExportColorSpace;
  border?: ExportBorderOptions | null;
  createdAt: string; // ISO-8601 UTC timestamp
}

export interface CreateExportPresetInput {
  name: string;
  format: ExportFormat;
  quality: number;
  maxEdge: number | null;
  namingTemplate: string;
  watermark?: ExportWatermark | null;
  outputSharpening?: OutputSharpeningOptions | null;
  colorSpace?: ExportColorSpace;
  border?: ExportBorderOptions | null;
}

export const BUILT_IN_EXPORT_PRESETS: readonly ExportPresetRecord[] =
  Object.freeze([
    Object.freeze({
      id: "export-web-2048-jpeg",
      name: "Web 2048px JPEG",
      isBuiltin: true,
      format: "jpeg",
      quality: 85,
      maxEdge: 2048,
      namingTemplate: "{original}_web",
      watermark: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
    Object.freeze({
      id: "export-print-full-png",
      name: "Print Full-Res PNG",
      isBuiltin: true,
      format: "png",
      quality: 100,
      maxEdge: null,
      namingTemplate: "{original}_print",
      watermark: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
    Object.freeze({
      id: "export-instagram-webp",
      name: "Social 1080px WebP",
      isBuiltin: true,
      format: "webp",
      quality: 82,
      maxEdge: 1080,
      namingTemplate: "{date}_{seq}_{original}",
      watermark: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
    Object.freeze({
      id: "export-client-proof",
      name: "Client Proof Watermarked",
      isBuiltin: true,
      format: "jpeg",
      quality: 78,
      maxEdge: 1600,
      namingTemplate: "{original}_proof",
      watermark: Object.freeze({
        enabled: true,
        text: "© Proof — Do Not Print",
        opacity: 55,
        position: "bottom-right" as const,
        fontSize: 28,
      }),
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  ]);

export const BUILT_IN_EXPORT_PRESET_IDS: ReadonlySet<string> = new Set(
  BUILT_IN_EXPORT_PRESETS.map((p) => p.id)
);
