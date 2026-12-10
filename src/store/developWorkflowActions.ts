import React from "react";
import {
  BatchEditUpdateItem, BatchExportOptions, BatchExportResult, CopyGroupKey, EditClipboard,
  EditSettingKey, EditSettings, ExportOptions, ExportResult, PhotoRecord, PresetRecord,
  SnapshotRecord, applyClipboardToEdits, cloneBwMix, cloneLut3d, cloneMaskLayers,
  cloneSpotRemovals, normalizeEditSettings, XmpSidecarResult,
} from "../types/darkknight";
import { computeAutoEnhanceWithScene, computeAutoTone } from "../engine/autoTone";
import { AUTO_STYLE_LABELS, AutoStyle, computeDeepAutoEnhance } from "../engine/sceneAutoEnhance";
import { shapeInboxLookEdits } from "../services/triageAutoEnhance";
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

export type WorkflowCopyGroupKey =
  | ExtendedCopyGroupKey
  | "bwMix"
  | "cameraProfile"
  | "halation"
  | "lut3d";

/**
 * Local geometry & retouching keys preserved when hovering or applying presets
 * (and stripped by default when saving a custom user preset).
 */
export const PRESET_PRESERVED_LOCAL_KEYS = [
  "cropX",
  "cropY",
  "cropW",
  "cropH",
  "rotation",
  "flipH",
  "flipV",
  "straighten",
  "perspectiveHorizontal",
  "perspectiveVertical",
  "spots",
  "masks",
] as const;

export type PresetPreservedLocalKey = (typeof PRESET_PRESERVED_LOCAL_KEYS)[number];

export interface CreateUserPresetOptions {
  includeCropTransform?: boolean;
  includeSpots?: boolean;
  includeMasks?: boolean;
}

/**
 * Merges preset tone/color/curve/HSL/grading/effects/detail/LUT/calibration edits
 * ON TOP OF the current photo's crop, transform, perspective, spots, and masks.
 */
export function mergePresetEditsWithLocal(
  currentEdits: EditSettings,
  presetEdits: EditSettings
): EditSettings {
  const cur = normalizeEditSettings(currentEdits);
  const preset = normalizeEditSettings(presetEdits);
  return normalizeEditSettings({
    ...preset,
    cropX: cur.cropX,
    cropY: cur.cropY,
    cropW: cur.cropW,
    cropH: cur.cropH,
    rotation: cur.rotation,
    flipH: cur.flipH,
    flipV: cur.flipV,
    straighten: cur.straighten,
    perspectiveHorizontal: cur.perspectiveHorizontal,
    perspectiveVertical: cur.perspectiveVertical,
    spots: cloneSpotRemovals(cur.spots, false),
    masks: cloneMaskLayers(cur.masks, false),
  });
}

/**
 * Strips crop/transform/perspective, spots, and masks from edits by default when
 * saving a custom user preset, unless explicitly opted in via `options`.
 */
export function stripLocalEditsForPreset(
  edits: EditSettings,
  options: CreateUserPresetOptions = {}
): EditSettings {
  const src = normalizeEditSettings(edits);
  const next: EditSettings = {
    ...src,
    spots: options.includeSpots ? cloneSpotRemovals(src.spots, false) : [],
    masks: options.includeMasks ? cloneMaskLayers(src.masks, false) : [],
  };
  if (!options.includeCropTransform) {
    next.cropX = 0;
    next.cropY = 0;
    next.cropW = 1;
    next.cropH = 1;
    next.rotation = 0;
    next.flipH = false;
    next.flipV = false;
    next.straighten = 0;
    next.perspectiveHorizontal = 0;
    next.perspectiveVertical = 0;
  }
  return normalizeEditSettings(next);
}

/**
 * Copies tone/color/curve/HSL/grading/effects/detail/LUT/calibration from the
 * previous edited photo while preserving the current photo's local geometry, spots, and masks.
 */
export function buildPastePreviousEdits(
  currentEdits: EditSettings,
  previousEdits: EditSettings
): EditSettings {
  return mergePresetEditsWithLocal(currentEdits, previousEdits);
}

