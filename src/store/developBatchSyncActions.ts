import React from "react";
import {
  BatchEditUpdateItem, CopyGroupKey, EditClipboard, EditSettingKey, EditSettings,
  HslAdjustments, MaskLayer, PhotoRecord, applyClipboardToEdits, clampEditSettings,
  cloneBwMix, cloneCurvePoints, cloneLut3d, cloneMaskLayers, cloneSpotRemovals,
  normalizeEditSettings,
} from "../types/darkknight";
import { detectAutoSkyMask } from "../engine/autoSkyMask";
import { detectAutoSubjectMask } from "../engine/autoSubjectMask";
import { pushGlobalUndo } from "../engine/globalUndoStack";
import { PhotoHistory, pushHistory } from "../engine/historyStack";
import { BackendService } from "../services/backend";
import { ExtendedCopyGroupKey, StoreBridge, ToastMessage } from "./storeTypes";

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function cloneHslSnapshot(hsl: HslAdjustments): HslAdjustments {
  return {
    red: { ...hsl.red }, orange: { ...hsl.orange }, yellow: { ...hsl.yellow },
    green: { ...hsl.green }, aqua: { ...hsl.aqua }, blue: { ...hsl.blue },
    purple: { ...hsl.purple }, magenta: { ...hsl.magenta },
  };
}

/**
 * Extracts a deep-cloned partial EditSettings snapshot across all Sprint 1-8
 * keys and copy groups (including Lens Corrections, Point Curves, Camera
 * Calibration, Spot Removal, and Noise Reduction).
 */
export function buildSprint1To8ClipboardEdits(
  sourceEdits: EditSettings,
  selectedKeys: readonly EditSettingKey[],
  selectedGroups: readonly ExtendedCopyGroupKey[] = []
): Partial<EditSettings> {
  const src = normalizeEditSettings(sourceEdits);
  const partial: Partial<EditSettings> = {};
  for (const key of selectedKeys) partial[key] = src[key];

  for (const group of selectedGroups) {
    switch (group) {
      case "toneCurve":
        Object.assign(partial, {
          curveHighlights: src.curveHighlights, curveLights: src.curveLights,
          curveDarks: src.curveDarks, curveShadows: src.curveShadows,
        });
        break;
      case "pointCurves":
        Object.assign(partial, {
          pointCurveRgb: cloneCurvePoints(src.pointCurveRgb),
          pointCurveRed: cloneCurvePoints(src.pointCurveRed),
          pointCurveGreen: cloneCurvePoints(src.pointCurveGreen),
          pointCurveBlue: cloneCurvePoints(src.pointCurveBlue),
        });
        break;
      case "hsl":
        partial.hsl = cloneHslSnapshot(src.hsl);
        partial.bwEnabled = src.bwEnabled;
        partial.bwMix = cloneBwMix(src.bwMix);
        partial.cameraProfile = src.cameraProfile;
        break;
      case "effects":
        Object.assign(partial, {
          texture: src.texture,
          clarity: src.clarity,
          dehaze: src.dehaze,
          vignette: src.vignette,
          halationAmount: src.halationAmount,
          halationThreshold: src.halationThreshold,
          halationSpread: src.halationSpread,
          lut3d: cloneLut3d(src.lut3d),
        });
        break;
      case "colorGrading":
        Object.assign(partial, {
          splitHighlightHue: src.splitHighlightHue,
          splitHighlightSat: src.splitHighlightSat,
          splitMidtoneHue: src.splitMidtoneHue,
          splitMidtoneSat: src.splitMidtoneSat,
          splitShadowHue: src.splitShadowHue,
          splitShadowSat: src.splitShadowSat,
          splitBalance: src.splitBalance,
          splitShadowLum: src.splitShadowLum,
          splitMidtoneLum: src.splitMidtoneLum,
          splitHighlightLum: src.splitHighlightLum,
          splitBlending: src.splitBlending,
        });
        break;
      case "calibration":
        Object.assign(partial, {
          calShadowTint: src.calShadowTint, calRedHue: src.calRedHue, calRedSat: src.calRedSat,
          calGreenHue: src.calGreenHue, calGreenSat: src.calGreenSat,
          calBlueHue: src.calBlueHue, calBlueSat: src.calBlueSat,
        });
        break;
      case "detail":
        partial.sharpness = src.sharpness;
        partial.grainAmount = src.grainAmount;
        if (typeof src.grainSize === "number") partial.grainSize = src.grainSize;
        break;
      case "noiseReduction":
        Object.assign(partial, {
          nrLuminance: src.nrLuminance, nrColor: src.nrColor, nrDetail: src.nrDetail,
          nrSmoothness: src.nrSmoothness, nrNightMode: src.nrNightMode,
        });
        break;
      case "lensCorrections":
        Object.assign(partial, {
          lensDistortion: src.lensDistortion,
          lensDistortionK2: src.lensDistortionK2,
          lensConstrainCrop: src.lensConstrainCrop,
          lensChromaticAberration: src.lensChromaticAberration,
          lensDefringe: src.lensDefringe,
          lensVignette: src.lensVignette,
        });
        break;
      case "cropTransform":
        Object.assign(partial, {
          cropX: src.cropX, cropY: src.cropY, cropW: src.cropW, cropH: src.cropH,
          straighten: src.straighten, rotation: src.rotation, flipH: src.flipH, flipV: src.flipV,
          perspectiveVertical: src.perspectiveVertical,
          perspectiveHorizontal: src.perspectiveHorizontal,
        });
        break;
      case "spots":
        partial.spots = cloneSpotRemovals(src.spots, false);
        break;
      case "masks":
        partial.masks = cloneMaskLayers(src.masks, false);
        break;
    }
  }
  return partial;
}

