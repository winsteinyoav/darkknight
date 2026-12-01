import React, { useEffect, useMemo, useRef, useState } from "react";
import { BookmarkPlus, Check, SlidersHorizontal, Trash2, X } from "lucide-react";
import {
  BUILTIN_EXPORT_PRESETS,
  CreateExportPresetInput,
  EXPORT_PRESET_NAME_MAX_LENGTH,
  ExportFormat,
  ExportPresetRecord,
  ExportWatermark,
  OutputSharpeningOptions,
  isBuiltinExportPresetId,
  sanitizeCreateExportPresetInput,
  sanitizeExportPresetName,
  sortExportPresets,
} from "../types/denoiseExportPresets";

export type D14ExportColorSpace = "srgb" | "displayP3" | "adobeRgb";

export function sanitizeExportColorSpace(
  raw?: string | null
): D14ExportColorSpace {
  if (raw === "displayP3" || raw === "adobeRgb") return raw;
  return "srgb";
}

export interface ExportPresetCurrentSettings {
  format: ExportFormat;
  quality: number;
  maxEdge: number | null;
  namingTemplate: string;
  watermark: ExportWatermark | null;
  outputSharpening?: OutputSharpeningOptions | null;
  colorSpace?: D14ExportColorSpace;
}

export interface ExportPresetsBarProps {
  /** Built-in + user export presets. Falls back to BUILTIN_EXPORT_PRESETS when omitted/empty. */
  presets?: readonly ExportPresetRecord[];
  /** Optional controlled selected preset ID (falls back to internal selection state when omitted). */
  selectedPresetId?: string | null;
  /** Current modal form settings captured when saving a new custom export preset. */
  currentSettings: ExportPresetCurrentSettings;
  /** Disables all preset controls while export or storage mutation is active. */
  disabled?: boolean;
  /** Invoked immediately when a preset is chosen from the dropdown. */
  onApplyPreset: (preset: ExportPresetRecord) => void;
  /** Invoked when the user confirms saving current modal settings as a custom preset. */
  onSavePreset: (
    input: CreateExportPresetInput
  ) => Promise<ExportPresetRecord | void> | ExportPresetRecord | void;
  /** Invoked when the user deletes a selected user-created preset. */
  onDeletePreset: (
    presetId: string
  ) => Promise<boolean | void> | boolean | void;
}

function formatPresetBadge(preset: ExportPresetRecord): string {
  const fmt = preset.format === "tiff16" ? "TIFF 16" : preset.format.toUpperCase();
  const qual =
    preset.format === "png" || preset.format === "tiff16"
      ? "Lossless"
      : `${preset.quality}%`;
  const edge = preset.maxEdge ? `${preset.maxEdge}px` : "Full-Res";
  const wm = preset.watermark?.enabled ? " · Watermark" : "";
  const sh = preset.outputSharpening?.enabled ? " · Sharpen" : "";
  const csRaw = (preset as { colorSpace?: string }).colorSpace;
  const cs =
    csRaw === "displayP3"
      ? " · P3"
      : csRaw === "adobeRgb"
        ? " · Adobe RGB"
        : "";
  return `${fmt} · ${qual} · ${edge}${cs}${sh}${wm}`;
}

