import React, {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
} from "react";
import {
  BatchEditUpdateItem, CopyGroupKey, EditClipboard, EditSettingKey, EditSettings,
  ExportPresetRecord, PhotoRecord, PresetRecord, SnapshotRecord,
  applyClipboardToEdits, areEditsEqual, createDefaultEditSettings, hasEdits, normalizeEditSettings,
} from "../types/darkknight";
import { AutoStyle } from "../engine/sceneAutoEnhance";
import { getPreferredAutoLook } from "../services/triageAutoEnhance";
import {
  PhotoHistory, canRedoHistory, canUndoHistory, createInitialHistory, pushHistory,
} from "../engine/historyStack";
import {
  AutoEnhanceSceneInfo, AutoEnhanceSession, DevelopContextValue, PendingSliderCommit,
} from "./storeTypes";
import { useStoreInternals, useUi } from "./UiContext";
import { useCatalog } from "./CatalogContext";
import { createDevelopEditActions } from "./developEditActions";
import { createDevelopMaskActions } from "./developMaskActions";
import { ActivePresetRecord, createDevelopMasteryActions } from "./developMasteryActions";
import {
  WorkflowCopyGroupKey,
  buildWorkflowClipboardEdits,
  createDevelopWorkflowActions,
} from "./developWorkflowActions";
import { createDevelopErgonomicsActions } from "./developErgonomicsActions";
import {
  getAutoSyncEnabled,
  loadCopySettingsPrefs,
} from "../components/CopySettingsModal";

const DevelopContext = createContext<DevelopContextValue | null>(null);
const EMPTY_HISTORY_ENTRIES: PhotoHistory["entries"] = [];

interface ActiveEditsEntry {
  photoId: string;
  edits: EditSettings;
}