export const AUTO_ENHANCE_INT_KEYS = [
  "temperature", "tint", "contrast", "highlights", "shadows",
  "whites", "blacks", "texture", "clarity", "vibrance", "saturation", "dehaze",
  "curveHighlights", "curveLights", "curveDarks", "curveShadows",
  "vignette", "splitHighlightSat", "splitShadowSat",
] as const;

/**
 * Linearly interpolates between pre-Auto `baselineEdits` and 100% Auto Enhance
 * `targetEdits` across `0%-150%` intensity, rounding every integer slider so
 * Rust `i32` IPC never receives fractional floats.
 */
export function interpolateAutoEnhanceEdits(
  baselineEdits: EditSettings,
  targetEdits: EditSettings,
  amountPercent: number
): EditSettings {
  const clamped = Math.min(150, Math.max(0, Number.isFinite(amountPercent) ? amountPercent : 100));
  const f = clamped / 100;
  const base = clampEditSettings(baselineEdits);
  const target = clampEditSettings(targetEdits);
  const roundedExposure = Math.round((base.exposure + (target.exposure - base.exposure) * f) * 100) / 100;
  const patch: Partial<EditSettings> = {
    exposure: Math.abs(roundedExposure) < 1e-6 ? 0 : roundedExposure,
  };
  for (const key of AUTO_ENHANCE_INT_KEYS) {
    const rounded = Math.round(base[key] + (target[key] - base[key]) * f);
    patch[key] = rounded === 0 ? 0 : rounded;
  }
  if (clamped > 0 && (target.splitShadowSat > 0 || target.splitHighlightSat > 0)) {
    patch.splitShadowHue = target.splitShadowHue;
    patch.splitHighlightHue = target.splitHighlightHue;
    patch.splitBalance = target.splitBalance;
    patch.splitBlending = target.splitBlending;
  }
  return clampEditSettings({ ...base, ...patch });
}

export interface SyncedPhotoSnapshot {
  photo: PhotoRecord;
  nextEdits: EditSettings;
}

export function buildSyncedPhotoEdits(
  source: PhotoRecord,
  targetPhotos: readonly PhotoRecord[],
  selectedKeys: readonly EditSettingKey[],
  selectedGroups: readonly ExtendedCopyGroupKey[] = []
): { items: BatchEditUpdateItem[]; targetSnapshots: SyncedPhotoSnapshot[] } {
  const templateClipboard: EditClipboard = {
    sourcePhotoId: source.id,
    sourcePhotoName: source.fileName,
    selectedKeys: [...selectedKeys],
    selectedGroups: selectedGroups.length > 0 ? ([...selectedGroups] as CopyGroupKey[]) : undefined,
    edits: buildSprint1To8ClipboardEdits(source.edits, selectedKeys, selectedGroups),
  };
  const items: BatchEditUpdateItem[] = [];
  const targetSnapshots: SyncedPhotoSnapshot[] = [];
  for (const targetPhoto of targetPhotos) {
    const nextEdits = applyClipboardToEdits(targetPhoto.edits, templateClipboard);
    items.push({ photoId: targetPhoto.id, edits: nextEdits });
    targetSnapshots.push({ photo: targetPhoto, nextEdits });
  }
  return { items, targetSnapshots };
}

