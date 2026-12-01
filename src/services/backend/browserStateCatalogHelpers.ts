import {
  BUILT_IN_EXPORT_PRESET_IDS,
  CollectionRecord,
  ExportPresetRecord,
  IptcMetadata,
  PhotoRecord,
  PresetRecord,
  SmartCollectionRecord,
  SnapshotRecord,
  normalizeIptcMetadata,
} from "../../types/darkknight";
import { BUILTIN_PRESET_IDS } from "../builtinPresets";
import {
  StoredCollectionRecord,
  isUnknownArray,
  isValidCollectionPhotosMap,
  isValidExportPresetRecord,
  isValidPhotoRecord,
  isValidPresetRecord,
  isValidSmartCollectionRecord,
  isValidSnapshotRecord,
  isValidStoredCollection,
  safeReadJson,
  sanitizePhotoRecord,
} from "../../store/storageGuard";
import {
  BUILTIN_SMART_COLLECTIONS,
  BUILTIN_SMART_COLLECTION_IDS,
  evaluateSmartCollection,
} from "./browserXmp";
import {
  STORAGE_CATALOG_KEY,
  STORAGE_COLLECTIONS_KEY,
  STORAGE_COLLECTION_PHOTOS_KEY,
  STORAGE_EXPORT_PRESETS_KEY,
  STORAGE_PRESETS_KEY,
  STORAGE_SEEDED_KEY,
  STORAGE_SMART_COLLECTIONS_KEY,
  STORAGE_SNAPSHOTS_KEY,
  STORAGE_XMP_CACHE_KEY,
  cloneExportPreset,
  clonePreset,
  cloneSnapshot,
} from "./types";

export function buildAllSmartCollections(
  catalog: PhotoRecord[],
  userSmartCollections: SmartCollectionRecord[]
): SmartCollectionRecord[] {
  const combined = [
    ...BUILTIN_SMART_COLLECTIONS.map((sc) => ({
      ...sc,
      rules: sc.rules.map((r) => ({ ...r })),
    })),
    ...userSmartCollections.map((sc) => ({
      ...sc,
      isBuiltin: false,
      rules: sc.rules.map((r) => ({ ...r })),
    })),
  ];
  return combined.map((sc) => ({
    ...sc,
    photoCount: catalog.reduce(
      (acc, photo) => acc + (evaluateSmartCollection(photo, sc) ? 1 : 0),
      0
    ),
  }));
}

export function buildCollectionRecord(
  col: StoredCollectionRecord,
  catalog: PhotoRecord[],
  collectionPhotos: Record<string, string[]>
): CollectionRecord {
  const validIds = new Set(catalog.map((p) => p.id));
  const memberIds = (collectionPhotos[col.id] ?? []).filter((id) =>
    validIds.has(id)
  );
  return {
    id: col.id,
    name: col.name,
    photoCount: memberIds.length,
    createdAt: col.createdAt,
  };
}

export interface StoredCatalogLoadResult {
  catalog: PhotoRecord[] | null;
  loadedFromStorage: boolean;
  catalogRecovered: boolean;
  shouldPersist: boolean;
}

export function loadStoredCatalog(storage: Storage): StoredCatalogLoadResult {
  const catRead = safeReadJson<unknown[]>(
    storage,
    STORAGE_CATALOG_KEY,
    isUnknownArray,
    [],
    { quarantineOnCorrupt: true }
  );
  if (catRead.recovered) {
    return {
      catalog: null,
      loadedFromStorage: false,
      catalogRecovered: true,
      shouldPersist: false,
    };
  }
  if (!catRead.found) {
    return {
      catalog: null,
      loadedFromStorage: false,
      catalogRecovered: false,
      shouldPersist: false,
    };
  }

  const validPhotos: PhotoRecord[] = [];
  let dropped = 0;
  for (const item of catRead.value) {
    if (isValidPhotoRecord(item)) {
      const sanitized = sanitizePhotoRecord(item);
      const rawIptc = (item as { iptc?: unknown }).iptc;
      if (rawIptc && typeof rawIptc === "object") {
        sanitized.iptc = normalizeIptcMetadata(rawIptc as Partial<IptcMetadata>);
      }
      const rawStackId = (item as { stackId?: unknown }).stackId;
      if (typeof rawStackId === "string" && rawStackId.trim().length > 0) {
        sanitized.stackId = rawStackId.trim();
      } else if (rawStackId === null) {
        sanitized.stackId = null;
      }
      const rawStackOrder = (item as { stackOrder?: unknown }).stackOrder;
      if (typeof rawStackOrder === "number" && Number.isFinite(rawStackOrder)) {
        sanitized.stackOrder = Math.max(0, Math.round(rawStackOrder));
      }
      validPhotos.push(sanitized);
    } else {
      dropped++;
    }
  }

  const catalogRecovered =
    dropped > 0 && validPhotos.length === 0 && catRead.value.length > 0;
  const shouldPersist = dropped > 0 && !catalogRecovered;

  return {
    catalog: validPhotos,
    loadedFromStorage: true,
    catalogRecovered,
    shouldPersist,
  };
}

export interface StoredListLoadResult<T> {
  items: T[] | null;
  shouldPersist: boolean;
}

