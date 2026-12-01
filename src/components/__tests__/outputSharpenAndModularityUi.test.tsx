/**
 * @vitest-environment jsdom
 */
import React, { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  ShortcutDispatchContext,
  handleModifiedShortcut,
} from "../shortcutActions";
import {
  BatchExportModal,
  SingleExportSubmitOptions,
} from "../BatchExportModal";
import {
  BUILT_IN_EXPORT_PRESETS,
  CreateExportPresetInput,
  ExportPresetRecord,
} from "../../types/darkknight";
import { createBrowserBackend } from "../../services/backend";

afterEach(() => {
  cleanup();
});

describe("ARCH-053: Ctrl/Cmd+' Virtual Copy Shortcut Dispatch", () => {
  function makeShortcutCtx(
    overrides: Partial<ShortcutDispatchContext> = {}
  ): ShortcutDispatchContext {
    return {
      activeModule: "library",
      libraryView: "grid",
      selectedPhotoId: "photo-1",
      selectedPhoto: null,
      compareCandidateId: null,
      cropMode: false,
      maskMode: false,
      activeMaskId: null,
      spotMode: false,
      activeSpotId: null,
      autoAdvance: false,
      clipboard: null,
      gridColumnCount: 4,
      setActiveModule: vi.fn(),
      setLibraryView: vi.fn(),
      enterCompareView: vi.fn(),
      enterSurveyView: vi.fn(),
      cycleCompareCandidate: vi.fn(),
      selectAllPhotos: vi.fn(),
      createVirtualCopy: vi.fn().mockResolvedValue(null),
      setFlag: vi.fn().mockResolvedValue(undefined),
      setRating: vi.fn().mockResolvedValue(undefined),
      toggleColorLabel: vi.fn().mockResolvedValue(undefined),
      toggleShowBefore: vi.fn(),
      toggleSplitView: vi.fn(),
      toggleCropMode: vi.fn(),
      toggleMaskMode: vi.fn(),
      toggleMaskOverlay: vi.fn(),
      addMask: vi.fn(),
      toggleSpotMode: vi.fn(),
      deleteSpot: vi.fn(),
      toggleWbPickerMode: vi.fn(),
      toggleReferenceView: vi.fn(),
      toggleAutoAdvance: vi.fn(),
      toggleLeftPanel: vi.fn(),
      toggleRightPanel: vi.fn(),
      toggleBothPanels: vi.fn(),
      toggleSoloStage: vi.fn(),
      rotate90CW: vi.fn(),
      rotate90CCW: vi.fn(),
      toggleZoomFit100: vi.fn(),
      toggleClippingOverlays: vi.fn(),
      toggleSoftProofMode: vi.fn(),
      selectRelativePhoto: vi.fn(),
      openExportModal: vi.fn(),
      openCopySettingsModal: vi.fn(),
      openSyncSettingsModal: vi.fn(),
      openEnhanceModal: vi.fn(),
      applyAutoEnhance: vi.fn(),
      pasteSettings: vi.fn(),
      undo: vi.fn(),
      redo: vi.fn(),
      ...overrides,
    };
  }

  it("invokes createVirtualCopy on Ctrl+' and Cmd+' in Library and Develop", () => {
    const ctxLib = makeShortcutCtx({ activeModule: "library" });
    const evCtrl = new KeyboardEvent("keydown", {
      key: "'",
      code: "Quote",
      ctrlKey: true,
      cancelable: true,
    });
    expect(handleModifiedShortcut(evCtrl, ctxLib)).toBe(true);
    expect(evCtrl.defaultPrevented).toBe(true);
    expect(ctxLib.createVirtualCopy).toHaveBeenCalledTimes(1);

    const ctxDev = makeShortcutCtx({ activeModule: "develop" });
    const evMeta = new KeyboardEvent("keydown", {
      key: "'",
      metaKey: true,
      cancelable: true,
    });
    expect(handleModifiedShortcut(evMeta, ctxDev)).toBe(true);
    expect(evMeta.defaultPrevented).toBe(true);
    expect(ctxDev.createVirtualCopy).toHaveBeenCalledTimes(1);

    const ctxNone = makeShortcutCtx({ selectedPhotoId: null });
    const evNone = new KeyboardEvent("keydown", { key: "'", ctrlKey: true });
    expect(handleModifiedShortcut(evNone, ctxNone)).toBe(true);
    expect(ctxNone.createVirtualCopy).not.toHaveBeenCalled();
  });
});

