import type { EditSettingKey, EditSettings } from "./editSchema";
import type { CopyGroupKey } from "./editsPrimitives";

export { COPY_GROUP_KEYS } from "./editsPrimitives";
export type { CopyGroupKey } from "./editsPrimitives";

export type Flag = "none" | "pick" | "reject";

export type ColorLabel =
  | "none"
  | "red"
  | "yellow"
  | "green"
  | "blue"
  | "purple";

export const MIN_DEVELOP_ZOOM = 0.5;
export const MAX_DEVELOP_ZOOM = 8;

export type ZoomLevel = "fit" | number;

export type ActiveModule = "inbox" | "library" | "pipeline" | "develop";
export type LibraryView = "grid" | "loupe" | "compare" | "survey";
export type BeforeAfterMode = "off" | "before" | "split";
export type ClippingThresholdMode = "off" | "highlights" | "shadows";
export type LightsOutMode = "normal" | "dimmed" | "black";

export interface IptcMetadata {
  title: string | null;
  caption: string | null;
  creator: string | null;
  copyright: string | null;
}

export const DEFAULT_IPTC_METADATA: Readonly<IptcMetadata> = Object.freeze({
  title: null,
  caption: null,
  creator: null,
  copyright: null,
});

export function createDefaultIptcMetadata(): IptcMetadata {
  return { title: null, caption: null, creator: null, copyright: null };
}

export function normalizeIptcMetadata(
  input?: Partial<IptcMetadata> | null
): IptcMetadata {
  const clean = (v: unknown, maxLen: number): string | null => {
    if (typeof v !== "string") return null;
    const trimmed = v.trim().slice(0, maxLen);
    return trimmed.length > 0 ? trimmed : null;
  };
  return {
    title: clean(input?.title, 256),
    caption: clean(input?.caption, 2000),
    creator: clean(input?.creator, 256),
    copyright: clean(input?.copyright, 512),
  };
}

export function hasIptcMetadata(iptc?: Partial<IptcMetadata> | null): boolean {
  if (!iptc) return false;
  const n = normalizeIptcMetadata(iptc);
  return Boolean(n.title || n.caption || n.creator || n.copyright);
}

export interface ExifData {
  cameraMake: string | null;
  cameraModel: string | null;
  lens: string | null;
  iso: number | null;
  shutterSpeed: string | null;
  aperture: number | null;
  focalLength: number | null;
  asShotKelvin?: number;
}

export interface PhotoRecord {
  id: string;
  filePath: string;
  fileName: string;
  folderPath: string;
  width: number;
  height: number;
  fileSize: number;
  format: string;
  capturedAt: string | null;
  importedAt: string;
  rating: number;
  flag: Flag;
  colorLabel: ColorLabel;
  exif: ExifData;
  edits: EditSettings;
  isVirtualCopy: boolean;
  parentPhotoId: string | null;
  copyName: string | null;
  keywords?: string[];
  iptc?: IptcMetadata | null;
  stackId?: string | null;
  stackOrder?: number;
  /** Immutable upstream cloud identity (e.g. `gdrive:<fileId>`, `gphotos:<id>`) for exact zero-duplicate sync. */
  sourceUid?: string | null;
  /** Cryptographic or cloud content fingerprint (e.g. `sha256:<hex>` or `md5:<hex>`) for byte-exact source deduplication across renames and sources. */
  contentHash?: string | null;
  /** Whether `capturedAt` came from true EXIF capture metadata or fell back to file mtime (used to guard burst grouping on EXIF-less batch downloads). */
  capturedAtSource?: "exif" | "file_mtime";
  /** True when a `.CR3` was fast-imported via 3 MB HTTP Range smart preview and full 14-bit RAW can be hydrated on demand. */
  remoteRawPending?: boolean;
}

export interface HistoryEntry {
  id: string;
  label: string;
  edits: EditSettings;
  timestamp: string;
}

export interface EditClipboard {
  sourcePhotoId: string;
  sourcePhotoName: string;
  selectedKeys: EditSettingKey[];
  selectedGroups?: CopyGroupKey[];
  edits: Partial<EditSettings>;
}

export const COLOR_LABELS: ReadonlyArray<{
  key: Exclude<ColorLabel, "none">;
  label: string;
  hex: string;
  shortcut?: string;
}> = [
  { key: "red", label: "Red", hex: "#d94a4a", shortcut: "6" },
  { key: "yellow", label: "Yellow", hex: "#d9b83c", shortcut: "7" },
  { key: "green", label: "Green", hex: "#4caf6e", shortcut: "8" },
  { key: "blue", label: "Blue", hex: "#4a89dc", shortcut: "9" },
  { key: "purple", label: "Purple", hex: "#9b59b6" },
];

export const COLOR_LABEL_HEX: Record<ColorLabel, string> = {
  none: "transparent",
  red: "#d94a4a",
  yellow: "#d9b83c",
  green: "#4caf6e",
  blue: "#4a89dc",
  purple: "#9b59b6",
};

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

export const RAW_FORMAT_EXTENSIONS = new Set<string>(RAW_FORMATS);

export function isRawFormat(format?: string | null): boolean {
  if (!format) return false;
  return RAW_FORMAT_EXTENSIONS.has(format.toLowerCase().replace(/^\./, ""));
}

export function normalizeKeywordTag(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toLowerCase();
}

export function normalizeKeywordsList(
  tags?: readonly string[] | null
): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== "string") continue;
    const tag = normalizeKeywordTag(raw);
    if (tag.length === 0 || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatCapturedDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}
