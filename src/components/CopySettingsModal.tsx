import React, { useEffect, useState, useSyncExternalStore } from "react";
import { Copy, History, RefreshCw, X } from "lucide-react";
import {
  EDIT_SLIDER_SPECS,
  EditSettingKey,
  EditSettings,
  SliderSpec,
  SpotRemoval,
  formatEditValue,
  hasBwMixEdits,
  hasCalibrationEdits,
  hasColorGradingEdits,
  hasCropEdits,
  hasDetailGrainEdits,
  hasHalationEdits,
  hasHslEdits,
  hasLensCorrectionsEdits,
  hasLut3dEdits,
  hasNoiseReductionEdits,
  hasPerspectiveEdits,
  hasPointCurveEdits,
} from "../types/darkknight";
import { MaskLayer } from "../types/maskTypes";
import { safeReadJson, safeWriteJson } from "../store/storageGuard";
import { WorkflowCopyGroupKey } from "../store/developWorkflowActions";
import { useCatalog, useDevelop, useUi } from "../store/useDarkKnightStore";

export const COPY_SETTINGS_PREFS_STORAGE_KEY = "dk-copy-settings-prefs-v1";

const GROUPS: ReadonlyArray<SliderSpec["group"]> = [
  "White Balance",
  "Tone",
  "Presence",
];

const ALL_KEYS: EditSettingKey[] = EDIT_SLIDER_SPECS.map((s) => s.key);

export type CopyGroupKey =
  | "toneCurve"
  | "hsl"
  | "bwMix"
  | "cameraProfile"
  | "effects"
  | "halation"
  | "lut3d"
  | "colorGrading"
  | "detail"
  | "cropTransform"
  | "masks"
  | "lensCorrections"
  | "pointCurves"
  | "calibration"
  | "spots"
  | "noiseReduction";

export interface CopyGroupSpec {
  key: CopyGroupKey;
  label: string;
  description: string;
}

export const COPY_GROUP_SPECS: readonly CopyGroupSpec[] = [
  {
    key: "toneCurve",
    label: "Tone Curve",
    description: "Highlights, Lights, Darks & Shadows parametric curve",
  },
  {
    key: "pointCurves",
    label: "Point Curves",
    description: "RGB, Red, Green & Blue spline point curves",
  },
  {
    key: "hsl",
    label: "HSL / Color",
    description: "8-band Hue, Saturation & Luminance mixer",
  },
  {
    key: "bwMix",
    label: "B&W Mix",
    description: "Black & White mode and 8-channel B&W luminance mix",
  },
  {
    key: "cameraProfile",
    label: "Camera Profile",
    description: "RAW & Camera color profile rendering intent",
  },
  {
    key: "effects",
    label: "Effects",
    description: "Texture, Clarity, Dehaze & Post-Crop Vignette",
  },
  {
    key: "halation",
    label: "Halation",
    description: "Physical film halation amount, threshold & spread",
  },
  {
    key: "lut3d",
    label: "3D LUT",
    description: "Active 3D color lookup table & intensity",
  },
  {
    key: "colorGrading",
    label: "Color Grading",
    description: "3-Way Shadows, Midtones & Highlights grading, Blending & Balance",
  },
  {
    key: "calibration",
    label: "Camera Calibration",
    description: "Shadow Tint & Red / Green / Blue Primary Hue & Saturation",
  },
  {
    key: "detail",
    label: "Detail & Grain",
    description: "Sharpness & Film Grain",
  },
  {
    key: "noiseReduction",
    label: "Noise Reduction",
    description: "Bilateral Luminance NR & YCbCr Color NR",
  },
  {
    key: "lensCorrections",
    label: "Lens Corrections",
    description: "Distortion, Chromatic Aberration, Defringe & Lens Vignette",
  },
  {
    key: "cropTransform",
    label: "Crop & Transform",
    description: "Crop rect, Straighten, Rotation, Flip & Perspective",
  },
  {
    key: "spots",
    label: "Spot Removal",
    description: "Heal & Clone spot retouching pins",
  },
  {
    key: "masks",
    label: "Masks",
    description: "Local Linear, Radial, Luminance, Color & Brush mask layers",
  },
] as const;

