import {
  DkCatalogBackupCollection,
  DkCatalogBackupFile,
  IptcMetadata,
  PhotoRecord,
  PresetRecord,
  SmartCollectionRecord,
  SmartCollectionRule,
  SnapshotRecord,
  hasEdits,
  isRawFormat,
  normalizeEditSettings,
  normalizeIptcMetadata,
  normalizeKeywordsList,
} from "../../types/darkknight";
import { BUILTIN_PRESET_IDS } from "../builtinPresets";
import {
  isValidPhotoRecord,
  isValidPresetRecord,
  isValidSnapshotRecord,
  isValidStoredCollection,
  sanitizePhotoRecord,
} from "../../store/storageGuard";

export * from "./browserXmpCodec";

// ============================================================================
// Built-in Smart Collections & Dynamic Rule Engine
// ============================================================================

export const BUILTIN_SMART_COLLECTIONS: readonly SmartCollectionRecord[] =
  Object.freeze([
    {
      id: "smart-5-star-picks",
      name: "5-Star Picks",
      matchMode: "all",
      rules: [
        { field: "rating", op: "gte", value: "5" },
        { field: "flag", op: "eq", value: "pick" },
      ],
      isBuiltin: true,
      photoCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "smart-edited-keepers",
      name: "Edited Keepers",
      matchMode: "all",
      rules: [
        { field: "hasEdits", op: "eq", value: "true" },
        { field: "flag", op: "neq", value: "reject" },
      ],
      isBuiltin: true,
      photoCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "smart-unedited-raws",
      name: "Unedited RAWs",
      matchMode: "all",
      rules: [
        { field: "hasEdits", op: "eq", value: "false" },
        { field: "format", op: "eq", value: "raw" },
      ],
      isBuiltin: true,
      photoCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ]);

export const BUILTIN_SMART_COLLECTION_IDS = new Set<string>(
  BUILTIN_SMART_COLLECTIONS.map((sc) => sc.id)
);

function compareStringRule(
  actual: string,
  op: SmartCollectionRule["op"],
  expected: string
): boolean {
  const a = actual.toLowerCase();
  const b = expected.toLowerCase();
  switch (op) {
    case "eq":
      return a === b;
    case "neq":
      return a !== b;
    case "contains":
      return a.includes(b);
    case "gte":
      return a >= b;
    case "lte":
      return a <= b;
  }
}

export function evaluateSmartCollectionRule(
  photo: PhotoRecord,
  rule: SmartCollectionRule
): boolean {
  const rawVal = rule.value.trim();
  const valLower = rawVal.toLowerCase();
  const field = rule.field as string;

  if (field === "rating") {
    const target = Number(rawVal);
    if (!Number.isFinite(target)) return false;
    switch (rule.op) {
      case "eq":
        return photo.rating === target;
      case "neq":
        return photo.rating !== target;
      case "gte":
        return photo.rating >= target;
      case "lte":
        return photo.rating <= target;
      case "contains":
        return String(photo.rating).includes(rawVal);
    }
  }

  if (field === "flag") {
    return compareStringRule(photo.flag, rule.op, valLower);
  }

  if (field === "colorLabel") {
    return compareStringRule(photo.colorLabel, rule.op, valLower);
  }

  if (field === "hasEdits" || field === "edited") {
    const edited = hasEdits(photo.edits);
    const want = valLower === "true" || valLower === "1" || valLower === "yes";
    return rule.op === "neq" ? edited !== want : edited === want;
  }

  if (field === "format" || field === "isRaw") {
    const fmt = photo.format.toLowerCase().replace(/^\./, "");
    if (field === "isRaw") {
      const wantRaw = valLower === "true" || valLower === "1" || valLower === "yes";
      const actualRaw = isRawFormat(fmt);
      return rule.op === "neq" ? actualRaw !== wantRaw : actualRaw === wantRaw;
    }
    if (valLower === "raw") {
      const actualRaw = isRawFormat(fmt);
      if (rule.op === "eq" || rule.op === "contains") return actualRaw;
      if (rule.op === "neq") return !actualRaw;
    }
    if (valLower === "jpeg" || valLower === "jpg") {
      const isJpg = fmt === "jpeg" || fmt === "jpg";
      if (rule.op === "eq") return isJpg;
      if (rule.op === "neq") return !isJpg;
    }
    return compareStringRule(fmt, rule.op, valLower);
  }

  if (field === "keyword") {
    const kws = normalizeKeywordsList(photo.keywords);
    if (!valLower) {
      return rule.op === "neq" ? kws.length > 0 : kws.length === 0;
    }
    switch (rule.op) {
      case "eq":
        return kws.some((k) => k === valLower);
      case "neq":
        return !kws.some((k) => k === valLower);
      case "contains":
        return kws.some((k) => k.includes(valLower));
      default:
        return kws.some((k) => compareStringRule(k, rule.op, valLower));
    }
  }

  if (field === "cameraModel") {
    const combined = [photo.exif.cameraMake, photo.exif.cameraModel]
      .filter(Boolean)
      .join(" ")
      .trim();
    const modelOnly = (photo.exif.cameraModel ?? "").trim();
    if (rule.op === "neq") {
      return (
        compareStringRule(combined, "neq", valLower) &&
        compareStringRule(modelOnly, "neq", valLower)
      );
    }
    return (
      compareStringRule(combined, rule.op, valLower) ||
      compareStringRule(modelOnly, rule.op, valLower)
    );
  }

  if (field === "fileName") {
    return compareStringRule(photo.fileName, rule.op, valLower);
  }

  return false;
}

export function evaluateSmartCollection(
  photo: PhotoRecord,
  sc: Pick<SmartCollectionRecord, "matchMode" | "rules">
): boolean {
  if (!sc.rules || sc.rules.length === 0) return false;
  if (sc.matchMode === "any") {
    return sc.rules.some((rule) => evaluateSmartCollectionRule(photo, rule));
  }
  return sc.rules.every((rule) => evaluateSmartCollectionRule(photo, rule));
}

// ============================================================================
// Sprint D10 (ARCH-043): Catalog Backup / Restore Validation
// ============================================================================

export function parseAndValidateCatalogBackup(
  rawJson: string
): DkCatalogBackupFile {
  if (typeof rawJson !== "string" || rawJson.trim().length === 0) {
    throw new Error("Catalog backup payload is empty");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    const detail = err instanceof Error ? err.message : "malformed JSON";
    throw new Error(`Invalid catalog backup JSON: ${detail}`);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Catalog backup must be a valid JSON object");
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.format !== "darkknight-catalog-backup") {
    throw new Error(
      'Invalid catalog backup format (expected "darkknight-catalog-backup")'
    );
  }
  if (obj.schemaVersion !== 1) {
    throw new Error(
      `Unsupported catalog backup schemaVersion: ${String(obj.schemaVersion)}`
    );
  }
  if (!Array.isArray(obj.photos)) {
    throw new Error("Catalog backup is missing a valid photos array");
  }

  const photos: PhotoRecord[] = [];
  for (let i = 0; i < obj.photos.length; i++) {
    const item = obj.photos[i];
    if (!isValidPhotoRecord(item)) {
      throw new Error(`Catalog backup contains an invalid photo record at index ${i}`);
    }
    const sanitized = sanitizePhotoRecord(item);
    const rawIptc = (item as { iptc?: unknown }).iptc;
    if (rawIptc && typeof rawIptc === "object") {
      sanitized.iptc = normalizeIptcMetadata(rawIptc as Partial<IptcMetadata>);
    }
    photos.push(sanitized);
  }

  const collections: DkCatalogBackupCollection[] = [];
  if (obj.collections !== undefined) {
    if (!Array.isArray(obj.collections)) {
      throw new Error("Catalog backup collections field must be an array");
    }
    for (const rawCol of obj.collections) {
      if (!isValidStoredCollection(rawCol)) {
        throw new Error("Catalog backup contains an invalid collection record");
      }
      const rec = rawCol as unknown as Record<string, unknown>;
      const photoIds = Array.isArray(rec.photoIds)
        ? Array.from(
            new Set(rec.photoIds.filter((id): id is string => typeof id === "string"))
          )
        : [];
      collections.push({
        id: rawCol.id,
        name: rawCol.name,
        createdAt:
          typeof rawCol.createdAt === "string"
            ? rawCol.createdAt
            : new Date().toISOString(),
        photoIds,
      });
    }
  }

  const presets: PresetRecord[] = [];
  if (obj.presets !== undefined) {
    if (!Array.isArray(obj.presets)) {
      throw new Error("Catalog backup presets field must be an array");
    }
    for (const rawPreset of obj.presets) {
      if (!isValidPresetRecord(rawPreset)) {
        throw new Error("Catalog backup contains an invalid preset record");
      }
      if (!rawPreset.isBuiltin && !BUILTIN_PRESET_IDS.has(rawPreset.id)) {
        presets.push({
          ...rawPreset,
          isBuiltin: false,
          edits: normalizeEditSettings(rawPreset.edits),
        });
      }
    }
  }

  const snapshots: SnapshotRecord[] = [];
  if (obj.snapshots !== undefined) {
    if (!Array.isArray(obj.snapshots)) {
      throw new Error("Catalog backup snapshots field must be an array");
    }
    for (const rawSnap of obj.snapshots) {
      if (!isValidSnapshotRecord(rawSnap)) {
        throw new Error("Catalog backup contains an invalid snapshot record");
      }
      snapshots.push({
        ...rawSnap,
        edits: normalizeEditSettings(rawSnap.edits),
      });
    }
  }

  return {
    format: "darkknight-catalog-backup",
    schemaVersion: 1,
    exportedAt:
      typeof obj.exportedAt === "string" && obj.exportedAt.length > 0
        ? obj.exportedAt
        : new Date().toISOString(),
    photos,
    collections,
    presets,
    snapshots,
  };
}
