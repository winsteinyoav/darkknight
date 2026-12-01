/**
 * @vitest-environment jsdom
 */
import React, { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  applyOutputSharpeningRgba,
  resolveOutputSharpenParams,
} from "../outputSharpen";
import * as masteryMath from "../masteryMath";
import * as spotHealMath from "../spotHealMath";
import * as dkPresetCodec from "../dkPresetCodec";
import {
  ShortcutDispatchContext,
  handleModifiedShortcut,
} from "../../components/shortcutActions";
import {
  BatchExportModal,
  SingleExportSubmitOptions,
} from "../../components/BatchExportModal";
import {
  BUILT_IN_EXPORT_PRESETS,
  CreateExportPresetInput,
  ExportPresetRecord,
  OutputSharpenAmount,
  OutputSharpenTarget,
} from "../../types/darkknight";
import { createBrowserBackend } from "../../services/backend";

afterEach(() => {
  cleanup();
});

function lanczos3(x: number): number {
  const ax = Math.abs(x);
  if (ax < 1e-8) return 1;
  if (ax >= 3) return 0;
  const px = Math.PI * ax;
  return (Math.sin(px) / px) * (Math.sin(px / 3) / (px / 3));
}

function buildDownscaledStepEdge(
  outW: number,
  outH: number,
  lowVal = 48,
  highVal = 208
): Uint8ClampedArray {
  // 2x source sharp step edge at center, downscaled 2x with a 1D Lanczos-3 filter
  const srcW = outW * 2;
  const srcRow = new Float32Array(srcW);
  for (let x = 0; x < srcW; x++) {
    srcRow[x] = x < srcW / 2 ? lowVal : highVal;
  }

  const dstRow = new Uint8Array(outW);
  for (let x = 0; x < outW; x++) {
    const center = (x + 0.5) * 2 - 0.5;
    let sum = 0;
    let wSum = 0;
    for (let sx = Math.floor(center) - 6; sx <= Math.ceil(center) + 6; sx++) {
      const clamped = Math.max(0, Math.min(srcW - 1, sx));
      const w = lanczos3((sx - center) / 2);
      sum += srcRow[clamped] * w;
      wSum += w;
    }
    dstRow[x] = Math.max(0, Math.min(255, Math.round(sum / wSum)));
  }

  const rgba = new Uint8ClampedArray(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const idx = (y * outW + x) * 4;
      const v = dstRow[x];
      rgba[idx] = v;
      rgba[idx + 1] = v;
      rgba[idx + 2] = v;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

function maxHorizontalEdgeGradient(
  rgba: Uint8ClampedArray,
  w: number,
  h: number
): number {
  const row = Math.floor(h / 2);
  let maxGrad = 0;
  for (let x = 1; x < w - 1; x++) {
    const a = rgba[(row * w + x - 1) * 4];
    const b = rgba[(row * w + x) * 4];
    maxGrad = Math.max(maxGrad, Math.abs(b - a));
  }
  return maxGrad;
}

function maxHaloOvershoot(
  before: Uint8ClampedArray,
  after: Uint8ClampedArray,
  w: number,
  h: number
): number {
  let maxOver = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let localMin = 255;
      let localMax = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const cy = Math.max(0, Math.min(h - 1, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const cx = Math.max(0, Math.min(w - 1, x + dx));
          const v = before[(cy * w + cx) * 4];
          if (v < localMin) localMin = v;
          if (v > localMax) localMax = v;
        }
      }
      const outV = after[(y * w + x) * 4];
      if (outV > localMax) maxOver = Math.max(maxOver, outV - localMax);
      if (outV < localMin) maxOver = Math.max(maxOver, localMin - outV);
    }
  }
  return maxOver;
}