export const DevelopProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const {
    backend, bridgeRef, setExportModalOpenRaw, setCopySettingsModalOpenRaw, showToast,
  } = useStoreInternals();
  const { activeModule } = useUi();
  const {
    selectedPhotoId, selectedPhoto: catalogSelectedPhoto, selectedPhotoIds,
  } = useCatalog();
  const selectedPhotoIdsRef = useRef<string[]>(selectedPhotoIds);
  selectedPhotoIdsRef.current = selectedPhotoIds;

  const [activeEditsState, setActiveEditsState] = useState<ActiveEditsEntry | null>(null);
  const [presets, setPresets] = useState<PresetRecord[]>([]);
  const [exportPresets, setExportPresets] = useState<ExportPresetRecord[]>([]);
  const [snapshots, setSnapshots] = useState<SnapshotRecord[]>([]);
  const [previewEdits, setPreviewEdits] = useState<EditSettings | null>(null);
  const [historyMap, setHistoryMap] = useState<Record<string, PhotoHistory>>({});
  const [clipboard, setClipboard] = useState<EditClipboard | null>(null);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [presetAmount, setPresetAmountState] = useState<number>(100);
  const [lastAutoEnhanceScene, setLastAutoEnhanceScene] = useState<AutoEnhanceSceneInfo | null>(null);
  const [autoEnhanceAmount, setAutoEnhanceAmountState] = useState<number>(100);
  const [autoEnhanceStyle, setAutoEnhanceStyleState] = useState<AutoStyle>(() => {
    const pref = getPreferredAutoLook();
    return pref === "bw" ? "balanced" : pref;
  });

  const activeEditsRef = useRef<ActiveEditsEntry | null>(activeEditsState);
  activeEditsRef.current = activeEditsState;
  const presetsRef = useRef<PresetRecord[]>(presets);
  presetsRef.current = presets;
  const activePresetRef = useRef<ActivePresetRecord | null>(null);
  const autoEnhanceSessionRef = useRef<AutoEnhanceSession | null>(null);
  const autoEnhanceStyleRef = useRef<AutoStyle>(autoEnhanceStyle);
  autoEnhanceStyleRef.current = autoEnhanceStyle;
  const historyMapRef = useRef<Record<string, PhotoHistory>>(historyMap);
  historyMapRef.current = historyMap;
  const clipboardRef = useRef<EditClipboard | null>(clipboard);
  clipboardRef.current = clipboard;
  const pendingEditsRef = useRef<
    Map<string, { timer: ReturnType<typeof setTimeout>; edits: EditSettings }>
  >(new Map());
  const pendingSliderRef = useRef<PendingSliderCommit | null>(null);
  const autoSyncInFlightRef = useRef<boolean>(false);

  const getLivePhoto = useCallback(
    (photoId?: string | null): PhotoRecord | null => {
      const id = photoId ?? bridgeRef.current.getSelectedPhotoId();
      const base = bridgeRef.current.findPhotoById(id);
      if (!base) return null;
      const active = activeEditsRef.current;
      return active && active.photoId === base.id ? { ...base, edits: active.edits } : base;
    },
    [bridgeRef]
  );

  const setActiveEditsSync = useCallback((entry: ActiveEditsEntry | null) => {
    activeEditsRef.current = entry;
    setActiveEditsState(entry);
  }, []);

  const syncPhotoToCatalog = useCallback(
    (photoId: string, edits: EditSettings) => {
      const base = bridgeRef.current.findPhotoById(photoId);
      if (base && !areEditsEqual(base.edits, edits)) {
        bridgeRef.current.patchLocalPhoto({ ...base, edits });
      }
    },
    [bridgeRef]
  );

  const setPhotoHistorySync = useCallback((photoId: string, next: PhotoHistory) => {
    historyMapRef.current = { ...historyMapRef.current, [photoId]: next };
    setHistoryMap(historyMapRef.current);
  }, []);

  const ensurePhotoHistorySync = useCallback(
    (photo: PhotoRecord): PhotoHistory => {
      const existing = historyMapRef.current[photo.id];
      if (existing) return existing;
      const initial = createInitialHistory(photo.edits);
      setPhotoHistorySync(photo.id, initial);
      return initial;
    },
    [setPhotoHistorySync]
  );

  const propagateAutoSyncIfActive = useCallback(
    (
      sourcePhotoId: string,
      prevEdits: EditSettings,
      nextEdits: EditSettings,
      label: string
    ) => {
      if (autoSyncInFlightRef.current || !getAutoSyncEnabled()) return;
      const selectedIds = selectedPhotoIdsRef.current;
      if (selectedIds.length < 2) return;

      const seen = new Set<string>();
      const targets: PhotoRecord[] = [];
      for (const id of selectedIds) {
        if (id && id !== sourcePhotoId && !seen.has(id)) {
          seen.add(id);
          const photo = getLivePhoto(id);
          if (photo) targets.push(photo);
        }
      }
      if (targets.length === 0) return;

      const prefs = loadCopySettingsPrefs();
      const prevNorm = normalizeEditSettings(prevEdits);
      const nextNorm = normalizeEditSettings(nextEdits);

      const changedKeys: EditSettingKey[] = prefs.keys.filter(
        (key) => Math.abs(nextNorm[key] - prevNorm[key]) > 1e-4
      );
      const changedGroups: WorkflowCopyGroupKey[] = prefs.groups.filter((group) => {
        const beforeSlice = buildWorkflowClipboardEdits(prevNorm, [], [group]);
        const afterSlice = buildWorkflowClipboardEdits(nextNorm, [], [group]);
        return JSON.stringify(beforeSlice) !== JSON.stringify(afterSlice);
      });

      if (changedKeys.length === 0 && changedGroups.length === 0) return;

      const sourcePhoto = getLivePhoto(sourcePhotoId);
      const clip: EditClipboard = {
        sourcePhotoId,
        sourcePhotoName: sourcePhoto?.fileName ?? sourcePhotoId,
        selectedKeys: changedKeys,
        selectedGroups:
          changedGroups.length > 0
            ? (changedGroups as CopyGroupKey[])
            : undefined,
        edits: buildWorkflowClipboardEdits(nextNorm, changedKeys, changedGroups),
      };

      const batchItems: BatchEditUpdateItem[] = [];
      autoSyncInFlightRef.current = true;
      try {
        for (const target of targets) {
          const merged = applyClipboardToEdits(target.edits, clip);
          if (areEditsEqual(target.edits, merged)) continue;
          bridgeRef.current.clearPendingEditsForPhoto(target.id);
          bridgeRef.current.patchLocalPhoto({ ...target, edits: merged });
          const baseHistory = ensurePhotoHistorySync(target);
          const nextHistory = pushHistory(baseHistory, `Auto Sync: ${label}`, merged);
          if (nextHistory !== baseHistory) setPhotoHistorySync(target.id, nextHistory);
          batchItems.push({ photoId: target.id, edits: merged });
        }
        if (batchItems.length > 0) {
          void backend
            .syncPhotoEditsBatch(batchItems)
            .then(() => {
              void bridgeRef.current.refreshSmartCollections();
            })
            .catch((err) => console.error("Auto Sync batch persist failed:", err));
        }
      } finally {
        autoSyncInFlightRef.current = false;
      }
    },
    [backend, bridgeRef, ensurePhotoHistorySync, getLivePhoto, setPhotoHistorySync]
  );

  const commitPendingSliderHistory = useCallback(() => {
    const pending = pendingSliderRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingSliderRef.current = null;

    const existing = historyMapRef.current[pending.photoId];
    const prevEdits =
      existing?.entries[existing.index]?.edits ??
      bridgeRef.current.findPhotoById(pending.photoId)?.edits ??
      createDefaultEditSettings();

    syncPhotoToCatalog(pending.photoId, pending.edits);
    const base = existing ?? createInitialHistory(createDefaultEditSettings());
    const next = pushHistory(base, pending.label, pending.edits);
    if (next !== base || !existing) setPhotoHistorySync(pending.photoId, next);
    propagateAutoSyncIfActive(pending.photoId, prevEdits, pending.edits, pending.label);
  }, [bridgeRef, propagateAutoSyncIfActive, setPhotoHistorySync, syncPhotoToCatalog]);

  const inFlightPersistRef = useRef<Map<string, Promise<void>>>(new Map());

  const persistEditsNow = useCallback(
    (photoId: string, edits: EditSettings) => {
      const existing = pendingEditsRef.current.get(photoId);
      if (existing) {
        clearTimeout(existing.timer);
        pendingEditsRef.current.delete(photoId);
      }
      const prevPhoto = bridgeRef.current.findPhotoById(photoId);
      const editedStateChanged = !prevPhoto || hasEdits(prevPhoto.edits) !== hasEdits(edits);
      const p = backend
        .updatePhotoEdits(photoId, edits)
        .then(() => {
          if (editedStateChanged) void bridgeRef.current.refreshSmartCollections();
        })
        .catch((err) => console.error("Failed to persist edits:", err))
        .finally(() => {
          if (inFlightPersistRef.current.get(photoId) === p) {
            inFlightPersistRef.current.delete(photoId);
          }
        });
      inFlightPersistRef.current.set(photoId, p);
    },
    [backend, bridgeRef]
  );

  const scheduleEditPersist = useCallback(
    (photoId: string, edits: EditSettings) => {
      const existing = pendingEditsRef.current.get(photoId);
      if (existing) clearTimeout(existing.timer);
      const timer = setTimeout(() => {
        pendingEditsRef.current.delete(photoId);
        const prevPhoto = bridgeRef.current.findPhotoById(photoId);
        const editedStateChanged = !prevPhoto || hasEdits(prevPhoto.edits) !== hasEdits(edits);
        syncPhotoToCatalog(photoId, edits);
        const p = backend
          .updatePhotoEdits(photoId, edits)
          .then(() => {
            if (editedStateChanged) void bridgeRef.current.refreshSmartCollections();
          })
          .catch((err) => console.error("Failed to persist edits:", err))
          .finally(() => {
            if (inFlightPersistRef.current.get(photoId) === p) {
              inFlightPersistRef.current.delete(photoId);
            }
          });
        inFlightPersistRef.current.set(photoId, p);
      }, 200);
      pendingEditsRef.current.set(photoId, { timer, edits });
    },
    [backend, bridgeRef, syncPhotoToCatalog]
  );

  const flushPendingEdits = useCallback(
    async (photoId?: string) => {
      commitPendingSliderHistory();
      const entries = photoId
        ? pendingEditsRef.current.has(photoId)
          ? [[photoId, pendingEditsRef.current.get(photoId)!] as const]
          : []
        : Array.from(pendingEditsRef.current.entries());

      if (entries.length > 0) {
        await Promise.all(
          entries.map(async ([id, entry]) => {
            clearTimeout(entry.timer);
            pendingEditsRef.current.delete(id);
            syncPhotoToCatalog(id, entry.edits);
            try {
              await backend.updatePhotoEdits(id, entry.edits);
            } catch (err) {
              console.error("Failed to persist edits:", err);
            }
          })
        );
      }

      // Await any in-flight discrete persistEditsNow writes (Presets, Auto-Enhance, Rotate, B&W)
      const activeWrites = photoId
        ? (inFlightPersistRef.current.get(photoId) ? [inFlightPersistRef.current.get(photoId)!] : [])
        : Array.from(inFlightPersistRef.current.values());
      if (activeWrites.length > 0) await Promise.all(activeWrites);

      // Clear activeEditsState once flushed so external Review Look/Auto-Level edits aren't overwritten on Edit return!
      if (!photoId || activeEditsRef.current?.photoId === photoId) {
        setActiveEditsSync(null);
      }
    },
    [backend, commitPendingSliderHistory, setActiveEditsSync, syncPhotoToCatalog]
  );

  const refreshPresets = useCallback(async () => {
    try {
      setPresets(await backend.listPresets());
    } catch (err) {
      console.error("Failed to load presets:", err);
    }
  }, [backend]);

  const refreshExportPresets = useCallback(async () => {
    try {
      setExportPresets(await backend.listExportPresets());
    } catch (err) {
      console.error("Failed to load export presets:", err);
    }
  }, [backend]);

  const refreshSnapshots = useCallback(
    async (photoId: string | null) => {
      if (!photoId) {
        setSnapshots((prev) => (prev.length === 0 ? prev : []));
        return;
      }
      try {
        const list = await backend.listSnapshots(photoId);
        if (bridgeRef.current.getSelectedPhotoId() === photoId) {
          setSnapshots((prev) => (prev.length === 0 && list.length === 0 ? prev : list));
        }
      } catch (err) {
        console.error("Failed to load snapshots:", err);
        setSnapshots((prev) => (prev.length === 0 ? prev : []));
      }
    },
    [backend, bridgeRef]
  );

  useEffect(() => {
    const onBeforeUnload = () => {
      for (const [id, entry] of pendingEditsRef.current.entries()) {
        clearTimeout(entry.timer);
        pendingEditsRef.current.delete(id);
        void backend.updatePhotoEdits(id, entry.edits);
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [backend]);

  useEffect(() => {
    return () => {
      if (pendingSliderRef.current) clearTimeout(pendingSliderRef.current.timer);
      for (const entry of pendingEditsRef.current.values()) clearTimeout(entry.timer);
    };
  }, []);

  const clearActivePreset = useCallback(() => {
    activePresetRef.current = null;
    setActivePresetId(null);
    setPresetAmountState(100);
  }, []);

  const clearAutoEnhanceScene = useCallback(() => {
    autoEnhanceSessionRef.current = null;
    setAutoEnhanceAmountState(100);
    setLastAutoEnhanceScene(null);
  }, []);

  const onPresetApplied = useCallback((photoId: string, preset: PresetRecord) => {
    activePresetRef.current = { photoId, preset };
    setActivePresetId(preset.id);
    setPresetAmountState(100);
  }, []);

  const onPresetDeleted = useCallback((presetId: string) => {
    if (activePresetRef.current?.preset.id === presetId) {
      activePresetRef.current = null;
      setActivePresetId(null);
      setPresetAmountState(100);
    }
  }, []);

  useEffect(() => {
    if (activeEditsRef.current && activeEditsRef.current.photoId !== selectedPhotoId) {
      setActiveEditsSync(null);
    }
    if (activePresetRef.current && activePresetRef.current.photoId !== selectedPhotoId) {
      clearActivePreset();
    }
    if (autoEnhanceSessionRef.current && autoEnhanceSessionRef.current.photoId !== selectedPhotoId) {
      autoEnhanceSessionRef.current = null;
      setAutoEnhanceAmountState(100);
    }
    setLastAutoEnhanceScene((prev) => (prev && prev.photoId === selectedPhotoId ? prev : null));
    if (!selectedPhotoId) {
      setSnapshots((prev) => (prev.length === 0 ? prev : []));
      bridgeRef.current.syncActiveMaskForPhoto(null);
      bridgeRef.current.syncActiveSpotForPhoto(null);
      return;
    }
    if (activeModule !== "develop") {
      return;
    }
    const photo = bridgeRef.current.findPhotoById(selectedPhotoId);
    if (photo) {
      ensurePhotoHistorySync(photo);
      bridgeRef.current.syncActiveMaskForPhoto(photo);
      bridgeRef.current.syncActiveSpotForPhoto(photo);
    }
    void refreshSnapshots(selectedPhotoId);
  }, [
    activeModule, selectedPhotoId, bridgeRef, clearActivePreset,
    ensurePhotoHistorySync, refreshSnapshots, setActiveEditsSync,
  ]);

  const applyDiscreteEdit = useCallback(
    (photoId: string, label: string, nextRawEdits: EditSettings): boolean => {
      commitPendingSliderHistory();
      setPreviewEdits(null);
      const current = getLivePhoto(photoId);
      if (!current) return false;

      const baseHistory = ensurePhotoHistorySync(current);
      const prevEdits = current.edits;
      const nextEdits = normalizeEditSettings(nextRawEdits);
      const changed = !areEditsEqual(prevEdits, nextEdits);

      if (bridgeRef.current.getSelectedPhotoId() === photoId) {
        setActiveEditsSync({ photoId, edits: nextEdits });
      }
      bridgeRef.current.patchLocalPhoto({ ...current, edits: nextEdits });
      persistEditsNow(photoId, nextEdits);

      const nextHistory = pushHistory(baseHistory, label, nextEdits);
      if (nextHistory !== baseHistory) setPhotoHistorySync(photoId, nextHistory);
      if (changed) {
        propagateAutoSyncIfActive(photoId, prevEdits, nextEdits, label);
      }
      return changed;
    },
    [
      bridgeRef, commitPendingSliderHistory, ensurePhotoHistorySync,
      getLivePhoto, persistEditsNow, propagateAutoSyncIfActive, setActiveEditsSync,
      setPhotoHistorySync,
    ]
  );

  const editActions = useMemo(
    () =>
      createDevelopEditActions({
        backend, bridgeRef, pendingEditsRef, pendingSliderRef, setPreviewEdits,
        setActiveEditsSync, setPhotoHistorySync, ensurePhotoHistorySync,
        getLivePhoto, commitPendingSliderHistory, persistEditsNow,
        scheduleEditPersist, applyDiscreteEdit, clearActivePreset, clearAutoEnhanceScene,
      }),
    [
      applyDiscreteEdit, backend, bridgeRef, clearActivePreset, clearAutoEnhanceScene,
      commitPendingSliderHistory, ensurePhotoHistorySync, getLivePhoto, persistEditsNow,
      scheduleEditPersist, setActiveEditsSync, setPhotoHistorySync,
    ]
  );

  const maskActions = useMemo(
    () =>
      createDevelopMaskActions({
        bridgeRef, pendingSliderRef, getLivePhoto, setPreviewEdits,
        setActiveEditsSync, ensurePhotoHistorySync, commitPendingSliderHistory,
        scheduleEditPersist, applyDiscreteEdit, showToast,
      }),
    [
      applyDiscreteEdit, bridgeRef, commitPendingSliderHistory,
      ensurePhotoHistorySync, getLivePhoto, scheduleEditPersist, setActiveEditsSync, showToast,
    ]
  );

  const masteryActions = useMemo(
    () =>
      createDevelopMasteryActions({
        backend, bridgeRef, presetsRef, activePresetRef, pendingSliderRef,
        setActivePresetId, setPresetAmountState, setPreviewEdits,
        setActiveEditsSync, ensurePhotoHistorySync, getLivePhoto,
        commitPendingSliderHistory, scheduleEditPersist, refreshPresets,
        applyDiscreteEdit, showToast,
      }),
    [
      applyDiscreteEdit, backend, bridgeRef, commitPendingSliderHistory,
      ensurePhotoHistorySync, getLivePhoto, refreshPresets, scheduleEditPersist,
      setActiveEditsSync, showToast,
    ]
  );

  const workflowActions = useMemo(
    () =>
      createDevelopWorkflowActions({
        backend, bridgeRef, clipboardRef, autoEnhanceSessionRef, autoEnhanceStyleRef,
        pendingSliderRef, setClipboard, setPreviewEdits,
        setExportModalOpenRaw, setCopySettingsModalOpenRaw, setActiveEditsSync,
        setPhotoHistorySync, ensurePhotoHistorySync, getLivePhoto,
        commitPendingSliderHistory, flushPendingEdits, scheduleEditPersist,
        refreshPresets, refreshSnapshots, applyDiscreteEdit, showToast,
        onPresetApplied, onPresetDeleted, setLastAutoEnhanceScene,
        setAutoEnhanceAmountState, setAutoEnhanceStyleState,
      }),
    [
      applyDiscreteEdit, backend, bridgeRef, commitPendingSliderHistory,
      ensurePhotoHistorySync, flushPendingEdits, getLivePhoto, onPresetApplied,
      onPresetDeleted, refreshPresets, refreshSnapshots, scheduleEditPersist,
      setActiveEditsSync, setCopySettingsModalOpenRaw, setExportModalOpenRaw,
      setPhotoHistorySync, showToast,
    ]
  );

  const ergonomicsActions = useMemo(
    () =>
      createDevelopErgonomicsActions({
        backend, bridgeRef, getLivePhoto, applyDiscreteEdit, refreshExportPresets, showToast,
      }),
    [applyDiscreteEdit, backend, bridgeRef, getLivePhoto, refreshExportPresets, showToast]
  );

  // Register develop bridge hooks synchronously
  bridgeRef.current.getSelectedPhotoIds = () => selectedPhotoIdsRef.current;
  bridgeRef.current.flushPendingEdits = flushPendingEdits;
  bridgeRef.current.commitPendingSliderHistory = commitPendingSliderHistory;
  bridgeRef.current.clearPreviewEdits = () => setPreviewEdits(null);
  bridgeRef.current.prepareCropMode = () => {
    const current = getLivePhoto();
    if (!current) return false;
    commitPendingSliderHistory();
    ensurePhotoHistorySync(current);
    setPreviewEdits(null);
    return true;
  };
  bridgeRef.current.finalizeCropMode = () => {
    commitPendingSliderHistory();
    const current = getLivePhoto();
    if (!current) return;
    const history = ensurePhotoHistorySync(current);
    const latest = history.entries[history.index];
    if (!latest || !areEditsEqual(latest.edits, current.edits)) {
      const nextHistory = pushHistory(history, "Crop & Straighten", current.edits);
      if (nextHistory !== history) setPhotoHistorySync(current.id, nextHistory);
      syncPhotoToCatalog(current.id, current.edits);
      persistEditsNow(current.id, current.edits);
    }
  };
  bridgeRef.current.getSelectedPhotoMasks = () => getLivePhoto()?.edits.masks ?? null;
  bridgeRef.current.getSelectedPhotoSpots = () => getLivePhoto()?.edits.spots ?? null;
  bridgeRef.current.clearPendingEditsForPhoto = (photoId: string) => {
    if (pendingSliderRef.current?.photoId === photoId) {
      clearTimeout(pendingSliderRef.current.timer);
      pendingSliderRef.current = null;
    }
    const pending = pendingEditsRef.current.get(photoId);
    if (pending) {
      clearTimeout(pending.timer);
      pendingEditsRef.current.delete(photoId);
    }
    if (activeEditsRef.current?.photoId === photoId) setActiveEditsSync(null);
  };
  bridgeRef.current.evictPhotoHistory = (photoId: string) => {
    const nextHist = { ...historyMapRef.current };
    delete nextHist[photoId];
    historyMapRef.current = nextHist;
    setHistoryMap(nextHist);
  };
  bridgeRef.current.refreshPresets = refreshPresets;
  bridgeRef.current.refreshExportPresets = refreshExportPresets;

  const selectedPhoto = useMemo<PhotoRecord | null>(() => {
    if (!catalogSelectedPhoto) return null;
    if (activeEditsState && activeEditsState.photoId === catalogSelectedPhoto.id) {
      return { ...catalogSelectedPhoto, edits: activeEditsState.edits };
    }
    return catalogSelectedPhoto;
  }, [catalogSelectedPhoto, activeEditsState]);

  const activeEdits = selectedPhoto?.edits ?? null;
  const selectedPhotoCount = selectedPhotoIds.length;
  const activeHistory = selectedPhotoId ? historyMap[selectedPhotoId] : undefined;
  const historyEntries = activeHistory?.entries ?? EMPTY_HISTORY_ENTRIES;
  const historyIndex = activeHistory?.index ?? 0;
  const canUndo = canUndoHistory(activeHistory);
  const canRedo = canRedoHistory(activeHistory);

  const value = useMemo<DevelopContextValue>(
    () => ({
      activeEdits, selectedPhoto, selectedPhotoCount, presets, exportPresets, snapshots, previewEdits,
      historyEntries, historyIndex, canUndo, canRedo, clipboard,
      activePresetId, presetAmount, lastAutoEnhanceScene, autoEnhanceAmount, autoEnhanceStyle,
      flushPendingEdits, setPreviewEdits, refreshExportPresets,
      ...editActions, ...maskActions, ...masteryActions, ...workflowActions, ...ergonomicsActions,
    }),
    [
      activeEdits, selectedPhoto, selectedPhotoCount, presets, exportPresets, snapshots, previewEdits,
      historyEntries, historyIndex, canUndo, canRedo, clipboard,
      activePresetId, presetAmount, lastAutoEnhanceScene, autoEnhanceAmount, autoEnhanceStyle,
      flushPendingEdits, refreshExportPresets, editActions, maskActions, masteryActions,
      workflowActions, ergonomicsActions,
    ]
  );

  return <DevelopContext.Provider value={value}>{children}</DevelopContext.Provider>;
};

export function useDevelop(): DevelopContextValue {
  const ctx = useContext(DevelopContext);
  if (!ctx) throw new Error("useDevelop must be used inside DarkKnightProvider");
  return ctx;
}

export const useDevelopStore = useDevelop;
