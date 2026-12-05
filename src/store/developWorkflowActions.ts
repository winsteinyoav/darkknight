import React from "react";
import {
  BatchExportOptions, BatchExportResult, CopyGroupKey, EditClipboard, EditSettingKey,
  EditSettings, ExportOptions, ExportResult, PhotoRecord, PresetRecord, SnapshotRecord,
  XmpSidecarResult, applyClipboardToEdits, normalizeEditSettings,
} from "../types/darkknight";
import { computeAutoEnhanceWithScene, computeAutoTone } from "../engine/autoTone";
import { AUTO_STYLE_LABELS, AutoStyle } from "../engine/sceneAutoEnhance";
import { PhotoHistory, pushHistory } from "../engine/historyStack";
import { BackendService } from "../services/backend";
import {
  getLastExportDeliveryOutcome,
  getPendingNativeShare,
} from "../services/backend/mobileShareExport";
import { getSourceAnalysisBuffer } from "../services/sourceAnalysisChannel";
import { getCurrentSourceHistogram } from "./histogramChannel";
import {
  AutoEnhanceSceneInfo, AutoEnhanceSession, ExtendedCopyGroupKey,
  PendingSliderCommit, StoreBridge, ToastMessage,
} from "./storeTypes";
import {
  buildResetColorGradingEdits, buildResetCropEdits, buildResetDetailGrainEdits,
  buildResetEffectsEdits, buildResetHslEdits, buildResetLensCorrectionsEdits,
  buildResetToneCurveEdits, buildRotatedEdits,
} from "./developHelpers";
import {
  AUTO_ENHANCE_INT_KEYS, buildSprint1To8ClipboardEdits, buildSyncedPhotoEdits,
  createDevelopBatchSyncActions, interpolateAutoEnhanceEdits,
} from "./developBatchSyncActions";

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export type { ExtendedCopyGroupKey };
export {
  AUTO_ENHANCE_INT_KEYS,
  buildSprint1To8ClipboardEdits,
  buildSyncedPhotoEdits,
  interpolateAutoEnhanceEdits,
};

export interface DevelopWorkflowActionDeps {
  backend: BackendService;
  bridgeRef: React.MutableRefObject<StoreBridge>;
  clipboardRef: React.MutableRefObject<EditClipboard | null>;
  autoEnhanceSessionRef: React.MutableRefObject<AutoEnhanceSession | null>;
  autoEnhanceStyleRef: React.MutableRefObject<AutoStyle>;
  pendingSliderRef: React.MutableRefObject<PendingSliderCommit | null>;
  setClipboard: React.Dispatch<React.SetStateAction<EditClipboard | null>>;
  setPreviewEdits: React.Dispatch<React.SetStateAction<EditSettings | null>>;
  setExportModalOpenRaw: React.Dispatch<React.SetStateAction<boolean>>;
  setCopySettingsModalOpenRaw: React.Dispatch<React.SetStateAction<boolean>>;
  setActiveEditsSync: (entry: { photoId: string; edits: EditSettings } | null) => void;
  setPhotoHistorySync: (photoId: string, next: PhotoHistory) => void;
  ensurePhotoHistorySync: (photo: PhotoRecord) => PhotoHistory;
  getLivePhoto: (photoId?: string | null) => PhotoRecord | null;
  commitPendingSliderHistory: () => void;
  flushPendingEdits: (photoId?: string) => Promise<void>;
  scheduleEditPersist: (photoId: string, edits: EditSettings) => void;
  refreshPresets: () => Promise<void>;
  refreshSnapshots: (photoId: string | null) => Promise<void>;
  applyDiscreteEdit: (photoId: string, label: string, nextRawEdits: EditSettings) => boolean;
  showToast: (
    message: string,
    detail?: string,
    type?: ToastMessage["type"],
    isExport?: boolean
  ) => void;
  onPresetApplied: (photoId: string, preset: PresetRecord) => void;
  onPresetDeleted: (presetId: string) => void;
  setLastAutoEnhanceScene: (info: AutoEnhanceSceneInfo | null) => void;
  setAutoEnhanceAmountState: React.Dispatch<React.SetStateAction<number>>;
  setAutoEnhanceStyleState: React.Dispatch<React.SetStateAction<AutoStyle>>;
}