/**
 * Builds clipboard edits supporting explicit granular groups (`bwMix`,
 * `cameraProfile`, `halation`, `lut3d`) in addition to all standard Sprint 1-8 groups.
 */
export function buildWorkflowClipboardEdits(
  sourceEdits: EditSettings,
  selectedKeys: readonly EditSettingKey[],
  selectedGroups: readonly WorkflowCopyGroupKey[] = []
): Partial<EditSettings> {
  const src = normalizeEditSettings(sourceEdits);
  const groupSet = new Set<WorkflowCopyGroupKey>(selectedGroups);
  const baseGroups = selectedGroups.filter(
    (g): g is ExtendedCopyGroupKey =>
      g !== "bwMix" && g !== "cameraProfile" && g !== "halation" && g !== "lut3d"
  );
  const partial = buildSprint1To8ClipboardEdits(src, selectedKeys, baseGroups);

  // When hsl is selected without explicit bwMix/cameraProfile, don't secretly copy them
  if (groupSet.has("hsl")) {
    if (!groupSet.has("bwMix")) {
      delete partial.bwEnabled;
      delete partial.bwMix;
    }
    if (!groupSet.has("cameraProfile")) {
      delete partial.cameraProfile;
    }
  }
  if (groupSet.has("bwMix")) {
    partial.bwEnabled = src.bwEnabled;
    partial.bwMix = cloneBwMix(src.bwMix);
  }
  if (groupSet.has("cameraProfile")) {
    partial.cameraProfile = src.cameraProfile;
  }

  // When effects is selected without explicit halation/lut3d, don't secretly copy them
  if (groupSet.has("effects")) {
    if (!groupSet.has("halation")) {
      delete partial.halationAmount;
      delete partial.halationThreshold;
      delete partial.halationSpread;
    }
    if (!groupSet.has("lut3d")) {
      delete partial.lut3d;
    }
  }
  if (groupSet.has("halation")) {
    partial.halationAmount = src.halationAmount;
    partial.halationThreshold = src.halationThreshold;
    partial.halationSpread = src.halationSpread;
  }
  if (groupSet.has("lut3d")) {
    partial.lut3d = cloneLut3d(src.lut3d);
  }

  return partial;
}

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

  const { syncSettingsToSelectedPhotos: rawSyncSettingsToSelectedPhotos } = createDevelopBatchSyncActions({
    backend, bridgeRef, setCopySettingsModalOpenRaw, setPhotoHistorySync,
    ensurePhotoHistorySync, getLivePhoto, commitPendingSliderHistory,
    flushPendingEdits, showToast,
  });

  const syncSettingsToSelectedPhotos = async (
    selectedKeys: EditSettingKey[],
    selectedGroups: readonly WorkflowCopyGroupKey[] = []
  ): Promise<number> => {
    const groupSet = new Set<WorkflowCopyGroupKey>(selectedGroups);
    const hasGranularOnly =
      groupSet.has("bwMix") !== groupSet.has("hsl") ||
      groupSet.has("cameraProfile") !== groupSet.has("hsl") ||
      groupSet.has("halation") !== groupSet.has("effects") ||
      groupSet.has("lut3d") !== groupSet.has("effects");

    if (!hasGranularOnly) {
      const canonicalGroups = selectedGroups.filter(
        (g): g is ExtendedCopyGroupKey =>
          g !== "bwMix" && g !== "cameraProfile" && g !== "halation" && g !== "lut3d"
      );
      return rawSyncSettingsToSelectedPhotos(selectedKeys, canonicalGroups);
    }

    commitPendingSliderHistory();
    const source = getLivePhoto();
    const totalSelected = selectedKeys.length + selectedGroups.length;
    if (!source || totalSelected === 0) return 0;

    const seen = new Set<string>();
    const targetPhotos: PhotoRecord[] = [];
    for (const id of bridgeRef.current.getSelectedPhotoIds()) {
      if (id && id !== source.id && !seen.has(id)) {
        seen.add(id);
        const live = getLivePhoto(id);
        if (live) targetPhotos.push(live);
      }
    }
    if (targetPhotos.length === 0) {
      setCopySettingsModalOpenRaw(false);
      showToast("Select 2 or more photos to Sync Settings", "No other target photos selected", "info");
      return 0;
    }

    await flushPendingEdits(source.id);
    const templateClipboard: EditClipboard = {
      sourcePhotoId: source.id,
      sourcePhotoName: source.fileName,
      selectedKeys: [...selectedKeys],
      selectedGroups: selectedGroups.length > 0 ? ([...selectedGroups] as CopyGroupKey[]) : undefined,
      edits: buildWorkflowClipboardEdits(source.edits, selectedKeys, selectedGroups),
    };
    const items: BatchEditUpdateItem[] = [];
    const targetSnapshots: Array<{ photo: PhotoRecord; nextEdits: EditSettings }> = [];
    for (const targetPhoto of targetPhotos) {
      ensurePhotoHistorySync(targetPhoto);
      const nextEdits = applyClipboardToEdits(targetPhoto.edits, templateClipboard);
      items.push({ photoId: targetPhoto.id, edits: nextEdits });
      targetSnapshots.push({ photo: targetPhoto, nextEdits });
    }

    try {
      const res = await backend.syncPhotoEditsBatch(items);
      const updatedMap = new Map(res.photos.map((p) => [p.id, p]));
      for (const { photo, nextEdits } of targetSnapshots) {
        const finalRecord = updatedMap.get(photo.id) ?? { ...photo, edits: nextEdits };
        bridgeRef.current.clearPendingEditsForPhoto(photo.id);
        bridgeRef.current.patchLocalPhoto(finalRecord);
        const baseHistory = ensurePhotoHistorySync(photo);
        const nextHistory = pushHistory(baseHistory, "Sync Settings", finalRecord.edits);
        if (nextHistory !== baseHistory) setPhotoHistorySync(photo.id, nextHistory);
      }
      void bridgeRef.current.refreshSmartCollections();
      setCopySettingsModalOpenRaw(false);
      const syncedCount = res.updatedCount > 0 ? res.updatedCount : targetSnapshots.length;
      showToast(
        `Synced settings to ${syncedCount} photo${syncedCount === 1 ? "" : "s"}`,
        `${totalSelected} setting${totalSelected === 1 ? "" : "s"} from ${source.fileName}`,
        "success"
      );
      return syncedCount;
    } catch (err) {
      showToast("Failed to sync settings", errMsg(err), "error");
      return 0;
    }
  };

  const applyTransform = (label: string, fn: (edits: EditSettings) => EditSettings | null) => {
    const current = getLivePhoto();
    if (!current) return;
    const next = fn(current.edits);
    if (next) applyDiscreteEdit(current.id, label, next);
  };

  const applyPreset = (preset: PresetRecord) => {
    const current = getLivePhoto();
    if (!current) return;
    const merged = mergePresetEditsWithLocal(current.edits, preset.edits);
    onPresetApplied(current.id, { ...preset, edits: merged });
    applyDiscreteEdit(current.id, `Preset: ${preset.name}`, merged);
  };

  const createUserPreset = async (
    name: string,
    options?: CreateUserPresetOptions
  ): Promise<PresetRecord | null> => {
    const current = getLivePhoto();
    if (!current) return null;
    await flushPendingEdits(current.id);
    try {
      const presetEdits = stripLocalEditsForPreset(current.edits, options);
      const created = await backend.createPreset({ name, category: "User", edits: presetEdits });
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

  const renamePhotoSnapshot = async (
    snapshotId: string,
    newName: string
  ): Promise<SnapshotRecord | null> => {
    const photoId = bridgeRef.current.getSelectedPhotoId();
    const trimmed = newName.trim();
    if (!photoId || !trimmed) return null;
    try {
      const list = await backend.listSnapshots(photoId);
      const existing = list.find((s) => s.id === snapshotId);
      if (!existing) return null;
      if (existing.name === trimmed) return existing;
      const recreated = await backend.createSnapshot({
        photoId,
        name: trimmed,
        edits: existing.edits,
      });
      await backend.deleteSnapshot(snapshotId);
      await refreshSnapshots(photoId);
      showToast(`Renamed snapshot to "${recreated.name}"`, undefined, "success");
      return recreated;
    } catch (err) {
      showToast("Failed to rename snapshot", errMsg(err), "error");
      return null;
    }
  };

  const resetAutoLookFields = (edits: EditSettings): EditSettings =>
    normalizeEditSettings({
      ...edits,
      bwEnabled: false,
      temperature: 0,
      tint: 0,
      exposure: 0,
      contrast: 0,
      highlights: 0,
      shadows: 0,
      whites: 0,
      blacks: 0,
      vibrance: 0,
      saturation: 0,
      texture: 0,
      clarity: 0,
      dehaze: 0,
      vignette: 0,
      curveHighlights: 0,
      curveLights: 0,
      curveDarks: 0,
      curveShadows: 0,
      splitHighlightHue: 0,
      splitHighlightSat: 0,
      splitShadowHue: 0,
      splitShadowSat: 0,
      splitBalance: 0,
      splitBlending: 50,
    });

  const runAutoEnhanceForStyle = (
    style: AutoStyle,
    preserveAmount = false,
    historyLabelOverride?: string
  ) => {
    const current = getLivePhoto();
    const srcHist = getCurrentSourceHistogram();
    const srcRgba = current ? getSourceAnalysisBuffer(current.id) : null;
    if (!current || (!srcHist && !srcRgba)) return;

    const existing = autoEnhanceSessionRef.current;
    const rawBaseline =
      existing && existing.photoId === current.id
        ? existing.baselineEdits
        : normalizeEditSettings(current.edits);
    // Cleanly reset all auto-owned look fields when re-running Auto or switching styles
    const cleanBaseline = resetAutoLookFields(rawBaseline);
    const baselineEdits = rawBaseline.bwEnabled
      ? { ...rawBaseline, bwEnabled: false }
      : rawBaseline;
    const exifIso = current.exif?.iso ?? null;

    let resultScene: AutoEnhanceSceneInfo["scene"];
    let resultSceneLabel: string;
    let shapedEdits: EditSettings;

    if (
      srcRgba &&
      srcRgba.width > 0 &&
      srcRgba.height > 0 &&
      srcRgba.data.length >= srcRgba.width * srcRgba.height * 4
    ) {
      const deep = computeDeepAutoEnhance(
        srcRgba.data,
        srcRgba.width,
        srcRgba.height,
        cleanBaseline,
        style,
        1.0,
        { exifIso }
      );
      resultScene = deep.scene;
      resultSceneLabel = deep.sceneLabel;
      shapedEdits =
        style === "portrait"
          ? deep.edits
          : shapeInboxLookEdits(
              deep,
              style,
              srcRgba.data,
              srcRgba.width,
              srcRgba.height,
              exifIso
            );
    } else {
      const fallbackHist = srcHist ?? {
        r: new Uint32Array(256), g: new Uint32Array(256), b: new Uint32Array(256),
        luma: new Uint32Array(256), maxCount: 1, pixelCount: 0,
      };
      const fallback = computeAutoEnhanceWithScene(
        fallbackHist,
        cleanBaseline,
        null,
        null,
        style,
        { exifIso }
      );
      resultScene = fallback.scene;
      resultSceneLabel = fallback.sceneLabel;
      shapedEdits = fallback.edits;
    }

    const targetEdits = normalizeEditSettings({ ...shapedEdits, bwEnabled: false });
    const amount = preserveAmount && existing && existing.photoId === current.id ? existing.amount : 100;
    const appliedEdits =
      amount === 100
        ? targetEdits
        : interpolateAutoEnhanceEdits(baselineEdits, targetEdits, amount);
    const label =
      historyLabelOverride ??
      (style === "balanced" ? "Auto Enhance" : `Auto Enhance (${AUTO_STYLE_LABELS[style]})`);

    applyDiscreteEdit(current.id, label, appliedEdits);
    autoEnhanceSessionRef.current = {
      photoId: current.id, baselineEdits, targetEdits,
      amount, scene: resultScene, label: resultSceneLabel, style,
    };
    setAutoEnhanceAmountState(amount);
    setLastAutoEnhanceScene({ photoId: current.id, scene: resultScene, label: resultSceneLabel, style });
  };

  const applyAutoTone = () => {
    const current = getLivePhoto();
    const srcRgba = current ? getSourceAnalysisBuffer(current.id) : null;
    if (current && srcRgba && srcRgba.width > 0 && srcRgba.height > 0) {
      runAutoEnhanceForStyle(autoEnhanceStyleRef.current, false, "Auto Tone");
      return;
    }
    const srcHist = getCurrentSourceHistogram();
    if (!current || !srcHist) return;
    applyDiscreteEdit(current.id, "Auto Tone", computeAutoTone(srcHist, current.edits));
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
    selectedGroups: readonly WorkflowCopyGroupKey[] = []
  ) => {
    const current = getLivePhoto();
    const totalSelected = selectedKeys.length + selectedGroups.length;
    if (!current || totalSelected === 0) return;

    const nextClipboard: EditClipboard = {
      sourcePhotoId: current.id,
      sourcePhotoName: current.fileName,
      selectedKeys: [...selectedKeys],
      selectedGroups: selectedGroups.length > 0 ? ([...selectedGroups] as CopyGroupKey[]) : undefined,
      edits: buildWorkflowClipboardEdits(current.edits, selectedKeys, selectedGroups),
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

  const pastePreviousEdits = (sourcePhotoId?: string): boolean => {
    const current = getLivePhoto();
    if (!current) return false;
    let prevPhoto: PhotoRecord | null = null;
    if (sourcePhotoId && sourcePhotoId !== current.id) {
      prevPhoto = getLivePhoto(sourcePhotoId);
    } else {
      const ordered = bridgeRef.current.getOrderedPhotoIds();
      const idx = ordered.indexOf(current.id);
      if (idx > 0) {
        prevPhoto = getLivePhoto(ordered[idx - 1]);
      }
    }
    if (!prevPhoto) {
      showToast("No previous photo available", "Select a photo after an edited frame", "info");
      return false;
    }
    const merged = buildPastePreviousEdits(current.edits, prevPhoto.edits);
    applyDiscreteEdit(current.id, `Paste Previous (${prevPhoto.fileName})`, merged);
    showToast(
      `Pasted previous settings onto ${current.fileName}`,
      `From ${prevPhoto.fileName} (crop, masks & spots preserved)`,
      "success"
    );
    return true;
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
    createPhotoSnapshot, deletePhotoSnapshot, applySnapshot, renamePhotoSnapshot,
    applyAutoTone, applyAutoEnhance, setAutoEnhanceAmount, setAutoEnhanceStyle,
    copySettings, pasteSettings, pastePreviousEdits, syncSettingsToSelectedPhotos,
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
    resetColorGrading: () =>
      applyTransform("Reset Color Grading", (e) => {
        const base = buildResetColorGradingEdits(e);
        const hasExtra =
          Math.abs(e.splitMidtoneHue) > 1e-4 ||
          Math.abs(e.splitMidtoneSat) > 1e-4 ||
          Math.abs(e.splitShadowLum) > 1e-4 ||
          Math.abs(e.splitMidtoneLum) > 1e-4 ||
          Math.abs(e.splitHighlightLum) > 1e-4 ||
          Math.abs(e.splitBlending - 50) > 1e-4;
        if (!base && !hasExtra) return null;
        return normalizeEditSettings({
          ...(base ?? e),
          splitMidtoneHue: 0,
          splitMidtoneSat: 0,
          splitShadowLum: 0,
          splitMidtoneLum: 0,
          splitHighlightLum: 0,
          splitBlending: 50,
        });
      }),
    resetDetailGrain: () => applyTransform("Reset Detail & Grain", buildResetDetailGrainEdits),
    resetLensCorrections: () => applyTransform("Reset Lens Corrections", buildResetLensCorrectionsEdits),
  };
}