const ALL_GROUP_KEYS: CopyGroupKey[] = COPY_GROUP_SPECS.map((g) => g.key);
const VALID_KEY_SET = new Set<string>(ALL_KEYS);
const VALID_GROUP_SET = new Set<string>(ALL_GROUP_KEYS);

export const DEFAULT_UNCHECKED_COPY_GROUPS: ReadonlySet<CopyGroupKey> = new Set([
  "cropTransform",
  "spots",
  "masks",
]);

export const DEFAULT_CHECKED_COPY_GROUPS: readonly CopyGroupKey[] = ALL_GROUP_KEYS.filter(
  (g) => !DEFAULT_UNCHECKED_COPY_GROUPS.has(g)
);

interface CopySettingsPrefs {
  keys: EditSettingKey[];
  groups: CopyGroupKey[];
  autoSync: boolean;
}

function getSafeStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function isValidCopySettingsPrefs(v: unknown): v is CopySettingsPrefs {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const obj = v as Record<string, unknown>;
  return (
    Array.isArray(obj.keys) &&
    obj.keys.every((k) => typeof k === "string" && VALID_KEY_SET.has(k)) &&
    Array.isArray(obj.groups) &&
    obj.groups.every((g) => typeof g === "string" && VALID_GROUP_SET.has(g)) &&
    (obj.autoSync === undefined || typeof obj.autoSync === "boolean")
  );
}

export function loadCopySettingsPrefs(): CopySettingsPrefs {
  const fallback: CopySettingsPrefs = {
    keys: [...ALL_KEYS],
    groups: [...DEFAULT_CHECKED_COPY_GROUPS],
    autoSync: false,
  };
  const result = safeReadJson<CopySettingsPrefs>(
    getSafeStorage(),
    COPY_SETTINGS_PREFS_STORAGE_KEY,
    isValidCopySettingsPrefs,
    fallback
  );
  return {
    keys: result.value.keys,
    groups: result.value.groups,
    autoSync: Boolean(result.value.autoSync),
  };
}

const autoSyncListeners = new Set<() => void>();

function notifyAutoSyncListeners(): void {
  for (const fn of autoSyncListeners) fn();
}

export function getAutoSyncEnabled(): boolean {
  return loadCopySettingsPrefs().autoSync;
}

export function setAutoSyncEnabled(enabled: boolean): void {
  const current = loadCopySettingsPrefs();
  if (current.autoSync === enabled) return;
  saveCopySettingsPrefs({ ...current, autoSync: enabled });
}

export function subscribeAutoSync(listener: () => void): () => void {
  autoSyncListeners.add(listener);
  return () => {
    autoSyncListeners.delete(listener);
  };
}

export function useAutoSyncEnabled(): boolean {
  return useSyncExternalStore(
    subscribeAutoSync,
    getAutoSyncEnabled,
    getAutoSyncEnabled
  );
}

export function saveCopySettingsPrefs(prefs: CopySettingsPrefs): void {
  safeWriteJson(getSafeStorage(), COPY_SETTINGS_PREFS_STORAGE_KEY, prefs);
  notifyAutoSyncListeners();
}

type EditSettingsWithOptionalCollections = EditSettings & {
  masks?: readonly MaskLayer[];
  spots?: readonly SpotRemoval[];
};

function getMaskCount(edits: EditSettings): number {
  const masks = (edits as EditSettingsWithOptionalCollections).masks;
  return Array.isArray(masks) ? masks.length : 0;
}

function getSpotCount(edits: EditSettings): number {
  const spots = (edits as EditSettingsWithOptionalCollections).spots;
  return Array.isArray(spots) ? spots.length : 0;
}