describe("ARCH-052: Smart Post-Resize Output Sharpening (AC-D12.2)", () => {
  it("recovers >= 12% perpendicular edge acutance on a 2x downscaled step edge with <= 2/255 halo overshoot", () => {
    const w = 32;
    const h = 16;
    const base = buildDownscaledStepEdge(w, h, 48, 208);
    // Slightly soften transition by 1 Gaussian blur to simulate realistic multi-tap resize roll-off
    const soft = new Uint8ClampedArray(base);
    for (let y = 0; y < h; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = (y * w + x) * 4;
        const v = Math.round(
          (base[i - 4] + base[i] * 2 + base[i + 4]) / 4
        );
        soft[i] = v;
        soft[i + 1] = v;
        soft[i + 2] = v;
      }
    }
    const snapshot = new Uint8ClampedArray(soft);

    const sharpened = applyOutputSharpeningRgba(soft, w, h, {
      enabled: true,
      target: "screen",
      amount: "standard",
    });

    // Source buffer must never be mutated
    expect(soft).toEqual(snapshot);

    const beforeGrad = maxHorizontalEdgeGradient(soft, w, h);
    const afterGrad = maxHorizontalEdgeGradient(sharpened, w, h);
    const recoveryRatio = (afterGrad - beforeGrad) / beforeGrad;

    expect(recoveryRatio).toBeGreaterThanOrEqual(0.12);
    expect(maxHaloOvershoot(soft, sharpened, w, h)).toBeLessThanOrEqual(2);
  });

  it("returns an exact unmodified copy when disabled, null, or smaller than 3x3", () => {
    const src = buildDownscaledStepEdge(16, 12, 40, 210);
    const off = applyOutputSharpeningRgba(src, 16, 12, {
      enabled: false,
      target: "matte",
      amount: "high",
    });
    expect(off).not.toBe(src);
    expect(Array.from(off)).toEqual(Array.from(src));

    const omitted = applyOutputSharpeningRgba(src, 16, 12, null);
    expect(Array.from(omitted)).toEqual(Array.from(src));

    const tiny = new Uint8ClampedArray(2 * 2 * 4).fill(128);
    const tinyOut = applyOutputSharpeningRgba(tiny, 2, 2, {
      enabled: true,
      target: "screen",
      amount: "high",
    });
    expect(Array.from(tinyOut)).toEqual(Array.from(tiny));
  });

  it("keeps all 9 target x amount combinations halo-bounded (<= 2/255) and preserves alpha", () => {
    const w = 24;
    const h = 16;
    const src = buildDownscaledStepEdge(w, h, 45, 210);
    for (let i = 3; i < src.length; i += 4) src[i] = 200;

    const targets: OutputSharpenTarget[] = ["screen", "glossy", "matte"];
    const amounts: OutputSharpenAmount[] = ["low", "standard", "high"];

    for (const target of targets) {
      let prevGain = 0;
      for (const amount of amounts) {
        const params = resolveOutputSharpenParams({ enabled: true, target, amount });
        expect(params.gain).toBeGreaterThan(prevGain);
        expect(params.blurPasses).toBe(target === "matte" ? 2 : 1);
        prevGain = params.gain;

        const out = applyOutputSharpeningRgba(src, w, h, {
          enabled: true,
          target,
          amount,
        });
        expect(out.length).toBe(src.length);
        expect(maxHaloOvershoot(src, out, w, h)).toBeLessThanOrEqual(2);
        for (let i = 3; i < out.length; i += 4) {
          expect(out[i]).toBe(200);
        }
      }
    }
  });
});

describe("ARCH-053: masteryMath.ts Split & Re-Export Integrity", () => {
  it("preserves 100% symbol re-exports from spotHealMath.ts and dkPresetCodec.ts", () => {
    expect(masteryMath.computeAutoSpotSource).toBe(spotHealMath.computeAutoSpotSource);
    expect(masteryMath.computeSpotFeatherAlpha).toBe(spotHealMath.computeSpotFeatherAlpha);
    expect(masteryMath.blendSpotPixel).toBe(spotHealMath.blendSpotPixel);
    expect(masteryMath.applySpotsToImageBuffer).toBe(spotHealMath.applySpotsToImageBuffer);
    expect(masteryMath.validateDkPresetJson).toBe(dkPresetCodec.validateDkPresetJson);
    expect(masteryMath.serializeDkPreset).toBe(dkPresetCodec.serializeDkPreset);
  });

  it("runs spot heal buffer processing and .dkpreset roundtrip identically through masteryMath", () => {
    const w = 32;
    const h = 32;
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      buf[i * 4] = 180;
      buf[i * 4 + 1] = 180;
      buf[i * 4 + 2] = 180;
      buf[i * 4 + 3] = 255;
    }
    // Paint a dark blemish at center (16, 16)
    const centerIdx = (16 * w + 16) * 4;
    buf[centerIdx] = 20;
    buf[centerIdx + 1] = 20;
    buf[centerIdx + 2] = 20;

    const autoSrc = masteryMath.computeAutoSpotSource(0.5, 0.5, 0.04);
    const healed = masteryMath.applySpotsToImageBuffer(buf, w, h, [
      {
        id: "spot-1",
        targetX: 0.5,
        targetY: 0.5,
        sourceX: autoSrc.sourceX,
        sourceY: autoSrc.sourceY,
        radius: 0.04,
        feather: 40,
        opacity: 100,
        mode: "heal",
      },
    ]);
    expect(healed[centerIdx]).toBeGreaterThan(150);

    const json = masteryMath.serializeDkPreset("Studio Matte", "User", {
      exposure: 0.35,
      contrast: 12,
    });
    const parsed = masteryMath.validateDkPresetJson(json);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.preset.name).toBe("Studio Matte");
      expect(parsed.preset.edits).toEqual({ exposure: 0.35, contrast: 12 });
    }
    expect(masteryMath.validateDkPresetJson("{bad json").ok).toBe(false);
  });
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