export function loadStoredUserPresets(
  storage: Storage
): StoredListLoadResult<PresetRecord> {
  const presetRead = safeReadJson<unknown[]>(
    storage,
    STORAGE_PRESETS_KEY,
    isUnknownArray,
    [],
    { quarantineOnCorrupt: true }
  );
  if (!presetRead.found) {
    return { items: null, shouldPersist: false };
  }
  const valid: PresetRecord[] = [];
  let dropped = 0;
  for (const item of presetRead.value) {
    if (
      isValidPresetRecord(item) &&
      !item.isBuiltin &&
      !BUILTIN_PRESET_IDS.has(item.id)
    ) {
      valid.push(clonePreset(item));
    } else {
      dropped++;
    }
  }
  return { items: valid, shouldPersist: dropped > 0 };
}

export function loadStoredSnapshots(
  storage: Storage
): StoredListLoadResult<SnapshotRecord> {
  const snapRead = safeReadJson<unknown[]>(
    storage,
    STORAGE_SNAPSHOTS_KEY,
    isUnknownArray,
    [],
    { quarantineOnCorrupt: true }
  );
  if (!snapRead.found) {
    return { items: null, shouldPersist: false };
  }
  const valid: SnapshotRecord[] = [];
  let dropped = 0;
  for (const item of snapRead.value) {
    if (isValidSnapshotRecord(item)) valid.push(cloneSnapshot(item));
    else dropped++;
  }
  return { items: valid, shouldPersist: dropped > 0 };
}

export function loadStoredCollections(
  storage: Storage
): StoredListLoadResult<StoredCollectionRecord> {
  const colRead = safeReadJson<unknown[]>(
    storage,
    STORAGE_COLLECTIONS_KEY,
    isUnknownArray,
    [],
    { quarantineOnCorrupt: true }
  );
  if (!colRead.found) {
    return { items: null, shouldPersist: false };
  }
  const valid: StoredCollectionRecord[] = [];
  let dropped = 0;
  for (const item of colRead.value) {
    if (isValidStoredCollection(item)) {
      valid.push({
        id: item.id,
        name: item.name,
        createdAt:
          typeof item.createdAt === "string"
            ? item.createdAt
            : new Date().toISOString(),
      });
    } else {
      dropped++;
    }
  }
  return { items: valid, shouldPersist: dropped > 0 };
}

export function loadStoredCollectionPhotos(
  storage: Storage
): Record<string, string[]> | null {
  const colPhotosRead = safeReadJson<Record<string, string[]>>(
    storage,
    STORAGE_COLLECTION_PHOTOS_KEY,
    isValidCollectionPhotosMap,
    {},
    { quarantineOnCorrupt: true }
  );
  if (!colPhotosRead.found) return null;
  const sanitized: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(colPhotosRead.value)) {
    if (Array.isArray(v)) {
      sanitized[k] = Array.from(
        new Set(v.filter((id) => typeof id === "string"))
      );
    }
  }
  return sanitized;
}

export function loadStoredSmartCollections(
  storage: Storage
): StoredListLoadResult<SmartCollectionRecord> {
  const smartRead = safeReadJson<unknown[]>(
    storage,
    STORAGE_SMART_COLLECTIONS_KEY,
    isUnknownArray,
    [],
    { quarantineOnCorrupt: true }
  );
  if (!smartRead.found) {
    return { items: null, shouldPersist: false };
  }
  const valid: SmartCollectionRecord[] = [];
  let dropped = 0;
  for (const item of smartRead.value) {
    if (
      isValidSmartCollectionRecord(item) &&
      !item.isBuiltin &&
      !BUILTIN_SMART_COLLECTION_IDS.has(item.id)
    ) {
      valid.push({
        ...item,
        isBuiltin: false,
        photoCount: 0,
        rules: item.rules.map((r) => ({ ...r })),
        createdAt:
          typeof item.createdAt === "string"
            ? item.createdAt
            : new Date().toISOString(),
      });
    } else {
      dropped++;
    }
  }
  return { items: valid, shouldPersist: dropped > 0 };
}

export function loadStoredXmpCache(
  storage: Storage
): Record<string, string> | null {
  const xmpRead = safeReadJson<Record<string, unknown>>(
    storage,
    STORAGE_XMP_CACHE_KEY,
    (v): v is Record<string, unknown> =>
      typeof v === "object" && v !== null && !Array.isArray(v),
    {},
    { quarantineOnCorrupt: true }
  );
  if (!xmpRead.found) return null;
  const sanitizedXmp: Record<string, string> = {};
  for (const [k, v] of Object.entries(xmpRead.value)) {
    if (typeof v === "string") sanitizedXmp[k] = v;
  }
  return sanitizedXmp;
}

export function loadStoredExportPresets(
  storage: Storage
): StoredListLoadResult<ExportPresetRecord> {
  const exportPresetRead = safeReadJson<unknown[]>(
    storage,
    STORAGE_EXPORT_PRESETS_KEY,
    isUnknownArray,
    [],
    { quarantineOnCorrupt: true }
  );
  if (!exportPresetRead.found) {
    return { items: null, shouldPersist: false };
  }
  const valid: ExportPresetRecord[] = [];
  let dropped = 0;
  for (const item of exportPresetRead.value) {
    if (
      isValidExportPresetRecord(item) &&
      !item.isBuiltin &&
      !BUILT_IN_EXPORT_PRESET_IDS.has(item.id)
    ) {
      valid.push(cloneExportPreset({ ...item, isBuiltin: false }));
    } else {
      dropped++;
    }
  }
  return { items: valid, shouldPersist: dropped > 0 };
}

export function isStorageAlreadySeeded(storage: Storage | null): boolean {
  try {
    return storage?.getItem(STORAGE_SEEDED_KEY) === "true";
  } catch {
    return false;
  }
}
