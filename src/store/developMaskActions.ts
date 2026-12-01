import React from "react";
import {
  EditSettings,
  MAX_MASK_LAYERS,
  MaskAdjustmentKey,
  MaskLayer,
  MaskType,
  PhotoRecord,
} from "../types/darkknight";
import { PhotoHistory } from "../engine/historyStack";
import { PendingSliderCommit, StoreBridge, ToastMessage } from "./storeTypes";
import {
  buildAddedMaskEdits,
  buildDeletedMaskEdits,
  buildDuplicatedMaskEdits,
  buildMaskAdjustmentEdits,
  buildPatchedMaskEdits,
  buildResetMaskEdits,
  buildToggledMaskEdits,
} from "./developHelpers";

export interface DevelopMaskActionDeps {
  bridgeRef: React.MutableRefObject<StoreBridge>;
  pendingSliderRef: React.MutableRefObject<PendingSliderCommit | null>;
  getLivePhoto: (photoId?: string | null) => PhotoRecord | null;
  setPreviewEdits: React.Dispatch<React.SetStateAction<EditSettings | null>>;
  setActiveEditsSync: (entry: { photoId: string; edits: EditSettings } | null) => void;
  ensurePhotoHistorySync: (photo: PhotoRecord) => PhotoHistory;
  commitPendingSliderHistory: () => void;
  scheduleEditPersist: (photoId: string, edits: EditSettings) => void;
  applyDiscreteEdit: (
    photoId: string,
    label: string,
    nextRawEdits: EditSettings
  ) => boolean;
  showToast: (
    message: string,
    detail?: string,
    type?: ToastMessage["type"],
    isExport?: boolean
  ) => void;
}

export function createDevelopMaskActions(deps: DevelopMaskActionDeps) {
  const {
    bridgeRef,
    pendingSliderRef,
    getLivePhoto,
    setPreviewEdits,
    setActiveEditsSync,
    ensurePhotoHistorySync,
    commitPendingSliderHistory,
    scheduleEditPersist,
    applyDiscreteEdit,
    showToast,
  } = deps;

  const addMask = (type: MaskType): MaskLayer | null => {
    const current = getLivePhoto();
    if (!current) return null;
    if (current.edits.masks.length >= MAX_MASK_LAYERS) {
      showToast(
        `Maximum ${MAX_MASK_LAYERS} masks reached`,
        "Delete an existing mask layer to add another.",
        "info"
      );
      return null;
    }
    if (bridgeRef.current.isCropModeActive()) {
      bridgeRef.current.exitCropModeIfActive();
    }
    const res = buildAddedMaskEdits(current.edits, type);
    if (!res) return null;
    applyDiscreteEdit(current.id, res.label, res.edits);
    bridgeRef.current.activateMask(res.mask.id, true);
    return res.mask;
  };

  const updateMask = (
    maskId: string,
    patch: Partial<MaskLayer>,
    commitHistory = false,
    label = "Adjust Mask"
  ) => {
    const current = getLivePhoto();
    if (!current) return;
    const nextEdits = buildPatchedMaskEdits(current.edits, maskId, patch);
    if (!nextEdits) return;
    setPreviewEdits(null);
    ensurePhotoHistorySync(current);
    if (commitHistory) {
      applyDiscreteEdit(current.id, label, nextEdits);
    } else {
      setActiveEditsSync({ photoId: current.id, edits: nextEdits });
      scheduleEditPersist(current.id, nextEdits);
    }
  };

  const updateMaskAdjustment = (
    maskId: string,
    key: MaskAdjustmentKey,
    value: number
  ) => {
    const current = getLivePhoto();
    if (!current) return;
    const res = buildMaskAdjustmentEdits(current.edits, maskId, key, value);
    if (!res) return;

    setPreviewEdits(null);
    ensurePhotoHistorySync(current);
    const sliderKey = `mask:${maskId}:${key}`;
    if (
      pendingSliderRef.current &&
      (pendingSliderRef.current.photoId !== current.id ||
        pendingSliderRef.current.key !== sliderKey)
    ) {
      commitPendingSliderHistory();
    }

    setActiveEditsSync({ photoId: current.id, edits: res.edits });
    scheduleEditPersist(current.id, res.edits);

    if (pendingSliderRef.current) clearTimeout(pendingSliderRef.current.timer);
    const timer = setTimeout(() => commitPendingSliderHistory(), 350);
    pendingSliderRef.current = {
      photoId: current.id,
      key: sliderKey,
      label: res.label,
      edits: res.edits,
      timer,
    };
  };

  const toggleMaskEnabled = (maskId: string) => {
    const current = getLivePhoto();
    if (!current) return;
    const res = buildToggledMaskEdits(current.edits, maskId, "enabled");
    if (res) applyDiscreteEdit(current.id, res.label, res.edits);
  };

  const toggleMaskInverted = (maskId: string) => {
    const current = getLivePhoto();
    if (!current) return;
    const res = buildToggledMaskEdits(current.edits, maskId, "inverted");
    if (res) applyDiscreteEdit(current.id, res.label, res.edits);
  };

  const duplicateMask = (maskId: string): MaskLayer | null => {
    const current = getLivePhoto();
    if (!current) return null;
    if (current.edits.masks.length >= MAX_MASK_LAYERS) {
      showToast(
        `Maximum ${MAX_MASK_LAYERS} masks reached`,
        "Delete an existing mask layer to duplicate.",
        "info"
      );
      return null;
    }
    const res = buildDuplicatedMaskEdits(current.edits, maskId);
    if (!res) return null;
    applyDiscreteEdit(current.id, res.label, res.edits);
    bridgeRef.current.activateMask(res.mask.id, false);
    return res.mask;
  };

  const deleteMask = (maskId: string) => {
    const current = getLivePhoto();
    if (!current) return;
    const res = buildDeletedMaskEdits(current.edits, maskId);
    if (!res) return;
    applyDiscreteEdit(current.id, res.label, res.edits);
    if (bridgeRef.current.getActiveMaskId() === maskId) {
      bridgeRef.current.reconcileMaskSelection(res.edits);
    }
  };

  const resetMaskAdjustments = (maskId: string) => {
    const current = getLivePhoto();
    if (!current) return;
    const res = buildResetMaskEdits(current.edits, maskId);
    if (res) applyDiscreteEdit(current.id, res.label, res.edits);
  };

  return {
    addMask,
    updateMask,
    updateMaskAdjustment,
    toggleMaskEnabled,
    toggleMaskInverted,
    duplicateMask,
    deleteMask,
    resetMaskAdjustments,
  };
}