export function createDevelopWorkflowActions(deps: DevelopWorkflowActionDeps) {
  const {
    backend, bridgeRef, clipboardRef, autoEnhanceSessionRef, autoEnhanceStyleRef, pendingSliderRef,
    setClipboard, setPreviewEdits, setExportModalOpenRaw, setCopySettingsModalOpenRaw,
    setActiveEditsSync, setPhotoHistorySync, ensurePhotoHistorySync, getLivePhoto,
    commitPendingSliderHistory, flushPendingEdits, scheduleEditPersist,
    refreshPresets, refreshSnapshots, applyDiscreteEdit, showToast,
    onPresetApplied, onPresetDeleted, setLastAutoEnhanceScene, setAutoEnhanceAmountState,
    setAutoEnhanceStyleState,
  } = deps;

  const { syncSettingsToSelectedPhotos } = createDevelopBatchSyncActions({
    backend, bridgeRef, setCopySettingsModalOpenRaw, setPhotoHistorySync,
    ensurePhotoHistorySync, getLivePhoto, commitPendingSliderHistory,
    flushPendingEdits, showToast,
  });

  const applyTransform = (label: string, fn: (edits: EditSettings) => EditSettings | null) => {
    const current = getLivePhoto();
    if (!current) return;
    const next = fn(current.edits);
    if (next) applyDiscreteEdit(current.id, label, next);
  };

  const applyPreset = (preset: PresetRecord) => {
    const id = bridgeRef.current.getSelectedPhotoId();
    if (!id) return;
    onPresetApplied(id, preset);
    applyDiscreteEdit(id, `Preset: ${preset.name}`, preset.edits);
  };

  const createUserPreset = async (name: string): Promise<PresetRecord | null> => {
    const current = getLivePhoto();
    if (!current) return null;
    await flushPendingEdits(current.id);
    try {
      const created = await backend.createPreset({ name, category: "User", edits: current.edits });
      await refreshPresets();
      showToast(`Saved preset "${created.name}"`, undefined, "success");
      return created;
    } catch (err) {
      showToast("Failed to save preset", errMsg(err), "error");
      return null;
    }
  };

  const deleteUserPreset = async (presetId: string): Promise<boolean> => {
    try {
      const deleted = await backend.deletePreset(presetId);
      if (deleted) {
        onPresetDeleted(presetId);
        setPreviewEdits(null);
        await refreshPresets();
        showToast("Deleted custom preset", undefined, "info");
      }
      return deleted;
    } catch (err) {
      showToast("Could not delete preset", errMsg(err), "error");
      return false;
    }
  };

  const createPhotoSnapshot = async (name: string): Promise<SnapshotRecord | null> => {
    const current = getLivePhoto();
    if (!current) return null;
    await flushPendingEdits(current.id);
    try {
      const created = await backend.createSnapshot({
        photoId: current.id, name, edits: current.edits,
      });
      await refreshSnapshots(current.id);
      showToast(`Saved snapshot "${created.name}"`, undefined, "success");
      return created;
    } catch (err) {
      showToast("Failed to create snapshot", errMsg(err), "error");
      return null;
    }
  };

  const deletePhotoSnapshot = async (snapshotId: string): Promise<boolean> => {
    try {
      const deleted = await backend.deleteSnapshot(snapshotId);
      if (deleted) {
        await refreshSnapshots(bridgeRef.current.getSelectedPhotoId());
        showToast("Deleted snapshot", undefined, "info");
      }
      return deleted;
    } catch (err) {
      showToast("Failed to delete snapshot", errMsg(err), "error");
      return false;
    }
  };

  const applySnapshot = (snapshot: SnapshotRecord) => {
    const id = bridgeRef.current.getSelectedPhotoId();
    if (id) applyDiscreteEdit(id, `Snapshot: ${snapshot.name}`, snapshot.edits);
  };

  const applyAutoTone = () => {
    const current = getLivePhoto();
    const srcHist = getCurrentSourceHistogram();
    if (!current || !srcHist) return;
    applyDiscreteEdit(current.id, "Auto Tone", computeAutoTone(srcHist, current.edits));
  };

  const runAutoEnhanceForStyle = (style: AutoStyle, preserveAmount = false) => {
    const current = getLivePhoto();
    const srcHist = getCurrentSourceHistogram();
    const srcRgba = current ? getSourceAnalysisBuffer(current.id) : null;
    if (!current || (!srcHist && !srcRgba)) return;

    const existing = autoEnhanceSessionRef.current;
    const rawBaseline =
      existing && existing.photoId === current.id
        ? existing.baselineEdits
        : normalizeEditSettings(current.edits);
    // Clear Inbox B&W override when switching to a color Auto-Enhance style in Develop
    const baselineEdits = rawBaseline.bwEnabled
      ? { ...rawBaseline, bwEnabled: false }
      : rawBaseline;

    const fallbackHist = srcHist ?? {
      r: new Uint32Array(256), g: new Uint32Array(256), b: new Uint32Array(256),
      luma: new Uint32Array(256), maxCount: 1, pixelCount: 0,
    };
    const result = computeAutoEnhanceWithScene(fallbackHist, baselineEdits, null, srcRgba, style);
    const targetEdits = normalizeEditSettings({ ...result.edits, bwEnabled: false });
    const amount = preserveAmount && existing && existing.photoId === current.id ? existing.amount : 100;
    const appliedEdits =
      amount === 100
        ? targetEdits
        : interpolateAutoEnhanceEdits(baselineEdits, targetEdits, amount);
    const label = style === "balanced" ? "Auto Enhance" : `Auto Enhance (${AUTO_STYLE_LABELS[style]})`;

    applyDiscreteEdit(current.id, label, appliedEdits);
    autoEnhanceSessionRef.current = {
      photoId: current.id, baselineEdits, targetEdits,
      amount, scene: result.scene, label: result.sceneLabel, style,
    };
    setAutoEnhanceAmountState(amount);
    setLastAutoEnhanceScene({ photoId: current.id, scene: result.scene, label: result.sceneLabel, style });
  };

  const applyAutoEnhance = () => {
    runAutoEnhanceForStyle(autoEnhanceStyleRef.current, false);
  };

  const setAutoEnhanceStyle = (style: AutoStyle) => {
    autoEnhanceStyleRef.current = style;
    setAutoEnhanceStyleState(style);
    const current = getLivePhoto();
    if (!current) return;
    const existing = autoEnhanceSessionRef.current;
    // Always apply the selected style immediately (even when entering Edit directly from Review!)
    runAutoEnhanceForStyle(style, Boolean(existing && existing.photoId === current.id));
  };

  const setAutoEnhanceAmount = (rawAmount: number, commit = false) => {
    const current = getLivePhoto();
    const session = autoEnhanceSessionRef.current;
    if (!current || !session || session.photoId !== current.id) return;

    const clamped = Math.round(
      Math.min(150, Math.max(0, Number.isFinite(rawAmount) ? rawAmount : 100))
    );
    session.amount = clamped;
    setAutoEnhanceAmountState(clamped);
    setPreviewEdits(null);
    ensurePhotoHistorySync(current);

    const nextEdits = interpolateAutoEnhanceEdits(
      session.baselineEdits, session.targetEdits, clamped
    );
    const label = `Auto Enhance Amount ${clamped}%`;

    if (commit) {
      if (
        pendingSliderRef.current &&
        pendingSliderRef.current.photoId === current.id &&
        pendingSliderRef.current.key === "autoEnhanceAmount"
      ) {
        clearTimeout(pendingSliderRef.current.timer);
        pendingSliderRef.current = null;
      }
      applyDiscreteEdit(current.id, label, nextEdits);
      return;
    }

    if (
      pendingSliderRef.current &&
      (pendingSliderRef.current.photoId !== current.id ||
        pendingSliderRef.current.key !== "autoEnhanceAmount")
    ) {
      commitPendingSliderHistory();
    }

    setActiveEditsSync({ photoId: current.id, edits: nextEdits });
    scheduleEditPersist(current.id, nextEdits);
    if (pendingSliderRef.current) clearTimeout(pendingSliderRef.current.timer);
    pendingSliderRef.current = {
      photoId: current.id, key: "autoEnhanceAmount", label, edits: nextEdits,
      timer: setTimeout(() => commitPendingSliderHistory(), 350),
    };
  };

  const copySettings = (
    selectedKeys: EditSettingKey[],
    selectedGroups: readonly ExtendedCopyGroupKey[] = []
  ) => {
    const current = getLivePhoto();
    const totalSelected = selectedKeys.length + selectedGroups.length;
    if (!current || totalSelected === 0) return;

    const nextClipboard: EditClipboard = {
      sourcePhotoId: current.id,
      sourcePhotoName: current.fileName,
      selectedKeys: [...selectedKeys],
      selectedGroups: selectedGroups.length > 0 ? ([...selectedGroups] as CopyGroupKey[]) : undefined,
      edits: buildSprint1To8ClipboardEdits(current.edits, selectedKeys, selectedGroups),
    };
    clipboardRef.current = nextClipboard;
    setClipboard(nextClipboard);
    setCopySettingsModalOpenRaw(false);
    showToast(
      `Copied ${totalSelected} setting${totalSelected === 1 ? "" : "s"} from ${current.fileName}`,
      "Press Ctrl+Shift+V on another photo to paste",
      "success"
    );
  };

  const pasteSettings = () => {
    const clip = clipboardRef.current;
    const current = getLivePhoto();
    if (!clip || !current) return;
    const merged = applyClipboardToEdits(current.edits, clip);
    applyDiscreteEdit(current.id, "Paste Settings", merged);
    bridgeRef.current.reconcileMaskSelection(merged);
    bridgeRef.current.reconcileSpotSelection(merged);
    const total = clip.selectedKeys.length + (clip.selectedGroups?.length ?? 0);
    showToast(
      `Pasted ${total} setting${total === 1 ? "" : "s"} onto ${current.fileName}`,
      `From ${clip.sourcePhotoName}`,
      "success"
    );
  };

  const exportSelectedPhoto = async (options: ExportOptions): Promise<ExportResult | null> => {
    const targetId = bridgeRef.current.getSelectedPhotoId();
    if (!targetId) return null;
    await flushPendingEdits(targetId);
    try {
      const result = await backend.exportPhoto(targetId, options);
      if (getPendingNativeShare()) {
        showToast("Photo ready", "Tap Save / Share below to save to Photos", "info", true);
        return result;
      }
      setExportModalOpenRaw(false);
      if (getLastExportDeliveryOutcome() === "cancelled") {
        showToast("Share cancelled", result.outputPath, "info");
        return result;
      }
      showToast(
        `Exported ${result.format.toUpperCase()} (${result.width} × ${result.height} px)`,
        `${result.outputPath} • ${(result.fileSize / 1024).toFixed(1)} KB`,
        "success",
        true
      );
      return result;
    } catch (err) {
      showToast("Export failed", errMsg(err), "error");
      return null;
    }
  };

  const exportBatchPhotos = async (
    options: BatchExportOptions
  ): Promise<BatchExportResult | null> => {
    if (!options.photoIds || options.photoIds.length === 0) return null;
    await Promise.all(options.photoIds.map((id) => flushPendingEdits(id)));
    try {
      const result = await backend.exportBatch(options);
      if (getPendingNativeShare()) {
        showToast("Photo ready", "Tap Save / Share below to save to Photos", "info", true);
        return result;
      }
      setExportModalOpenRaw(false);
      if (getLastExportDeliveryOutcome() === "cancelled") {
        showToast("Share cancelled", result.outputDir, "info");
        return result;
      }
      showToast(
        `Exported ${result.succeededCount} of ${result.totalCount} photo${result.totalCount === 1 ? "" : "s"} (${options.format.toUpperCase()})`,
        result.outputDir,
        result.failedCount > 0 ? "info" : "success",
        true
      );
      return result;
    } catch (err) {
      showToast("Batch export failed", errMsg(err), "error");
      return null;
    }
  };

  const exportPhotoXmp = async (photoId?: string): Promise<XmpSidecarResult | null> => {
    const id = photoId ?? bridgeRef.current.getSelectedPhotoId();
    if (!id) return null;
    await flushPendingEdits(id);
    try {
      const res = await backend.exportXmpSidecar(id);
      showToast("Exported XMP sidecar", res.xmpPath, "success");
      return res;
    } catch (err) {
      showToast("Failed to export XMP sidecar", errMsg(err), "error");
      return null;
    }
  };

  const importPhotoXmp = async (
    xmpXml?: string | null,
    photoId?: string
  ): Promise<PhotoRecord | null> => {
    const id = photoId ?? bridgeRef.current.getSelectedPhotoId();
    if (!id) return null;
    commitPendingSliderHistory();
    try {
      const updated = await backend.importXmpSidecar(id, xmpXml);
      if (bridgeRef.current.getSelectedPhotoId() === id) {
        setActiveEditsSync({ photoId: id, edits: updated.edits });
      }
      bridgeRef.current.patchLocalPhoto(updated);
      const baseHistory = ensurePhotoHistorySync(updated);
      const nextHistory = pushHistory(baseHistory, "Import XMP Sidecar", updated.edits);
      if (nextHistory !== baseHistory) setPhotoHistorySync(id, nextHistory);
      const tasks: Promise<unknown>[] = [
        bridgeRef.current.refreshKeywords(),
        bridgeRef.current.refreshSmartCollections(),
      ];
      if (bridgeRef.current.hasActiveFiltersNow()) {
        tasks.push(bridgeRef.current.refreshCatalog(undefined, id));
      }
      await Promise.all(tasks);
      showToast(
        "Imported XMP sidecar",
        `Restored rating, keywords & Develop edits for ${updated.fileName}`,
        "success"
      );
      return updated;
    } catch (err) {
      showToast("Failed to import XMP sidecar", errMsg(err), "error");
      return null;
    }
  };

  return {
    applyPreset, createUserPreset, deleteUserPreset,
    createPhotoSnapshot, deletePhotoSnapshot, applySnapshot,
    applyAutoTone, applyAutoEnhance, setAutoEnhanceAmount, setAutoEnhanceStyle,
    copySettings, pasteSettings, syncSettingsToSelectedPhotos,
    exportSelectedPhoto, exportBatchPhotos, exportPhotoXmp, importPhotoXmp,
    rotate90CW: () => applyTransform("Rotate 90° CW", (e) => buildRotatedEdits(e, 90)),
    rotate90CCW: () => applyTransform("Rotate 90° CCW", (e) => buildRotatedEdits(e, -90)),
    toggleFlipH: () =>
      applyTransform("Flip Horizontal", (e) => normalizeEditSettings({ ...e, flipH: !e.flipH })),
    toggleFlipV: () =>
      applyTransform("Flip Vertical", (e) => normalizeEditSettings({ ...e, flipV: !e.flipV })),
    resetCrop: () => applyTransform("Reset Crop", buildResetCropEdits),
    resetToneCurve: () => applyTransform("Reset Tone Curve", buildResetToneCurveEdits),
    resetHsl: () => applyTransform("Reset HSL", buildResetHslEdits),
    resetEffects: () => applyTransform("Reset Effects", buildResetEffectsEdits),
    resetColorGrading: () => applyTransform("Reset Color Grading", buildResetColorGradingEdits),
    resetDetailGrain: () => applyTransform("Reset Detail & Grain", buildResetDetailGrainEdits),
    resetLensCorrections: () => applyTransform("Reset Lens Corrections", buildResetLensCorrectionsEdits),
  };
}