export const ExportPresetsBar: React.FC<ExportPresetsBarProps> = ({
  presets,
  selectedPresetId,
  currentSettings,
  disabled = false,
  onApplyPreset,
  onSavePreset,
  onDeletePreset,
}) => {
  const isControlled = selectedPresetId !== undefined;
  const [internalSelectedId, setInternalSelectedId] = useState<string>("");
  const [isSaveOpen, setIsSaveOpen] = useState<boolean>(false);
  const [draftName, setDraftName] = useState<string>("");
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  const orderedPresets = useMemo(() => {
    const source =
      presets && presets.length > 0 ? presets : BUILTIN_EXPORT_PRESETS;
    return sortExportPresets(source);
  }, [presets]);

  const builtinPresets = useMemo(
    () => orderedPresets.filter((p) => p.isBuiltin),
    [orderedPresets]
  );
  const userPresets = useMemo(
    () => orderedPresets.filter((p) => !p.isBuiltin),
    [orderedPresets]
  );

  const rawSelectedId = isControlled
    ? (selectedPresetId ?? "")
    : internalSelectedId;

  const activePreset = useMemo(
    () => orderedPresets.find((p) => p.id === rawSelectedId) ?? null,
    [orderedPresets, rawSelectedId]
  );

  const effectiveSelectValue = activePreset ? activePreset.id : "";

  const canDeleteSelected = Boolean(
    activePreset &&
      !activePreset.isBuiltin &&
      !isBuiltinExportPresetId(activePreset.id)
  );

  useEffect(() => {
    if (isSaveOpen) {
      nameInputRef.current?.focus();
    }
  }, [isSaveOpen]);

  const handleSelectChange = (nextId: string) => {
    setErrorMsg(null);
    if (!isControlled) {
      setInternalSelectedId(nextId);
    }
    if (!nextId) return;
    const found = orderedPresets.find((p) => p.id === nextId);
    if (found) {
      onApplyPreset(found);
    }
  };

  const openSaveForm = () => {
    setErrorMsg(null);
    setDraftName("");
    setIsSaveOpen(true);
  };

  const closeSaveForm = () => {
    setErrorMsg(null);
    setDraftName("");
    setIsSaveOpen(false);
  };

  const handleConfirmSave = async () => {
    if (disabled || isBusy) return;
    const cleanName = sanitizeExportPresetName(draftName);
    if (!cleanName) {
      setErrorMsg("Enter a preset name first.");
      nameInputRef.current?.focus();
      return;
    }

    const activeWatermark = currentSettings.watermark?.enabled
      ? currentSettings.watermark
      : null;

    const activeSharpen = currentSettings.outputSharpening?.enabled
      ? currentSettings.outputSharpening
      : undefined;

    const sanitized = sanitizeCreateExportPresetInput({
      name: cleanName,
      format: currentSettings.format,
      quality: currentSettings.quality,
      maxEdge: currentSettings.maxEdge,
      namingTemplate: currentSettings.namingTemplate,
      watermark: activeWatermark,
      ...(activeSharpen ? { outputSharpening: activeSharpen } : {}),
    });
    const cs = sanitizeExportColorSpace(currentSettings.colorSpace);
    const payload: CreateExportPresetInput & { colorSpace?: D14ExportColorSpace } = {
      ...sanitized,
      colorSpace: cs,
    };

    setIsBusy(true);
    setErrorMsg(null);
    try {
      const created = await onSavePreset(payload);
      if (!isControlled && created && typeof created === "object" && created.id) {
        setInternalSelectedId(created.id);
      }
      setDraftName("");
      setIsSaveOpen(false);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to save export preset."
      );
    } finally {
      setIsBusy(false);
    }
  };

  const handleDeleteSelected = async () => {
    if (disabled || isBusy || !activePreset || !canDeleteSelected) return;
    setIsBusy(true);
    setErrorMsg(null);
    try {
      await onDeletePreset(activePreset.id);
      if (!isControlled) {
        setInternalSelectedId("");
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to delete export preset."
      );
    } finally {
      setIsBusy(false);
    }
  };

  const controlsDisabled = disabled || isBusy;

  return (
    <div
      className="form-field export-presets-bar"
      data-testid="export-presets-bar"
    >
      <div className="export-presets-header">
        <label htmlFor="export-preset-select-el" className="export-presets-title">
          <SlidersHorizontal size={12} className="export-presets-icon" />
          <span>Export Preset</span>
        </label>
        {activePreset && (
          <span
            className="export-presets-summary tabular-nums"
            title={activePreset.namingTemplate}
          >
            {formatPresetBadge(activePreset)}
          </span>
        )}
      </div>

      <div className="export-presets-controls-row">
        <select
          id="export-preset-select-el"
          data-testid="export-preset-select"
          className="export-preset-select"
          value={effectiveSelectValue}
          disabled={controlsDisabled}
          onChange={(e) => handleSelectChange(e.target.value)}
          aria-label="Select Export Preset"
        >
          <option value="">Custom Settings…</option>

          {builtinPresets.length > 0 && (
            <optgroup label="Built-in Presets">
              {builtinPresets.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.name}
                </option>
              ))}
            </optgroup>
          )}

          {userPresets.length > 0 && (
            <optgroup label="Custom Presets">
              {userPresets.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.name}
                </option>
              ))}
            </optgroup>
          )}
        </select>

        <button
          type="button"
          data-testid="btn-save-export-preset-toggle"
          className={`export-preset-action-btn ${isSaveOpen ? "is-active" : ""}`}
          disabled={controlsDisabled}
          aria-expanded={isSaveOpen}
          onClick={() => (isSaveOpen ? closeSaveForm() : openSaveForm())}
          title="Save current export configuration as a reusable preset"
        >
          <BookmarkPlus size={12} />
          <span>Save Preset</span>
        </button>

        <button
          type="button"
          data-testid="btn-delete-export-preset"
          className="export-preset-action-btn export-preset-btn-delete"
          disabled={controlsDisabled || !canDeleteSelected}
          onClick={() => void handleDeleteSelected()}
          title={
            activePreset?.isBuiltin
              ? "Built-in presets cannot be deleted"
              : activePreset
                ? `Delete "${activePreset.name}"`
                : "Select a custom preset to delete"
          }
          aria-label="Delete selected custom export preset"
        >
          <Trash2 size={12} />
          <span>Delete</span>
        </button>
      </div>

      {isSaveOpen && (
        <div className="export-preset-save-row">
          <input
            ref={nameInputRef}
            type="text"
            data-testid="export-preset-name-input"
            className="dk-text-input export-preset-name-input"
            value={draftName}
            maxLength={EXPORT_PRESET_NAME_MAX_LENGTH}
            disabled={controlsDisabled}
            placeholder="Preset name (e.g. My 4K WebP)"
            aria-label="New export preset name"
            onChange={(e) => {
              setDraftName(e.target.value);
              if (errorMsg) setErrorMsg(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                void handleConfirmSave();
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeSaveForm();
              }
            }}
          />

          <button
            type="button"
            data-testid="btn-confirm-save-export-preset"
            className="dk-btn dk-btn-primary export-preset-confirm-btn"
            disabled={controlsDisabled || sanitizeExportPresetName(draftName).length === 0}
            onClick={() => void handleConfirmSave()}
          >
            <Check size={12} />
            <span>Save</span>
          </button>

          <button
            type="button"
            className="export-preset-cancel-btn"
            disabled={controlsDisabled}
            onClick={closeSaveForm}
            aria-label="Cancel saving export preset"
            title="Cancel"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {errorMsg && (
        <div className="export-preset-error" role="alert">
          {errorMsg}
        </div>
      )}
    </div>
  );
};
