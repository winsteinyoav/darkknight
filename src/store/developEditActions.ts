import React from "react";
import { markAutoEnhanceHandled } from "../services/triageAutoEnhance";
import {
  CAMERA_PROFILE_LABELS,
  CameraProfile,
  DEFAULT_EDIT_SETTINGS,
  EditSettingKey,
  EditSettings,
  PhotoRecord,
  createDefaultEditSettings,
  formatEditValue,
  hasEdits,
  normalizeCameraProfile,
  normalizeEditSettings,
} from "../types/darkknight";
import {
  PhotoHistory,
  canRedoHistory,
  canUndoHistory,
  jumpHistory,
  pushHistory,
  stepRedo,
  stepUndo,
} from "../engine/historyStack";
import { BackendService } from "../services/backend";
import {
  PendingSliderCommit,
  StoreBridge,
  getSliderLabel,
} from "./storeTypes";

export interface DevelopEditActionDeps {
  backend: BackendService;
  bridgeRef: React.MutableRefObject<StoreBridge>;
  pendingEditsRef: React.MutableRefObject<
    Map<string, { timer: ReturnType<typeof setTimeout>; edits: EditSettings }>
  >;
  pendingSliderRef: React.MutableRefObject<PendingSliderCommit | null>;
  setPreviewEdits: React.Dispatch<React.SetStateAction<EditSettings | null>>;
  setActiveEditsSync: (
    entry: { photoId: string; edits: EditSettings } | null
  ) => void;
  setPhotoHistorySync: (photoId: string, next: PhotoHistory) => void;
  ensurePhotoHistorySync: (photo: PhotoRecord) => PhotoHistory;
  getLivePhoto: (photoId?: string | null) => PhotoRecord | null;
  commitPendingSliderHistory: () => void;
  persistEditsNow: (photoId: string, edits: EditSettings) => void;
  scheduleEditPersist: (photoId: string, edits: EditSettings) => void;
  applyDiscreteEdit: (
    photoId: string,
    label: string,
    nextRawEdits: EditSettings
  ) => boolean;
  clearActivePreset: () => void;
  clearAutoEnhanceScene: () => void;
}

