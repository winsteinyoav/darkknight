import {
  CollectionPhotosInput, CollectionRecord, CreateCollectionInput, CreatePresetInput,
  CreateSmartCollectionInput, CreateSnapshotInput, KeywordRecord, PhotoRecord,
  PresetRecord, SmartCollectionRecord, SmartCollectionRule, SnapshotRecord,
  normalizeEditSettings, normalizeKeywordTag, normalizeKeywordsList,
} from "../../types/darkknight";
import { BUILTIN_PRESETS, BUILTIN_PRESET_IDS } from "../builtinPresets";
import type { StoredCollectionRecord } from "../../store/storageGuard";
import type { BrowserBackendState } from "./browserState";
import { createBrowserStudioHelperMethods } from "./browserStudioHelpers";
import { BUILTIN_SMART_COLLECTION_IDS, evaluateSmartCollection } from "./browserXmp";
import {
  BackendService, clonePreset, cloneRecord, cloneSnapshot, generateUuid, sortPresets,
} from "./types";

export type BrowserStudioMethods = Pick<
  BackendService,
  | "listPresets" | "createPreset" | "deletePreset"
  | "listSnapshots" | "createSnapshot" | "deleteSnapshot"
  | "listCollections" | "createCollection" | "deleteCollection" | "addToCollection" | "removeFromCollection"
  | "listKeywords" | "addKeywords" | "removeKeyword"
  | "listSmartCollections" | "createSmartCollection" | "deleteSmartCollection"
  | "exportXmpSidecar" | "importXmpSidecar"
  | "listExportPresets" | "createExportPreset" | "deleteExportPreset"
  | "backupCatalog" | "restoreCatalog" | "exportXmpSidecarsBatch"
  | "scanCatalogDuplicatesAndIntegrity" | "exportContactSheet"
  | "mergeHdrBracket"
>;