export function isCopyGroupModified(
  edits: EditSettings,
  group: CopyGroupKey
): boolean {
  switch (group) {
    case "toneCurve":
      return (
        Math.abs(edits.curveHighlights) > 1e-4 ||
        Math.abs(edits.curveLights) > 1e-4 ||
        Math.abs(edits.curveDarks) > 1e-4 ||
        Math.abs(edits.curveShadows) > 1e-4
      );
    case "pointCurves":
      return hasPointCurveEdits(edits);
    case "hsl":
      return hasHslEdits(edits.hsl);
    case "bwMix":
      return edits.bwEnabled || hasBwMixEdits(edits.bwMix);
    case "cameraProfile":
      return edits.cameraProfile !== "standard";
    case "effects": {
      const tex = (edits as EditSettings & { texture?: number }).texture ?? 0;
      return (
        Math.abs(tex) > 1e-4 ||
        Math.abs(edits.clarity) > 1e-4 ||
        Math.abs(edits.dehaze) > 1e-4 ||
        Math.abs(edits.vignette) > 1e-4
      );
    }
    case "halation":
      return hasHalationEdits(edits);
    case "lut3d":
      return hasLut3dEdits(edits.lut3d);
    case "colorGrading":
      return hasColorGradingEdits(edits);
    case "calibration":
      return hasCalibrationEdits(edits);
    case "detail":
      return hasDetailGrainEdits(edits);
    case "noiseReduction":
      return hasNoiseReductionEdits(edits);
    case "lensCorrections":
      return hasLensCorrectionsEdits(edits);
    case "cropTransform":
      return hasCropEdits(edits) || hasPerspectiveEdits(edits);
    case "spots":
      return getSpotCount(edits) > 0;
    case "masks":
      return getMaskCount(edits) > 0;
  }
}

function formatGroupStatus(edits: EditSettings, group: CopyGroupKey): string {
  if (group === "masks") {
    const count = getMaskCount(edits);
    if (count === 0) return "None";
    return `${count} ${count === 1 ? "mask" : "masks"}`;
  }
  if (group === "spots") {
    const count = getSpotCount(edits);
    if (count === 0) return "None";
    return `${count} ${count === 1 ? "spot" : "spots"}`;
  }
  return isCopyGroupModified(edits, group) ? "Modified" : "Default";
}