export interface DevelopBatchSyncDeps {
  backend: BackendService;
  bridgeRef: React.MutableRefObject<StoreBridge>;
  setCopySettingsModalOpenRaw: React.Dispatch<React.SetStateAction<boolean>>;
  setPhotoHistorySync: (photoId: string, next: PhotoHistory) => void;
  ensurePhotoHistorySync: (photo: PhotoRecord) => PhotoHistory;
  getLivePhoto: (photoId?: string | null) => PhotoRecord | null;
  commitPendingSliderHistory: () => void;
  flushPendingEdits: (photoId?: string) => Promise<void>;
  showToast: (
    message: string,
    detail?: string,
    type?: ToastMessage["type"],
    isExport?: boolean
  ) => void;
}

function isAiSkyMask(m: MaskLayer): boolean {
  return m.type === "alphaMap" && /\bsky\b/i.test(m.name);
}

function isAiSubjectMask(m: MaskLayer): boolean {
  return m.type === "alphaMap" && /\bsubject\b/i.test(m.name);
}

async function sampleTargetPhotoRgba(
  backend: BackendService,
  photoId: string
): Promise<{ data: Uint8ClampedArray; width: number; height: number } | null> {
  if (typeof document === "undefined" || typeof Image === "undefined") return null;
  try {
    const preview = await backend.getPhotoPreview(photoId);
    const url = preview?.dataUrl?.trim();
    if (!url) return null;
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.crossOrigin = "anonymous";
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("preview decode failed"));
      el.src = url;
    });
    const tw = 160;
    const th = Math.max(60, Math.min(160, Math.round((img.naturalHeight / Math.max(1, img.naturalWidth)) * tw)));
    const canvas = document.createElement("canvas");
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, tw, th);
    const id = ctx.getImageData(0, 0, tw, th);
    return { data: id.data, width: tw, height: th };
  } catch {
    return null;
  }
}

/**
 * Recomputes AI Sky / AI Subject alpha-maps per target frame when syncing masks,
 * preserving each synced mask's local adjustments, density, invert, and intersect.
 */
export async function recomputeAiMasksForTarget(
  masks: readonly MaskLayer[],
  rgba: { data: Uint8ClampedArray; width: number; height: number }
): Promise<MaskLayer[]> {
  return masks.map((m, idx) => {
    if (isAiSkyMask(m)) {
      const fresh = detectAutoSkyMask(rgba.data, rgba.width, rgba.height, idx);
      return {
        ...m,
        alphaMap: fresh.alphaMap,
        startX: fresh.startX, startY: fresh.startY, endX: fresh.endX, endY: fresh.endY,
        brushStrokes: [],
      };
    }
    if (isAiSubjectMask(m)) {
      const fresh = detectAutoSubjectMask(rgba.data, rgba.width, rgba.height, idx);
      return {
        ...m,
        alphaMap: fresh.alphaMap,
        centerX: fresh.centerX, centerY: fresh.centerY,
        radiusX: fresh.radiusX, radiusY: fresh.radiusY,
        brushStrokes: [],
      };
    }
    return m;
  });
}

