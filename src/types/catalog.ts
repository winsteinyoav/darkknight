import type {
  ExportBorderOptions,
  ExportColorSpace,
  OutputSharpeningOptions,
} from "./ipc";
import type { ExportFormat, WatermarkOptions } from "./presets";

export * from "./presets";

export interface CollectionRecord {
  id: string;
  name: string;
  photoCount: number;
  createdAt: string;
}

export interface CreateCollectionInput {
  name: string;
}

export interface CollectionPhotosInput {
  collectionId: string;
  photoIds: string[];
}

export interface BatchExportOptions {
  photoIds: string[];
  outputDir: string;
  format: ExportFormat;
  quality: number;
  maxEdge: number | null;
  namingTemplate: string;
  watermark?: WatermarkOptions | null;
  includeExif?: boolean;
  outputSharpening?: OutputSharpeningOptions | null;
  colorSpace?: ExportColorSpace;
  border?: ExportBorderOptions | null;
}

export interface BatchExportItemResult {
  photoId: string;
  fileName: string;
  outputPath: string;
  width: number;
  height: number;
  fileSize: number;
  success: boolean;
  error: string | null;
}

export interface BatchExportResult {
  totalCount: number;
  succeededCount: number;
  failedCount: number;
  outputDir: string;
  items: BatchExportItemResult[];
}

export interface KeywordRecord {
  id: string;
  name: string;
  photoCount: number;
}

export type SmartRuleField =
  | "rating"
  | "flag"
  | "colorLabel"
  | "format"
  | "hasEdits"
  | "keyword"
  | "cameraModel"
  | "fileName";

export type SmartRuleOp = "eq" | "neq" | "gte" | "lte" | "contains";

export interface SmartCollectionRule {
  field: SmartRuleField;
  op: SmartRuleOp;
  value: string;
}

export interface SmartCollectionRecord {
  id: string;
  name: string;
  matchMode: "all" | "any";
  rules: SmartCollectionRule[];
  isBuiltin: boolean;
  photoCount: number;
  createdAt: string;
}

export interface CreateSmartCollectionInput {
  name: string;
  matchMode: "all" | "any";
  rules: SmartCollectionRule[];
}

export interface XmpSidecarResult {
  photoId: string;
  xmpPath: string;
  xml: string;
}
