import React from "react";
import { computeAutoSpotSource } from "../engine/spotHealMath";
import { findSmartSpotSource } from "../engine/retouchFill";
import { getSourceAnalysisBuffer } from "../services/sourceAnalysisChannel";
import {
  CurvePoint,
  DkPresetFile,
  EditSettings,
  MAX_SPOTS,
  PhotoRecord,
  PointCurveChannel,
  PresetRecord,
  SpotRemoval,
  clampSpotRemoval,
  createIdentityCurve,
  generateSpotId,
  hasCalibrationEdits,
  hasPointCurveEdits,
  isIdentityCurve,
  normalizeEditSettings,
  sanitizeCurvePoints,
} from "../types/darkknight";
import {
  parseDkPresetFile,
  scalePresetEdits,
  serializeDkPresetFile,
} from "../engine/pipeline/presetAmount";
import { PhotoHistory } from "../engine/historyStack";
import { BackendService } from "../services/backend";
import { PendingSliderCommit, StoreBridge, ToastMessage } from "./storeTypes";

const errMsg = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

const clampCoord = (v: number, min: number, max: number): number =>
  Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : 0.5;

const CURVE_FIELD: Record<
  PointCurveChannel,
  "pointCurveRgb" | "pointCurveRed" | "pointCurveGreen" | "pointCurveBlue"
> = {
  rgb: "pointCurveRgb",
  red: "pointCurveRed",
  green: "pointCurveGreen",
  blue: "pointCurveBlue",
};