export function createBrowserStudioMethods(
  state: BrowserBackendState
): BrowserStudioMethods {
  return {
    async listPresets(): Promise<PresetRecord[]> {
      await state.ensureInitialized();
      return sortPresets([
        ...BUILTIN_PRESETS.map(clonePreset),
        ...state.userPresets.map(clonePreset),
      ]);
    },

    async createPreset(input: CreatePresetInput): Promise<PresetRecord> {
      await state.ensureInitialized();
      const trimmedName = input.name.trim().slice(0, 64);
      if (!trimmedName) throw new Error("Preset name cannot be empty");
      const trimmedCategory = input.category?.trim();
      const record: PresetRecord = {
        id: generateUuid(),
        name: trimmedName,
        category:
          trimmedCategory && trimmedCategory.length > 0 ? trimmedCategory : "User",
        isBuiltin: false,
        edits: normalizeEditSettings(input.edits),
        createdAt: new Date().toISOString(),
      };
      state.userPresets.push(record);
      state.persistPresets();
      return clonePreset(record);
    },

    async deletePreset(presetId: string): Promise<boolean> {
      await state.ensureInitialized();
      if (BUILTIN_PRESET_IDS.has(presetId)) {
        throw new Error("Cannot delete built-in preset");
      }
      const idx = state.userPresets.findIndex((p) => p.id === presetId);
      if (idx === -1) return false;
      state.userPresets.splice(idx, 1);
      state.persistPresets();
      return true;
    },

    async listSnapshots(photoId: string): Promise<SnapshotRecord[]> {
      await state.ensureInitialized();
      return state.snapshots
        .filter((s) => s.photoId === photoId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(cloneSnapshot);
    },

    async createSnapshot(input: CreateSnapshotInput): Promise<SnapshotRecord> {
      await state.ensureInitialized();
      if (!state.catalog.some((p) => p.id === input.photoId)) {
        throw new Error(`Photo not found: ${input.photoId}`);
      }
      const trimmedName = input.name.trim().slice(0, 64);
      if (!trimmedName) throw new Error("Snapshot name cannot be empty");
      const record: SnapshotRecord = {
        id: generateUuid(),
        photoId: input.photoId,
        name: trimmedName,
        edits: normalizeEditSettings(input.edits),
        createdAt: new Date().toISOString(),
      };
      state.snapshots.push(record);
      state.persistSnapshots();
      return cloneSnapshot(record);
    },

    async deleteSnapshot(snapshotId: string): Promise<boolean> {
      await state.ensureInitialized();
      const idx = state.snapshots.findIndex((s) => s.id === snapshotId);
      if (idx === -1) return false;
      state.snapshots.splice(idx, 1);
      state.persistSnapshots();
      return true;
    },

    async listCollections(): Promise<CollectionRecord[]> {
      await state.ensureInitialized();
      return state.collections
        .map((c) => state.toCollectionRecord(c))
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    async createCollection(
      input: CreateCollectionInput
    ): Promise<CollectionRecord> {
      await state.ensureInitialized();
      const trimmed = input.name.trim().slice(0, 64);
      if (!trimmed) throw new Error("Collection name cannot be empty");
      const created: StoredCollectionRecord = {
        id: generateUuid(),
        name: trimmed,
        createdAt: new Date().toISOString(),
      };
      state.collections.push(created);
      state.collectionPhotos[created.id] = [];
      state.persistCollections();
      return state.toCollectionRecord(created);
    },

    async deleteCollection(collectionId: string): Promise<boolean> {
      await state.ensureInitialized();
      const idx = state.collections.findIndex((c) => c.id === collectionId);
      if (idx === -1) return false;
      state.collections.splice(idx, 1);
      delete state.collectionPhotos[collectionId];
      state.persistCollections();
      return true;
    },

    async addToCollection(
      input: CollectionPhotosInput
    ): Promise<CollectionRecord> {
      await state.ensureInitialized();
      const col = state.collections.find((c) => c.id === input.collectionId);
      if (!col) throw new Error(`Collection not found: ${input.collectionId}`);
      const validIds = new Set(state.catalog.map((p) => p.id));
      const existing = new Set(state.collectionPhotos[col.id] ?? []);
      for (const pid of input.photoIds) {
        if (validIds.has(pid)) existing.add(pid);
      }
      state.collectionPhotos[col.id] = Array.from(existing);
      state.persistCollections();
      return state.toCollectionRecord(col);
    },

    async removeFromCollection(
      input: CollectionPhotosInput
    ): Promise<CollectionRecord> {
      await state.ensureInitialized();
      const col = state.collections.find((c) => c.id === input.collectionId);
      if (!col) throw new Error(`Collection not found: ${input.collectionId}`);
      const toRemove = new Set(input.photoIds);
      state.collectionPhotos[col.id] = (
        state.collectionPhotos[col.id] ?? []
      ).filter((id) => !toRemove.has(id));
      state.persistCollections();
      return state.toCollectionRecord(col);
    },

    async listKeywords(): Promise<KeywordRecord[]> {
      await state.ensureInitialized();
      const counts = new Map<string, number>();
      for (const photo of state.catalog) {
        for (const tag of normalizeKeywordsList(photo.keywords)) {
          counts.set(tag, (counts.get(tag) ?? 0) + 1);
        }
      }
      return Array.from(counts.entries())
        .map(([name, photoCount]) => ({ id: `kw-${name}`, name, photoCount }))
        .sort((a, b) =>
          b.photoCount !== a.photoCount
            ? b.photoCount - a.photoCount
            : a.name.localeCompare(b.name)
        );
    },

    async addKeywords(photoId: string, keywords: string[]): Promise<PhotoRecord> {
      await state.ensureInitialized();
      const idx = state.catalog.findIndex((p) => p.id === photoId);
      if (idx === -1) throw new Error(`Photo not found: ${photoId}`);
      const current = state.catalog[idx];
      const next: PhotoRecord = {
        ...current,
        keywords: normalizeKeywordsList([...(current.keywords ?? []), ...keywords]),
      };
      state.catalog[idx] = next;
      state.persist();
      return cloneRecord(next);
    },

    async removeKeyword(photoId: string, keyword: string): Promise<PhotoRecord> {
      await state.ensureInitialized();
      const idx = state.catalog.findIndex((p) => p.id === photoId);
      if (idx === -1) throw new Error(`Photo not found: ${photoId}`);
      const target = normalizeKeywordTag(keyword);
      const current = state.catalog[idx];
      const next: PhotoRecord = {
        ...current,
        keywords: normalizeKeywordsList(current.keywords).filter(
          (k) => k !== target
        ),
      };
      state.catalog[idx] = next;
      state.persist();
      return cloneRecord(next);
    },

    async listSmartCollections(): Promise<SmartCollectionRecord[]> {
      await state.ensureInitialized();
      return state.getAllSmartCollections();
    },

    async createSmartCollection(
      input: CreateSmartCollectionInput
    ): Promise<SmartCollectionRecord> {
      await state.ensureInitialized();
      const trimmedName = input.name.trim().slice(0, 64);
      if (!trimmedName) throw new Error("Smart collection name cannot be empty");
      if (!Array.isArray(input.rules) || input.rules.length === 0) {
        throw new Error("Smart collection must include at least one rule");
      }
      const sanitizedRules: SmartCollectionRule[] = input.rules.map((r) => ({
        field: r.field,
        op: r.op,
        value: String(r.value ?? "").trim(),
      }));
      const created: SmartCollectionRecord = {
        id: generateUuid(),
        name: trimmedName,
        matchMode: input.matchMode === "any" ? "any" : "all",
        rules: sanitizedRules,
        isBuiltin: false,
        photoCount: 0,
        createdAt: new Date().toISOString(),
      };
      state.userSmartCollections.push(created);
      state.persistSmartCollections();
      return {
        ...created,
        rules: created.rules.map((r) => ({ ...r })),
        photoCount: state.catalog.reduce(
          (acc, photo) => acc + (evaluateSmartCollection(photo, created) ? 1 : 0),
          0
        ),
      };
    },

    async deleteSmartCollection(smartCollectionId: string): Promise<boolean> {
      await state.ensureInitialized();
      if (BUILTIN_SMART_COLLECTION_IDS.has(smartCollectionId)) {
        throw new Error("Cannot delete built-in smart collection");
      }
      const idx = state.userSmartCollections.findIndex(
        (sc) => sc.id === smartCollectionId
      );
      if (idx === -1) return false;
      state.userSmartCollections.splice(idx, 1);
      state.persistSmartCollections();
      return true;
    },

    ...createBrowserStudioHelperMethods(state),
  };
}
