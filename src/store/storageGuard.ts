import {
  ColorLabel,
  ExportPresetRecord,
  Flag,
  PhotoRecord,
  PresetRecord,
  SmartCollectionRecord,
  SnapshotRecord,
  normalizeEditSettings,
  normalizeKeywordsList,
} from "../types/darkknight";

export interface StorageQuotaErrorInfo {
  key: string;
  byteLength: number;
  error: unknown;
}

export interface StorageCorruptionInfo {
  key: string;
  quarantineKey: string | null;
  reason: string;
}

type QuotaListener = (info: StorageQuotaErrorInfo) => void;
type CorruptionListener = (info: StorageCorruptionInfo) => void;

const quotaListeners = new Set<QuotaListener>();
const corruptionListeners = new Set<CorruptionListener>();

const VALID_FLAGS = new Set<Flag>(["none", "pick", "reject"]);
const VALID_COLOR_LABELS = new Set<ColorLabel>([
  "none",
  "red",
  "yellow",
  "green",
  "blue",
  "purple",
]);

const MAX_QUARANTINE_BYTES = 128 * 1024;

export function onStorageQuotaExceeded(listener: QuotaListener): () => void {
  quotaListeners.add(listener);
  return () => {
    quotaListeners.delete(listener);
  };
}

export function onStorageCorruptionRecovered(
  listener: CorruptionListener
): () => void {
  corruptionListeners.add(listener);
  return () => {
    corruptionListeners.delete(listener);
  };
}

function notifyQuotaExceeded(info: StorageQuotaErrorInfo): void {
  for (const listener of quotaListeners) {
    try {
      listener(info);
    } catch {
      // Never allow listener failure to cascade during storage error handling
    }
  }
}

function notifyCorruptionRecovered(info: StorageCorruptionInfo): void {
  for (const listener of corruptionListeners) {
    try {
      listener(info);
    } catch {
      // Ignore listener failure
    }
  }
}

export function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  if (
    e.name === "QuotaExceededError" ||
    e.name === "NS_ERROR_DOM_QUOTA_REACHED"
  ) {
    return true;
  }
  if (e.code === 22 || e.code === 1014) {
    return true;
  }
  if (typeof e.name === "string" && /quota/i.test(e.name)) {
    return true;
  }
  if (typeof e.message === "string" && /quota/i.test(e.message)) {
    return true;
  }
  return false;
}

function quarantineCorruptKey(
  storage: Storage,
  key: string,
  raw: string,
  reason: string
): string | null {
  let quarantineKey: string | null = null;
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage removal errors
  }

  if (raw.length <= MAX_QUARANTINE_BYTES) {
    const backupKey = `${key}__corrupt_quarantine`;
    try {
      storage.setItem(backupKey, raw);
      quarantineKey = backupKey;
    } catch {
      quarantineKey = null;
    }
  }

  if (typeof console !== "undefined" && typeof console.warn === "function") {
    console.warn(
      `[DarkKnight StorageGuard] Recovered corrupt localStorage key "${key}" (${reason}).`
    );
  }
  notifyCorruptionRecovered({ key, quarantineKey, reason });
  return quarantineKey;
}

export interface SafeReadResult<T> {
  value: T;
  found: boolean;
  recovered: boolean;
}

export function safeReadJson<T>(
  storage: Storage | null | undefined,
  key: string,
  validate: (parsed: unknown) => parsed is T,
  fallback: T,
  options?: { quarantineOnCorrupt?: boolean }
): SafeReadResult<T> {
  if (!storage) {
    return { value: fallback, found: false, recovered: false };
  }

  let raw: string | null = null;
  try {
    raw = storage.getItem(key);
  } catch {
    return { value: fallback, found: false, recovered: false };
  }

  if (raw === null || raw.length === 0) {
    return { value: fallback, found: false, recovered: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (options?.quarantineOnCorrupt !== false) {
      quarantineCorruptKey(
        storage,
        key,
        raw,
        err instanceof Error ? err.message : "malformed JSON"
      );
    }
    return { value: fallback, found: false, recovered: true };
  }

  if (!validate(parsed)) {
    if (options?.quarantineOnCorrupt !== false) {
      quarantineCorruptKey(storage, key, raw, "schema validation failed");
    }
    return { value: fallback, found: false, recovered: true };
  }

  return { value: parsed, found: true, recovered: false };
}

export interface SafeWriteResult {
  ok: boolean;
  quotaExceeded: boolean;
}

export function safeWriteJson(
  storage: Storage | null | undefined,
  key: string,
  value: unknown,
  options?: { onQuotaExceeded?: QuotaListener }
): SafeWriteResult {
  if (!storage) return { ok: true, quotaExceeded: false };
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return { ok: false, quotaExceeded: false };
  }
  return safeSetItem(storage, key, serialized, options);
}