export function createDevelopEditActions(deps: DevelopEditActionDeps) {
  const {
    backend,
    bridgeRef,
    pendingEditsRef,
    pendingSliderRef,
    setPreviewEdits,
    setActiveEditsSync,
    setPhotoHistorySync,
    ensurePhotoHistorySync,
    getLivePhoto,
    commitPendingSliderHistory,
    persistEditsNow,
    scheduleEditPersist,
    applyDiscreteEdit,
    clearActivePreset,
    clearAutoEnhanceScene,
  } = deps;

  const setEditValue = (key: EditSettingKey, value: number) => {
    const current = getLivePhoto();
    if (!current) return;
    markAutoEnhanceHandled(current.id);

    setPreviewEdits(null);
    ensurePhotoHistorySync(current);

    if (
      pendingSliderRef.current &&
      (pendingSliderRef.current.photoId !== current.id ||
        pendingSliderRef.current.key !== key)
    ) {
      commitPendingSliderHistory();
    }

    const nextEdits = normalizeEditSettings({ ...current.edits, [key]: value });
    setActiveEditsSync({ photoId: current.id, edits: nextEdits });
    scheduleEditPersist(current.id, nextEdits);

    if (pendingSliderRef.current) clearTimeout(pendingSliderRef.current.timer);
    const label = `${getSliderLabel(key)} ${formatEditValue(key, nextEdits[key])}`;
    const timer = setTimeout(() => commitPendingSliderHistory(), 350);
    pendingSliderRef.current = {
      photoId: current.id,
      key,
      label,
      edits: nextEdits,
      timer,
    };
  };

  const setCameraProfile = (profile: CameraProfile) => {
    const current = getLivePhoto();
    if (!current) return;
    const normalized = normalizeCameraProfile(profile);
    if (current.edits.cameraProfile === normalized) return;
    const nextEdits = normalizeEditSettings({
      ...current.edits,
      cameraProfile: normalized,
    });
    applyDiscreteEdit(
      current.id,
      `Profile: ${CAMERA_PROFILE_LABELS[normalized]}`,
      nextEdits
    );
  };

  const commitSliderEdit = () => commitPendingSliderHistory();

  const resetSingleEdit = (key: EditSettingKey) => {
    const current = getLivePhoto();
    if (!current) return;
    const defaultVal = DEFAULT_EDIT_SETTINGS[key];
    if (Math.abs(current.edits[key] - defaultVal) < 1e-4) return;
    applyDiscreteEdit(
      current.id,
      `Reset ${getSliderLabel(key)}`,
      normalizeEditSettings({ ...current.edits, [key]: defaultVal })
    );
  };

  const resetAllEdits = async () => {
    const current = getLivePhoto();
    if (!current) return;
    markAutoEnhanceHandled(current.id);
    commitPendingSliderHistory();
    setPreviewEdits(null);
    const pending = pendingEditsRef.current.get(current.id);
    if (pending) {
      clearTimeout(pending.timer);
      pendingEditsRef.current.delete(current.id);
    }

    const baseHistory = ensurePhotoHistorySync(current);
    const zeroEdits = createDefaultEditSettings();
    if (hasEdits(current.edits)) {
      setPhotoHistorySync(
        current.id,
        pushHistory(baseHistory, "Reset All", zeroEdits)
      );
    }
    setActiveEditsSync({ photoId: current.id, edits: zeroEdits });
    bridgeRef.current.patchLocalPhoto({ ...current, edits: zeroEdits });
    bridgeRef.current.clearMaskState();
    bridgeRef.current.clearSpotState();
    clearActivePreset();
    clearAutoEnhanceScene();

    try {
      const updated = await backend.resetPhotoEdits(current.id);
      if (bridgeRef.current.getSelectedPhotoId() === current.id) {
        setActiveEditsSync({ photoId: updated.id, edits: updated.edits });
      }
      bridgeRef.current.patchLocalPhoto(updated);
      bridgeRef.current.resetBeforeAfterMode();
      await bridgeRef.current.refreshSmartCollections();
    } catch (err) {
      console.error("Failed to reset edits:", err);
    }
  };

  const applyHistoryTransition = (
    step: (h: PhotoHistory) => PhotoHistory | null
  ): boolean => {
    const current = getLivePhoto();
    if (!current) return false;
    commitPendingSliderHistory();
    setPreviewEdits(null);
    const history = ensurePhotoHistorySync(current);
    const nextHistory = step(history);
    if (!nextHistory || nextHistory === history) return false;

    const restoredEdits = nextHistory.entries[nextHistory.index].edits;
    setPhotoHistorySync(current.id, nextHistory);
    setActiveEditsSync({ photoId: current.id, edits: restoredEdits });
    bridgeRef.current.patchLocalPhoto({ ...current, edits: restoredEdits });
    bridgeRef.current.reconcileMaskSelection(restoredEdits);
    bridgeRef.current.reconcileSpotSelection(restoredEdits);
    persistEditsNow(current.id, restoredEdits);
    return true;
  };

  const undo = () =>
    applyHistoryTransition((h) => (canUndoHistory(h) ? stepUndo(h) : null));
  const redo = () =>
    applyHistoryTransition((h) => (canRedoHistory(h) ? stepRedo(h) : null));
  const jumpToHistory = (idx: number) =>
    applyHistoryTransition((h) => jumpHistory(h, idx));

  const updateEditPatch = (
    patch: Partial<EditSettings>,
    label = "Edit Adjustment",
    commitHistory = false
  ) => {
    const current = getLivePhoto();
    if (!current) return;
    markAutoEnhanceHandled(current.id);
    setPreviewEdits(null);
    ensurePhotoHistorySync(current);
    const nextEdits = normalizeEditSettings({ ...current.edits, ...patch });
    if (commitHistory) {
      applyDiscreteEdit(current.id, label, nextEdits);
    } else {
      setActiveEditsSync({ photoId: current.id, edits: nextEdits });
      scheduleEditPersist(current.id, nextEdits);
    }
  };

  const setCropRect = (
    rect: { cropX: number; cropY: number; cropW: number; cropH: number },
    commitHistory = false
  ) => updateEditPatch(rect, "Crop", commitHistory);

  return {
    setEditValue,
    setCameraProfile,
    commitSliderEdit,
    resetSingleEdit,
    resetAllEdits,
    undo,
    redo,
    jumpToHistory,
    updateEditPatch,
    setCropRect,
  };
}