describe("AC-D12.6: BatchExportModal Output Sharpening UI & Preset Persistence", () => {
  const samplePhoto = {
    id: "p1",
    fileName: "IMG_1024.CR3",
    width: 6000,
    height: 4000,
    capturedAt: "2026-04-12T10:00:00.000Z",
    importedAt: "2026-04-12T10:05:00.000Z",
  };

  it("toggles output sharpening controls, forwards options on submit, and saves/restores via Export Presets", async () => {
    const onExportSingle = vi.fn<
      (photoId: string, options: SingleExportSubmitOptions) => Promise<void>
    >(async () => {});

    const Harness: React.FC = () => {
      const [presets, setPresets] = useState<ExportPresetRecord[]>([
        ...BUILT_IN_EXPORT_PRESETS,
      ]);
      const handleSave = async (
        input: CreateExportPresetInput
      ): Promise<ExportPresetRecord> => {
        const created: ExportPresetRecord = {
          id: "custom-sharpen-preset",
          name: input.name,
          isBuiltin: false,
          format: input.format,
          quality: input.quality,
          maxEdge: input.maxEdge,
          namingTemplate: input.namingTemplate,
          watermark: input.watermark ?? null,
          ...(input.outputSharpening
            ? { outputSharpening: input.outputSharpening }
            : {}),
          createdAt: "2026-05-01T00:00:00.000Z",
        };
        setPresets((prev) => [...prev, created]);
        return created;
      };
      return React.createElement(BatchExportModal, {
        isOpen: true,
        photos: [samplePhoto],
        onClose: () => {},
        onExportSingle,
        exportPresets: presets,
        onSaveExportPreset: handleSave,
      });
    };

    render(React.createElement(Harness));

    const toggle = screen.getByTestId(
      "toggle-export-output-sharpening"
    ) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.queryByTestId("select-export-sharpen-target")).toBeNull();
    expect(screen.queryByTestId("select-export-sharpen-amount")).toBeNull();

    // Enable output sharpening -> reveals target & amount selects
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);

    const targetSelect = screen.getByTestId(
      "select-export-sharpen-target"
    ) as HTMLSelectElement;
    const amountSelect = screen.getByTestId(
      "select-export-sharpen-amount"
    ) as HTMLSelectElement;
    expect(targetSelect.value).toBe("screen");
    expect(amountSelect.value).toBe("standard");

    // Configure Glossy + High and export
    fireEvent.change(targetSelect, { target: { value: "glossy" } });
    fireEvent.change(amountSelect, { target: { value: "high" } });

    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-confirm-export"));
    });
    expect(onExportSingle).toHaveBeenCalledTimes(1);
    expect(onExportSingle.mock.calls[0][1].outputSharpening).toEqual({
      enabled: true,
      target: "glossy",
      amount: "high",
    });

    // Save preset with Matte + Low
    fireEvent.change(targetSelect, { target: { value: "matte" } });
    fireEvent.change(amountSelect, { target: { value: "low" } });
    fireEvent.click(screen.getByTestId("btn-save-export-preset-toggle"));
    fireEvent.change(screen.getByTestId("export-preset-name-input"), {
      target: { value: "Fine Art Matte Print" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-confirm-save-export-preset"));
    });

    // Apply built-in preset (no output sharpening -> resets checkbox to unchecked)
    const presetSelect = screen.getByTestId(
      "export-preset-select"
    ) as HTMLSelectElement;
    fireEvent.change(presetSelect, {
      target: { value: "export-web-2048-jpeg" },
    });
    expect(toggle.checked).toBe(false);
    expect(screen.queryByTestId("select-export-sharpen-target")).toBeNull();

    // Re-apply saved custom preset -> restores enabled + matte + low
    fireEvent.change(presetSelect, {
      target: { value: "custom-sharpen-preset" },
    });
    expect(toggle.checked).toBe(true);
    expect(
      (screen.getByTestId("select-export-sharpen-target") as HTMLSelectElement)
        .value
    ).toBe("matte");
    expect(
      (screen.getByTestId("select-export-sharpen-amount") as HTMLSelectElement)
        .value
    ).toBe("low");
  });

  it("persists outputSharpening inside browser backend export presets", async () => {
    const backend = createBrowserBackend({ storage: null, autoSeed: false });
    const created = await backend.createExportPreset({
      name: "Web Crisp 2048",
      format: "jpeg",
      quality: 88,
      maxEdge: 2048,
      namingTemplate: "{original}_web",
      watermark: null,
      outputSharpening: { enabled: true, target: "screen", amount: "standard" },
    });
    expect(created.outputSharpening).toEqual({
      enabled: true,
      target: "screen",
      amount: "standard",
    });

    const list = await backend.listExportPresets();
    const found = list.find((p) => p.id === created.id);
    expect(found?.outputSharpening).toEqual({
      enabled: true,
      target: "screen",
      amount: "standard",
    });
  });
});