function triggerJsonDownload(fileName: string, payload: DkPresetFile): void {
  if (typeof document === "undefined" || typeof URL?.createObjectURL !== "function") {
    return;
  }
  try {
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch {
    // Headless environments still receive the returned DkPresetFile payload
  }
}

export interface ActivePresetRecord {
  photoId: string;
  preset: PresetRecord;
}

export interface DevelopMasteryActionDeps {
  backend: BackendService;
  bridgeRef: React.MutableRefObject<StoreBridge>;
  presetsRef: React.MutableRefObject<PresetRecord[]>;
  activePresetRef: React.MutableRefObject<ActivePresetRecord | null>;
  pendingSliderRef: React.MutableRefObject<PendingSliderCommit | null>;
  setActivePresetId: React.Dispatch<React.SetStateAction<string | null>>;
  setPresetAmountState: React.Dispatch<React.SetStateAction<number>>;
  setPreviewEdits: React.Dispatch<React.SetStateAction<EditSettings | null>>;
  setActiveEditsSync: (entry: { photoId: string; edits: EditSettings } | null) => void;
  ensurePhotoHistorySync: (photo: PhotoRecord) => PhotoHistory;
  getLivePhoto: (photoId?: string | null) => PhotoRecord | null;
  commitPendingSliderHistory: () => void;
  scheduleEditPersist: (photoId: string, edits: EditSettings) => void;
  refreshPresets: () => Promise<void>;
  applyDiscreteEdit: (photoId: string, label: string, nextRawEdits: EditSettings) => boolean;
  showToast: (
    message: string,
    detail?: string,
    type?: ToastMessage["type"],
    isExport?: boolean
  ) => void;
}

export function createDevelopMasteryActions(deps: DevelopMasteryActionDeps) {
  const {
    backend, bridgeRef, presetsRef, activePresetRef, pendingSliderRef,
    setActivePresetId, setPresetAmountState, setPreviewEdits, setActiveEditsSync,
    ensurePhotoHistorySync, getLivePhoto, commitPendingSliderHistory,
    scheduleEditPersist, refreshPresets, applyDiscreteEdit, showToast,
  } = deps;

  const addSpot = (
    targetX: number,
    targetY: number,
    overrides?: Partial<SpotRemoval>
  ): SpotRemoval | null => {
    const current = getLivePhoto();
    if (!current) return null;
    if (current.edits.spots.length >= MAX_SPOTS) {
      showToast(`Maximum ${MAX_SPOTS} spots reached`, "Delete an existing spot to place another.", "info");
      return null;
    }
    if (bridgeRef.current.isCropModeActive()) bridgeRef.current.exitCropModeIfActive();

    const defaults = bridgeRef.current.getSpotToolDefaults();
    const u = clampCoord(targetX, 0, 1);
    const v = clampCoord(targetY, 0, 1);
    const srcBuf = getSourceAnalysisBuffer();
    const autoSrc =
      srcBuf && srcBuf.width > 16 && srcBuf.height > 16
        ? findSmartSpotSource(srcBuf.data, srcBuf.width, srcBuf.height, u, v, defaults.radius)
        : computeAutoSpotSource(u, v, defaults.radius);
    const newSpot = clampSpotRemoval({
      id: generateSpotId(),
      mode: defaults.mode,
      radius: defaults.radius,
      feather: defaults.feather,
      opacity: defaults.opacity,
      targetX: u,
      targetY: v,
      sourceX: autoSrc.sourceX,
      sourceY: autoSrc.sourceY,
      ...overrides,
    });
    const nextEdits = normalizeEditSettings({
      ...current.edits,
      spots: [...current.edits.spots, newSpot],
    });
    const addLabel =
      newSpot.mode === "remove"
        ? "Content-Aware Remove"
        : newSpot.mode === "redeye"
          ? "Fix Red-Eye"
          : newSpot.mode === "peteye"
            ? "Fix Pet-Eye"
            : newSpot.mode === "clone"
              ? "Add Clone Spot"
              : "Add Heal Spot";
    applyDiscreteEdit(current.id, addLabel, nextEdits);
    bridgeRef.current.activateSpot(newSpot.id, true);
    return newSpot;
  };

  const updateSpot = (
    spotId: string,
    patch: Partial<SpotRemoval>,
    commitHistory = false,
    label = "Adjust Spot"
  ) => {
    const current = getLivePhoto();
    if (!current) return;
    const idx = current.edits.spots.findIndex((s) => s.id === spotId);
    if (idx === -1) return;

    const nextSpots = current.edits.spots.slice();
    nextSpots[idx] = clampSpotRemoval({ ...nextSpots[idx], ...patch, id: nextSpots[idx].id });
    const nextEdits = normalizeEditSettings({ ...current.edits, spots: nextSpots });
    setPreviewEdits(null);
    ensurePhotoHistorySync(current);
    if (commitHistory) applyDiscreteEdit(current.id, label, nextEdits);
    else {
      setActiveEditsSync({ photoId: current.id, edits: nextEdits });
      scheduleEditPersist(current.id, nextEdits);
    }
  };

  const deleteSpot = (spotId: string) => {
    const current = getLivePhoto();
    if (!current || !current.edits.spots.some((s) => s.id === spotId)) return;
    const nextEdits = normalizeEditSettings({
      ...current.edits,
      spots: current.edits.spots.filter((s) => s.id !== spotId),
    });
    applyDiscreteEdit(current.id, "Delete Spot", nextEdits);
    bridgeRef.current.reconcileSpotSelection(nextEdits);
  };

  const clearSpots = () => {
    const current = getLivePhoto();
    if (!current || current.edits.spots.length === 0) return;
    const nextEdits = normalizeEditSettings({ ...current.edits, spots: [] });
    applyDiscreteEdit(current.id, "Clear All Spots", nextEdits);
    bridgeRef.current.reconcileSpotSelection(nextEdits);
  };

  const setPointCurve = (
    channel: PointCurveChannel,
    points: CurvePoint[],
    commitHistory = true
  ) => {
    const current = getLivePhoto();
    if (!current) return;
    const nextEdits = normalizeEditSettings({
      ...current.edits,
      [CURVE_FIELD[channel]]: sanitizeCurvePoints(points),
    });
    setPreviewEdits(null);
    ensurePhotoHistorySync(current);
    if (commitHistory) applyDiscreteEdit(current.id, `Point Curve (${channel.toUpperCase()})`, nextEdits);
    else {
      setActiveEditsSync({ photoId: current.id, edits: nextEdits });
      scheduleEditPersist(current.id, nextEdits);
    }
  };

  const resetPointCurve = (channel?: PointCurveChannel) => {
    const current = getLivePhoto();
    if (!current) return;
    if (channel) {
      const field = CURVE_FIELD[channel];
      if (isIdentityCurve(current.edits[field])) return;
      applyDiscreteEdit(current.id, `Reset ${channel.toUpperCase()} Point Curve`,
        normalizeEditSettings({ ...current.edits, [field]: createIdentityCurve() }));
      return;
    }
    if (!hasPointCurveEdits(current.edits)) return;
    applyDiscreteEdit(current.id, "Reset Point Curves", normalizeEditSettings({
      ...current.edits,
      pointCurveRgb: createIdentityCurve(), pointCurveRed: createIdentityCurve(),
      pointCurveGreen: createIdentityCurve(), pointCurveBlue: createIdentityCurve(),
    }));
  };

  const resetCalibration = () => {
    const current = getLivePhoto();
    if (!current || !hasCalibrationEdits(current.edits)) return;
    applyDiscreteEdit(current.id, "Reset Camera Calibration", normalizeEditSettings({
      ...current.edits,
      calShadowTint: 0, calRedHue: 0, calRedSat: 0,
      calGreenHue: 0, calGreenSat: 0, calBlueHue: 0, calBlueSat: 0,
    }));
  };

  const setPresetAmount = (rawAmount: number) => {
    const current = getLivePhoto();
    const active = activePresetRef.current;
    if (!current || !active || active.photoId !== current.id) return;

    const clamped = Math.round(Math.min(200, Math.max(0, Number.isFinite(rawAmount) ? rawAmount : 100)));
    setPresetAmountState(clamped);
    setPreviewEdits(null);
    ensurePhotoHistorySync(current);

    if (pendingSliderRef.current &&
      (pendingSliderRef.current.photoId !== current.id || pendingSliderRef.current.key !== "presetAmount")) {
      commitPendingSliderHistory();
    }

    const scaled = scalePresetEdits(active.preset.edits, clamped);
    setActiveEditsSync({ photoId: current.id, edits: scaled });
    scheduleEditPersist(current.id, scaled);

    if (pendingSliderRef.current) clearTimeout(pendingSliderRef.current.timer);
    pendingSliderRef.current = {
      photoId: current.id, key: "presetAmount", label: `Preset Amount ${clamped}%`,
      edits: scaled, timer: setTimeout(() => commitPendingSliderHistory(), 350),
    };
  };

  const exportPresetFile = (presetId: string): DkPresetFile | null => {
    const preset = presetsRef.current.find((p) => p.id === presetId);
    if (!preset) return null;
    const payload = serializeDkPresetFile(preset);
    const slug = preset.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "preset";
    triggerJsonDownload(`${slug}.dkpreset`, payload);
    showToast(`Exported "${preset.name}"`, `${slug}.dkpreset`, "success");
    return payload;
  };

  const importPresetFile = async (rawJsonOrFile: string | File): Promise<PresetRecord | null> => {
    try {
      const jsonText = typeof rawJsonOrFile === "string" ? rawJsonOrFile : await rawJsonOrFile.text();
      const parsed = parseDkPresetFile(jsonText);
      const created = await backend.createPreset({
        name: parsed.name,
        category: parsed.category || "User",
        edits: parsed.edits,
      });
      await refreshPresets();
      setActivePresetId(null);
      showToast(`Imported preset "${created.name}"`, undefined, "success");
      return created;
    } catch (err) {
      showToast("Failed to import .dkpreset", errMsg(err), "error");
      return null;
    }
  };

  return {
    addSpot, updateSpot, deleteSpot, clearSpots,
    setPointCurve, resetPointCurve, resetCalibration,
    setPresetAmount, exportPresetFile, importPresetFile,
  };
}