export function safeSetItem(
  storage: Storage | null | undefined,
  key: string,
  rawValue: string,
  options?: { onQuotaExceeded?: QuotaListener }
): SafeWriteResult {
  if (!storage) return { ok: true, quotaExceeded: false };
  try {
    storage.setItem(key, rawValue);
    return { ok: true, quotaExceeded: false };
  } catch (err) {
    const quotaExceeded = isQuotaExceededError(err);
    if (quotaExceeded) {
      const info: StorageQuotaErrorInfo = {
        key,
        byteLength: rawValue.length,
        error: err,
      };
      options?.onQuotaExceeded?.(info);
      notifyQuotaExceeded(info);
    }
    return { ok: false, quotaExceeded };
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function isValidPhotoRecord(v: unknown): v is PhotoRecord {
  if (!isPlainObject(v)) return false;
  if (typeof v.id !== "string" || v.id.trim().length === 0) return false;
  if (typeof v.filePath !== "string" || v.filePath.length === 0) return false;
  if (typeof v.fileName !== "string" || v.fileName.length === 0) return false;
  if (typeof v.folderPath !== "string") return false;
  if (
    typeof v.width !== "number" ||
    !Number.isFinite(v.width) ||
    v.width <= 0
  ) {
    return false;
  }
  if (
    typeof v.height !== "number" ||
    !Number.isFinite(v.height) ||
    v.height <= 0
  ) {
    return false;
  }
  if (typeof v.format !== "string") return false;
  if (typeof v.importedAt !== "string") return false;
  return true;
}

export function sanitizePhotoRecord(raw: PhotoRecord): PhotoRecord {
  const r = raw as unknown as Record<string, unknown>;
  const ratingNum =
    typeof r.rating === "number" && Number.isFinite(r.rating)
      ? Math.max(0, Math.min(5, Math.round(r.rating)))
      : 0;
  const flag: Flag =
    typeof r.flag === "string" && VALID_FLAGS.has(r.flag as Flag)
      ? (r.flag as Flag)
      : "none";
  const colorLabel: ColorLabel =
    typeof r.colorLabel === "string" &&
    VALID_COLOR_LABELS.has(r.colorLabel as ColorLabel)
      ? (r.colorLabel as ColorLabel)
      : "none";

  const exifObj = isPlainObject(r.exif) ? r.exif : {};
  const editsObj = isPlainObject(r.edits)
    ? (r.edits as Partial<PhotoRecord["edits"]>)
    : undefined;

  return {
    id: raw.id,
    filePath: raw.filePath,
    fileName: raw.fileName,
    folderPath: raw.folderPath,
    width: Math.round(raw.width),
    height: Math.round(raw.height),
    fileSize:
      typeof r.fileSize === "number" && Number.isFinite(r.fileSize) && r.fileSize >= 0
        ? r.fileSize
        : 0,
    format: raw.format,
    capturedAt: typeof r.capturedAt === "string" ? r.capturedAt : null,
    importedAt: raw.importedAt,
    rating: ratingNum,
    flag,
    colorLabel,
    isVirtualCopy: Boolean(r.isVirtualCopy),
    parentPhotoId:
      typeof r.parentPhotoId === "string" && r.parentPhotoId.length > 0
        ? r.parentPhotoId
        : null,
    copyName:
      typeof r.copyName === "string" && r.copyName.length > 0
        ? r.copyName
        : null,
    keywords: normalizeKeywordsList(
      Array.isArray(r.keywords) ? (r.keywords as string[]) : []
    ),
    exif: {
      cameraMake:
        typeof exifObj.cameraMake === "string" ? exifObj.cameraMake : null,
      cameraModel:
        typeof exifObj.cameraModel === "string" ? exifObj.cameraModel : null,
      lens: typeof exifObj.lens === "string" ? exifObj.lens : null,
      iso:
        typeof exifObj.iso === "number" && Number.isFinite(exifObj.iso)
          ? exifObj.iso
          : null,
      shutterSpeed:
        typeof exifObj.shutterSpeed === "string" ? exifObj.shutterSpeed : null,
      aperture:
        typeof exifObj.aperture === "number" && Number.isFinite(exifObj.aperture)
          ? exifObj.aperture
          : null,
      focalLength:
        typeof exifObj.focalLength === "number" &&
        Number.isFinite(exifObj.focalLength)
          ? exifObj.focalLength
          : null,
    },
    edits: normalizeEditSettings(editsObj),
    ...(typeof r.sourceUid === "string" && r.sourceUid.trim().length > 0
      ? { sourceUid: r.sourceUid.trim() }
      : r.sourceUid === null
        ? { sourceUid: null }
        : {}),
    ...(typeof r.contentHash === "string" && r.contentHash.trim().length > 0
      ? { contentHash: r.contentHash.trim() }
      : r.contentHash === null
        ? { contentHash: null }
        : {}),
    ...(r.capturedAtSource === "exif" || r.capturedAtSource === "file_mtime"
      ? { capturedAtSource: r.capturedAtSource }
      : {}),
    ...(r.remoteRawPending === true ? { remoteRawPending: true } : {}),
  };
}

export function isValidPresetRecord(v: unknown): v is PresetRecord {
  if (!isPlainObject(v)) return false;
  return (
    typeof v.id === "string" &&
    v.id.length > 0 &&
    typeof v.name === "string" &&
    v.name.length > 0
  );
}

export function isValidSnapshotRecord(v: unknown): v is SnapshotRecord {
  if (!isPlainObject(v)) return false;
  return (
    typeof v.id === "string" &&
    v.id.length > 0 &&
    typeof v.photoId === "string" &&
    v.photoId.length > 0 &&
    typeof v.name === "string" &&
    v.name.length > 0
  );
}

export interface StoredCollectionRecord {
  id: string;
  name: string;
  createdAt: string;
}

export function isValidStoredCollection(
  v: unknown
): v is StoredCollectionRecord {
  if (!isPlainObject(v)) return false;
  return (
    typeof v.id === "string" &&
    v.id.length > 0 &&
    typeof v.name === "string" &&
    v.name.length > 0
  );
}

export function isValidCollectionPhotosMap(
  v: unknown
): v is Record<string, string[]> {
  return isPlainObject(v);
}

export function isValidSmartCollectionRecord(
  v: unknown
): v is SmartCollectionRecord {
  if (!isPlainObject(v)) return false;
  if (typeof v.id !== "string" || v.id.trim().length === 0) return false;
  if (typeof v.name !== "string" || v.name.trim().length === 0) return false;
  if (v.matchMode !== "all" && v.matchMode !== "any") return false;
  if (!Array.isArray(v.rules) || v.rules.length === 0) return false;
  return v.rules.every(
    (rule) =>
      isPlainObject(rule) &&
      typeof rule.field === "string" &&
      typeof rule.op === "string" &&
      typeof rule.value === "string"
  );
}

export function isValidExportPresetRecord(
  v: unknown
): v is ExportPresetRecord {
  if (!isPlainObject(v)) return false;
  if (typeof v.id !== "string" || v.id.trim().length === 0) return false;
  if (typeof v.name !== "string" || v.name.trim().length === 0) return false;
  if (v.format !== "jpeg" && v.format !== "png" && v.format !== "webp") {
    return false;
  }
  if (typeof v.quality !== "number" || !Number.isFinite(v.quality)) {
    return false;
  }
  if (
    v.maxEdge !== null &&
    v.maxEdge !== undefined &&
    (typeof v.maxEdge !== "number" || !Number.isFinite(v.maxEdge))
  ) {
    return false;
  }
  if (typeof v.namingTemplate !== "string") return false;
  return true;
}

export function isUnknownArray(v: unknown): v is unknown[] {
  return Array.isArray(v);
}
