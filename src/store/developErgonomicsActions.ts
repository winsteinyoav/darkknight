import React from "react";
import {
  CreateExportPresetInput,
  EditSettings,
  ExportPresetRecord,
  PhotoRecord,
  formatEditValue,
  hasNoiseReductionEdits,
  normalizeEditSettings,
} from "../types/darkknight";
import { computeNeutralizingWb } from "../engine/colorPipeline";
import { BackendService } from "../services/backend";
import { StoreBridge, ToastMessage } from "./storeTypes";

const errMsg = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

export interface DevelopErgonomicsActionDeps {
  backend: BackendService;
  bridgeRef: React.MutableRefObject<StoreBridge>;
  getLivePhoto: (photoId?: string | null) => PhotoRecord | null;
  applyDiscreteEdit: (
    photoId: string,
    label: string,
    nextRawEdits: EditSettings
  ) => boolean;
  refreshExportPresets: () => Promise<void>;
  showToast: (
    message: string,
    detail?: string,
    type?: ToastMessage["type"],
    isExport?: boolean
  ) => void;
}

export function createDevelopErgonomicsActions(
  deps: DevelopErgonomicsActionDeps
) {
  const {
    backend,
    bridgeRef,
    getLivePhoto,
    applyDiscreteEdit,
    refreshExportPresets,
    showToast,
  } = deps;

  const applyWbEyedropperSample = (r: number, g: number, b: number) => {
    const current = getLivePhoto();
    if (!current) {
      bridgeRef.current.exitWbPickerModeIfActive();
      return;
    }

    const { temperature, tint } = computeNeutralizingWb(r, g, b);
    const nextEdits = normalizeEditSettings({
      ...current.edits,
      temperature,
      tint,
    });
    applyDiscreteEdit(current.id, "WB Eyedropper", nextEdits);
    bridgeRef.current.exitWbPickerModeIfActive();
    showToast(
      "White Balance neutralized",
      `Temp ${formatEditValue("temperature", temperature)} • Tint ${formatEditValue("tint", tint)}`,
      "success"
    );
  };

  const resetNoiseReduction = () => {
    const current = getLivePhoto();
    if (!current) return;
    if (!hasNoiseReductionEdits(current.edits)) return;
    applyDiscreteEdit(
      current.id,
      "Reset Noise Reduction",
      normalizeEditSettings({
        ...current.edits,
        nrLuminance: 0,
        nrColor: 0,
        nrDetail: 50,
        nrSmoothness: 50,
        nrNightMode: false,
      })
    );
  };

  const applyNightDenoisePreset = () => {
    const current = getLivePhoto();
    if (!current) return;
    applyDiscreteEdit(
      current.id,
      "Night Denoise",
      normalizeEditSettings({
        ...current.edits,
        nrNightMode: true,
        nrLuminance: 65,
        nrColor: 80,
        nrDetail: 60,
        nrSmoothness: 75,
      })
    );
  };

  const createExportPreset = async (
    input: CreateExportPresetInput
  ): Promise<ExportPresetRecord | null> => {
    try {
      const created = await backend.createExportPreset(input);
      await refreshExportPresets();
      showToast(`Saved export preset "${created.name}"`, undefined, "success");
      return created;
    } catch (err) {
      showToast("Failed to save export preset", errMsg(err), "error");
      return null;
    }
  };

  const deleteExportPreset = async (presetId: string): Promise<boolean> => {
    try {
      const deleted = await backend.deleteExportPreset(presetId);
      if (deleted) {
        await refreshExportPresets();
        showToast("Deleted export preset", undefined, "info");
      }
      return deleted;
    } catch (err) {
      showToast("Could not delete export preset", errMsg(err), "error");
      return false;
    }
  };

  return {
    applyWbEyedropperSample,
    resetNoiseReduction,
    applyNightDenoisePreset,
    createExportPreset,
    deleteExportPreset,
  };
}
