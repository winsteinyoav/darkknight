import type { ExifData } from "./photo";

export const RAW_FORMATS = [
  "cr3",
  "cr2",
  "dng",
  "nef",
  "arw",
  "raf",
  "orf",
  "rw2",
] as const;

export type RawFormat = (typeof RAW_FORMATS)[number];

export function isRawFormat(format?: string | null): boolean {
  if (!format) return false;
  const normalized = format.toLowerCase().replace(/^\./, "");
  return (RAW_FORMATS as readonly string[]).includes(normalized);
}

export type CameraProfile =
  | "standard"
  | "portrait"
  | "landscape"
  | "neutral"
  | "monochrome";

export interface CameraProfileOption {
  value: CameraProfile;
  label: string;
}

export const CAMERA_PROFILE_OPTIONS: readonly CameraProfileOption[] = [
  { value: "standard", label: "Camera Standard" },
  { value: "portrait", label: "Camera Portrait" },
  { value: "landscape", label: "Camera Landscape" },
  { value: "neutral", label: "Camera Neutral" },
  { value: "monochrome", label: "Camera Monochrome" },
] as const;

export const CAMERA_PROFILE_LABELS: Record<CameraProfile, string> = {
  standard: "Camera Standard",
  portrait: "Camera Portrait",
  landscape: "Camera Landscape",
  neutral: "Camera Neutral",
  monochrome: "Camera Monochrome",
};

export interface Cr3ParseResult {
  isCr3: boolean;
  width: number;
  height: number;
  orientation: number;
  exif: ExifData;
  capturedAt: string | null;
  /** Full/large embedded PRVW JPEG (preferred for Develop). */
  previewJpeg: Uint8Array | null;
  /** Embedded THMB JPEG (fast Library Grid thumbnail). */
  thumbnailJpeg: Uint8Array | null;
}

export type ParsedCr3File = Cr3ParseResult;

export interface SyntheticCr3Options {
  byteOrder?: "II" | "MM";
  make?: string;
  model?: string;
  lens?: string;
  iso?: number;
  exposureNum?: number;
  exposureDen?: number;
  fNumberNum?: number;
  fNumberDen?: number;
  focalLengthNum?: number;
  focalLengthDen?: number;
  dateTimeOriginal?: string;
  dateTime?: string;
  orientation?: number;
  width?: number;
  height?: number;
  includePixelDimsInCmt2?: boolean;
  previewJpeg?: Uint8Array | null;
  thumbnailJpeg?: Uint8Array | null;
  useExtendedBoxSize?: boolean;
  /** Prepends Canon's 8-byte FullBox-like header inside the top-level PRVW UUID box. */
  previewUuidPrefix?: boolean;
}
