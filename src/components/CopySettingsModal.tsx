import React, { useEffect, useState } from "react";
import { Copy, RefreshCw, X } from "lucide-react";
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
import { useCatalog, useDevelop, useUi } from "../store/useDarkKnightStore";

const GROUPS: ReadonlyArray<SliderSpec["group"]> = [
  "White Balance",
  "Tone",
  "Presence",
];

const ALL_KEYS: EditSettingKey[] = EDIT_SLIDER_SPECS.map((s) => s.key);

export type CopyGroupKey =
  | "toneCurve"
  | "hsl"
  | "effects"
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
    key: "effects",
    label: "Effects",
    description: "Texture, Clarity, Dehaze & Post-Crop Vignette",
  },
  {
    key: "colorGrading",
    label: "Color Grading",
    description: "Split Toning highlights, shadows & balance",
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
    description: "Crop rect, Straighten, Rotation & Flip",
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
      return (
        hasHslEdits(edits.hsl) ||
        edits.bwEnabled ||
        hasBwMixEdits(edits.bwMix) ||
        edits.cameraProfile !== "standard"
      );
    case "effects": {
      const tex = (edits as EditSettings & { texture?: number }).texture ?? 0;
      return (
        Math.abs(tex) > 1e-4 ||
        Math.abs(edits.clarity) > 1e-4 ||
        Math.abs(edits.dehaze) > 1e-4 ||
        Math.abs(edits.vignette) > 1e-4 ||
        hasHalationEdits(edits) ||
        hasLut3dEdits(edits.lut3d)
      );
    }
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
  const { selectedPhoto, copySettings, syncSettingsToSelectedPhotos } =
    useDevelop();

  const [selected, setSelected] = useState<Set<EditSettingKey>>(
    () => new Set(ALL_KEYS)
  );
  const [selectedGroups, setSelectedGroups] = useState<Set<CopyGroupKey>>(
    () => new Set(ALL_GROUP_KEYS)
  );
  const [isSyncing, setIsSyncing] = useState<boolean>(false);

  useEffect(() => {
    if (copySettingsModalOpen) {
      setSelected(new Set(ALL_KEYS));
      setSelectedGroups(new Set(ALL_GROUP_KEYS));
      setIsSyncing(false);
    }
  }, [copySettingsModalOpen]);

  if (!copySettingsModalOpen || !selectedPhoto) return null;

  const isSyncMode = copySettingsModalMode === "sync";
  const targetCount = selectedPhotoIds.filter(
    (id) => id !== selectedPhoto.id
  ).length;

  const toggleKey = (key: EditSettingKey) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleGroup = (group: CopyGroupKey) => {
    setSelectedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return next;
    });
  };

  const checkAll = () => {
    setSelected(new Set(ALL_KEYS));
    setSelectedGroups(new Set(ALL_GROUP_KEYS));
  };

  const checkNone = () => {
    setSelected(new Set());
    setSelectedGroups(new Set());
  };

  const checkModified = () => {
    const modifiedBasic = ALL_KEYS.filter(
      (k) => Math.abs(selectedPhoto.edits[k]) > 1e-4
    );
    const modifiedGroups = ALL_GROUP_KEYS.filter((g) =>
      isCopyGroupModified(selectedPhoto.edits, g)
    );
    setSelected(new Set(modifiedBasic));
    setSelectedGroups(new Set(modifiedGroups));
  };

  const totalSelected = selected.size + selectedGroups.size;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (totalSelected === 0 || isSyncing) return;

    const keys = Array.from(selected);
    const groups = Array.from(selectedGroups);

    if (isSyncMode) {
      if (targetCount === 0) return;
      setIsSyncing(true);
      try {
        await syncSettingsToSelectedPhotos(keys, groups);
      } finally {
        setIsSyncing(false);
      }
      return;
    }

    copySettings(keys, groups);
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