export const CopySettingsModal: React.FC = () => {
  const {
    copySettingsModalOpen,
    copySettingsModalMode,
    closeCopySettingsModal,
  } = useUi();
  const { selectedPhotoIds } = useCatalog();
  const develop = useDevelop();
  const { selectedPhoto, copySettings, syncSettingsToSelectedPhotos } = develop;
  const pastePreviousEdits = (
    develop as unknown as { pastePreviousEdits?: () => boolean }
  ).pastePreviousEdits;

  const [selected, setSelected] = useState<Set<EditSettingKey>>(
    () => new Set(loadCopySettingsPrefs().keys)
  );
  const [selectedGroups, setSelectedGroups] = useState<Set<CopyGroupKey>>(
    () => new Set(loadCopySettingsPrefs().groups)
  );
  const [autoSync, setAutoSync] = useState<boolean>(
    () => loadCopySettingsPrefs().autoSync
  );
  const [isSyncing, setIsSyncing] = useState<boolean>(false);

  useEffect(() => {
    if (copySettingsModalOpen) {
      const prefs = loadCopySettingsPrefs();
      setSelected(new Set(prefs.keys));
      setSelectedGroups(new Set(prefs.groups));
      setAutoSync(prefs.autoSync);
      setIsSyncing(false);
    }
  }, [copySettingsModalOpen]);

  if (!copySettingsModalOpen || !selectedPhoto) return null;

  const isSyncMode = copySettingsModalMode === "sync";
  const targetCount = selectedPhotoIds.filter(
    (id) => id !== selectedPhoto.id
  ).length;

  const persistSelection = (
    nextKeys: Set<EditSettingKey>,
    nextGroups: Set<CopyGroupKey>,
    nextAutoSync: boolean
  ) => {
    saveCopySettingsPrefs({
      keys: Array.from(nextKeys),
      groups: Array.from(nextGroups),
      autoSync: nextAutoSync,
    });
  };

  const toggleKey = (key: EditSettingKey) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      persistSelection(next, selectedGroups, autoSync);
      return next;
    });
  };

  const toggleGroup = (group: CopyGroupKey) => {
    setSelectedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      persistSelection(selected, next, autoSync);
      return next;
    });
  };

  const toggleAutoSync = () => {
    setAutoSync((prev) => {
      const next = !prev;
      persistSelection(selected, selectedGroups, next);
      return next;
    });
  };

  const checkAll = () => {
    const nextKeys = new Set(ALL_KEYS);
    const nextGroups = new Set(ALL_GROUP_KEYS);
    setSelected(nextKeys);
    setSelectedGroups(nextGroups);
    persistSelection(nextKeys, nextGroups, autoSync);
  };

  const checkNone = () => {
    const nextKeys = new Set<EditSettingKey>();
    const nextGroups = new Set<CopyGroupKey>();
    setSelected(nextKeys);
    setSelectedGroups(nextGroups);
    persistSelection(nextKeys, nextGroups, autoSync);
  };

  const checkModified = () => {
    const modifiedBasic = ALL_KEYS.filter(
      (k) => Math.abs(selectedPhoto.edits[k]) > 1e-4
    );
    const modifiedGroups = ALL_GROUP_KEYS.filter((g) =>
      isCopyGroupModified(selectedPhoto.edits, g)
    );
    const nextKeys = new Set(modifiedBasic);
    const nextGroups = new Set(modifiedGroups);
    setSelected(nextKeys);
    setSelectedGroups(nextGroups);
    persistSelection(nextKeys, nextGroups, autoSync);
  };

  const handlePastePrevious = () => {
    if (isSyncing) return;
    if (pastePreviousEdits?.()) {
      closeCopySettingsModal();
    }
  };

  const totalSelected = selected.size + selectedGroups.size;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (totalSelected === 0 || isSyncing) return;

    const keys = Array.from(selected);
    const groups = Array.from(selectedGroups);
    persistSelection(selected, selectedGroups, autoSync);

    if (isSyncMode) {
      if (targetCount === 0) return;
      setIsSyncing(true);
      try {
        await (
          syncSettingsToSelectedPhotos as (
            k: EditSettingKey[],
            g?: readonly WorkflowCopyGroupKey[]
          ) => Promise<number>
        )(keys, groups);
      } finally {
        setIsSyncing(false);
      }
      return;
    }

    (
      copySettings as (
        k: EditSettingKey[],
        g?: readonly WorkflowCopyGroupKey[]
      ) => void
    )(keys, groups);
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="copy-settings-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSyncing) {
          closeCopySettingsModal();
        }
      }}
    >
      <div
        className="modal-card"
        data-testid="copy-settings-modal"
        data-mode={copySettingsModalMode}
      >
        <div className="modal-header">
          <h2 id="copy-settings-title" className="modal-title">
            {isSyncMode ? <RefreshCw size={15} /> : <Copy size={15} />}
            <span>
              {isSyncMode ? "Sync Develop Settings" : "Copy Develop Settings"}
            </span>
          </h2>
          <button
            type="button"
            className="modal-close-btn"
            disabled={isSyncing}
            onClick={closeCopySettingsModal}
            aria-label={
              isSyncMode
                ? "Close sync settings modal"
                : "Close copy settings modal"
            }
          >
            <X size={16} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="modal-body">
            <div className="copy-source-bar">
              <span className="copy-source-label">Source:</span>
              <span className="copy-source-name truncate">
                {selectedPhoto.fileName}
              </span>
              {isSyncMode && (
                <span
                  data-testid="sync-target-count"
                  className="export-count-badge is-batch tabular-nums"
                  style={{ marginLeft: "auto", flexShrink: 0 }}
                >
                  Syncing to {targetCount} selected{" "}
                  {targetCount === 1 ? "photo" : "photos"}
                </span>
              )}
            </div>

            <div className="copy-quick-actions">
              <button
                type="button"
                data-testid="copy-check-all"
                className="dk-btn dk-btn-subtle"
                onClick={checkAll}
              >
                Check All
              </button>
              <button
                type="button"
                data-testid="copy-check-none"
                className="dk-btn dk-btn-subtle"
                onClick={checkNone}
              >
                Check None
              </button>
              <button
                type="button"
                data-testid="copy-check-modified"
                className="dk-btn dk-btn-subtle"
                onClick={checkModified}
              >
                Modified Only
              </button>
              {pastePreviousEdits && (
                <button
                  type="button"
                  data-testid="btn-paste-previous"
                  className="dk-btn dk-btn-subtle"
                  disabled={isSyncing}
                  onClick={handlePastePrevious}
                  title="Copy tone & color edits from the previous photo (preserves crop, spots & masks)"
                >
                  <History size={12} />
                  <span>Paste Previous</span>
                </button>
              )}
              <button
                type="button"
                role="switch"
                aria-checked={autoSync}
                data-testid="toggle-auto-sync"
                className={`dk-btn dk-btn-subtle copy-autosync-toggle ${autoSync ? "is-active" : ""}`}
                onClick={toggleAutoSync}
                title="Automatically sync develop changes across multi-selected photos"
                style={{ marginLeft: "auto" }}
              >
                <RefreshCw size={11} />
                <span>Auto Sync: {autoSync ? "On" : "Off"}</span>
              </button>
            </div>

            <div className="copy-groups-grid">
              {GROUPS.map((group) => {
                const specs = EDIT_SLIDER_SPECS.filter((s) => s.group === group);
                return (
                  <div key={group} className="copy-group-card">
                    <div className="copy-group-title">{group}</div>
                    {specs.map((spec) => {
                      const val = selectedPhoto.edits[spec.key];
                      const isChecked = selected.has(spec.key);
                      const isMod = Math.abs(val) > 1e-4;
                      return (
                        <label
                          key={spec.key}
                          className={`copy-checkbox-row ${isMod ? "is-modified" : ""}`}
                        >
                          <input
                            type="checkbox"
                            data-testid={`copy-checkbox-${spec.key}`}
                            checked={isChecked}
                            onChange={() => toggleKey(spec.key)}
                          />
                          <span className="copy-checkbox-label">
                            {spec.label}
                          </span>
                          <span className="copy-checkbox-val tabular-nums">
                            ({formatEditValue(spec.key, val)})
                          </span>
                        </label>
                      );
                    })}
                  </div>
                );
              })}
            </div>

            <div
              className="copy-group-card copy-advanced-card"
              style={{ marginTop: 10 }}
            >
              <div className="copy-group-title">
                Color, Detail, Optics, Retouching &amp; Masks
              </div>
              <div
                className="copy-advanced-grid"
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  gap: "6px 12px",
                }}
              >
                {COPY_GROUP_SPECS.map((spec) => {
                  const isChecked = selectedGroups.has(spec.key);
                  const isMod = isCopyGroupModified(
                    selectedPhoto.edits,
                    spec.key
                  );
                  return (
                    <label
                      key={spec.key}
                      className={`copy-checkbox-row ${isMod ? "is-modified" : ""}`}
                      title={spec.description}
                    >
                      <input
                        type="checkbox"
                        data-testid={`copy-checkbox-${spec.key}`}
                        checked={isChecked}
                        onChange={() => toggleGroup(spec.key)}
                      />
                      <span className="copy-checkbox-label">{spec.label}</span>
                      <span className="copy-checkbox-val tabular-nums">
                        ({formatGroupStatus(selectedPhoto.edits, spec.key)})
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="modal-footer">
            <button
              type="button"
              className="dk-btn dk-btn-ghost"
              disabled={isSyncing}
              onClick={closeCopySettingsModal}
            >
              Cancel
            </button>
            {isSyncMode ? (
              <button
                type="submit"
                data-testid="btn-confirm-sync-settings"
                className="dk-btn dk-btn-primary"
                disabled={totalSelected === 0 || targetCount === 0 || isSyncing}
              >
                <RefreshCw size={13} />
                <span>{isSyncing ? "Synchronizing..." : "Synchronize"}</span>
              </button>
            ) : (
              <button
                type="submit"
                data-testid="btn-confirm-copy"
                className="dk-btn dk-btn-primary"
                disabled={totalSelected === 0}
              >
                <Copy size={13} />
                <span>Copy ({totalSelected})</span>
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
};