export function createDevelopBatchSyncActions(deps: DevelopBatchSyncDeps) {
  const syncSettingsToSelectedPhotos = async (
    selectedKeys: EditSettingKey[],
    selectedGroups: readonly ExtendedCopyGroupKey[] = []
  ): Promise<number> => {
    deps.commitPendingSliderHistory();
    const source = deps.getLivePhoto();
    const totalSelected = selectedKeys.length + selectedGroups.length;
    if (!source || totalSelected === 0) return 0;

    const seen = new Set<string>();
    const targetPhotos: PhotoRecord[] = [];
    for (const id of deps.bridgeRef.current.getSelectedPhotoIds()) {
      if (id && id !== source.id && !seen.has(id)) {
        seen.add(id);
        const live = deps.getLivePhoto(id);
        if (live) targetPhotos.push(live);
      }
    }

    if (targetPhotos.length === 0) {
      deps.setCopySettingsModalOpenRaw(false);
      deps.showToast("Select 2 or more photos to Sync Settings", "No other target photos selected", "info");
      return 0;
    }

    await deps.flushPendingEdits(source.id);
    for (const targetPhoto of targetPhotos) deps.ensurePhotoHistorySync(targetPhoto);
    const { items, targetSnapshots } = buildSyncedPhotoEdits(source, targetPhotos, selectedKeys, selectedGroups);

    // v0.56.0: Recompute AI Sky / AI Subject alpha maps per target photo instead of cloning source pixels
    const hasAiMasks =
      selectedGroups.includes("masks") &&
      source.edits.masks.some((m) => isAiSkyMask(m) || isAiSubjectMask(m));
    if (hasAiMasks) {
      for (let i = 0; i < items.length; i++) {
        const rgba = await sampleTargetPhotoRgba(deps.backend, items[i].photoId);
        if (rgba) {
          const recomputed = await recomputeAiMasksForTarget(items[i].edits.masks, rgba);
          items[i].edits = normalizeEditSettings({ ...items[i].edits, masks: recomputed });
          targetSnapshots[i].nextEdits = items[i].edits;
        }
      }
    }

    try {
      const res = await deps.backend.syncPhotoEditsBatch(items);
      const updatedMap = new Map(res.photos.map((p) => [p.id, p]));
      for (const { photo, nextEdits } of targetSnapshots) {
        const finalRecord = updatedMap.get(photo.id) ?? { ...photo, edits: nextEdits };
        deps.bridgeRef.current.clearPendingEditsForPhoto(photo.id);
        deps.bridgeRef.current.patchLocalPhoto(finalRecord);
        const baseHistory = deps.ensurePhotoHistorySync(photo);
        const nextHistory = pushHistory(baseHistory, "Sync Settings", finalRecord.edits);
        if (nextHistory !== baseHistory) deps.setPhotoHistorySync(photo.id, nextHistory);
      }
      void deps.bridgeRef.current.refreshSmartCollections();
      deps.setCopySettingsModalOpenRaw(false);
      const syncedCount = res.updatedCount > 0 ? res.updatedCount : targetSnapshots.length;
      deps.showToast(
        `Synced settings to ${syncedCount} photo${syncedCount === 1 ? "" : "s"}`,
        `${totalSelected} setting${totalSelected === 1 ? "" : "s"} from ${source.fileName}`,
        "success"
      );
      // Single atomic Global Undo entry reverts all N synced photos at once
      const priorItems = targetSnapshots.map(({ photo }) => ({
        photoId: photo.id,
        edits: { ...photo.edits },
      }));
      const nextItems = items.map((it) => ({ photoId: it.photoId, edits: { ...it.edits } }));
      pushGlobalUndo({
        scope: "batch",
        label: `Sync Settings (${syncedCount} photo${syncedCount === 1 ? "" : "s"})`,
        photoIds: priorItems.map((it) => it.photoId),
        undo: async () => {
          const rev = await deps.backend.syncPhotoEditsBatch(priorItems);
          for (const rec of rev.photos) {
            deps.bridgeRef.current.clearPendingEditsForPhoto(rec.id);
            deps.bridgeRef.current.patchLocalPhoto(rec);
          }
          void deps.bridgeRef.current.refreshSmartCollections();
        },
        redo: async () => {
          const fwd = await deps.backend.syncPhotoEditsBatch(nextItems);
          for (const rec of fwd.photos) {
            deps.bridgeRef.current.clearPendingEditsForPhoto(rec.id);
            deps.bridgeRef.current.patchLocalPhoto(rec);
          }
          void deps.bridgeRef.current.refreshSmartCollections();
        },
      });
      return syncedCount;
    } catch (err) {
      deps.showToast("Failed to sync settings", errMsg(err), "error");
      return 0;
    }
  };

  return { syncSettingsToSelectedPhotos };
}
