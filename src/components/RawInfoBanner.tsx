import React from "react";
import { Aperture, RotateCcw } from "lucide-react";
import type { ExifData } from "../types/photo";
import {
  CAMERA_PROFILE_OPTIONS,
  type CameraProfile,
  isRawFormat,
} from "../types/cr3Types";

export interface RawInfoBannerProps {
  /** Source file format extension (e.g. "cr3", "dng", "jpeg", "png"). */
  format?: string | null;
  /** Parsed EXIF metadata for the currently selected photo. */
  exif?: ExifData | null;
  /** Active camera color profile applied prior to Basic adjustments. */
  cameraProfile: CameraProfile;
  /** Disables profile selector when no photo is selected. */
  disabled?: boolean;
  /** Invoked when the user selects a new Camera Profile. */
  onChangeProfile: (profile: CameraProfile) => void;
}

function formatPillInfo(format?: string | null): {
  label: string;
  tier: "cr3" | "raw" | "standard";
  bitDepth: string;
} {
  const clean = (format ?? "").trim().replace(/^\./, "").toLowerCase();
  if (!clean) {
    return { label: "IMAGE", tier: "standard", bitDepth: "Non-Destructive" };
  }
  if (clean === "cr3") {
    return {
      label: "CR3 · RAW",
      tier: "cr3",
      bitDepth: "14-bit · Non-Destructive",
    };
  }
  if (isRawFormat(clean)) {
    return {
      label: `${clean.toUpperCase()} · RAW`,
      tier: "raw",
      bitDepth: "14-bit · Non-Destructive",
    };
  }
  const normalizedLabel = clean === "jpg" ? "JPEG" : clean.toUpperCase();
  return {
    label: normalizedLabel,
    tier: "standard",
    bitDepth: "8-bit · Non-Destructive",
  };
}

function buildCameraReadout(
  exif?: ExifData | null,
  disabled?: boolean
): string {
  if (disabled && !exif) return "No photo selected";
  const model = exif?.cameraModel?.trim() || exif?.cameraMake?.trim() || "";
  const lens = exif?.lens?.trim() || "";
  if (model && lens) return `${model} · ${lens}`;
  if (model) return model;
  if (lens) return lens;
  return "Unknown Camera";
}

export const RawInfoBanner: React.FC<RawInfoBannerProps> = ({
  format,
  exif,
  cameraProfile,
  disabled = false,
  onChangeProfile,
}) => {
  const pill = formatPillInfo(format);
  const cameraReadout = buildCameraReadout(exif, disabled);
  const isCustomProfile = cameraProfile !== "standard";

  const handleProfileChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    onChangeProfile(e.target.value as CameraProfile);
  };

  const handleResetProfile = () => {
    if (!disabled && isCustomProfile) {
      onChangeProfile("standard");
    }
  };

  return (
    <section
      className={`panel-section raw-profile-panel ${
        pill.tier !== "standard" ? "is-raw-source" : ""
      }`}
      data-testid="panel-raw-profile"
      aria-label="RAW and Camera Profile"
    >
      <div className="raw-profile-top-row">
        <span className={`raw-format-pill is-${pill.tier}`}>{pill.label}</span>
        <span className="raw-bitdepth-indicator tabular-nums">
          {pill.bitDepth}
        </span>
      </div>

      <div
        className="raw-camera-readout truncate"
        data-testid="raw-camera-readout"
        title={cameraReadout}
      >
        <Aperture size={11} className="raw-camera-icon" aria-hidden="true" />
        <span className="truncate">{cameraReadout}</span>
      </div>

      <div className="raw-profile-control-row">
        <label
          htmlFor="dk-camera-profile-select"
          className="raw-profile-label"
          onDoubleClick={handleResetProfile}
          title="Double-click to reset to Camera Standard"
        >
          Profile
        </label>
        <div className="raw-profile-select-wrap">
          <select
            id="dk-camera-profile-select"
            data-testid="select-camera-profile"
            className={`raw-profile-select ${
              isCustomProfile ? "is-modified" : ""
            }`}
            value={cameraProfile}
            disabled={disabled}
            onChange={handleProfileChange}
          >
            {CAMERA_PROFILE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          {isCustomProfile && (
            <button
              type="button"
              className="raw-profile-reset-btn"
              disabled={disabled}
              onClick={handleResetProfile}
              title="Reset profile to Camera Standard"
              aria-label="Reset camera profile to Camera Standard"
            >
              <RotateCcw size={11} />
            </button>
          )}
        </div>
      </div>
    </section>
  );
};
