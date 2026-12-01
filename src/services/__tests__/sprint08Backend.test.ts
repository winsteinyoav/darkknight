import React from "react";
import { act, render, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createBrowserBackend } from "../backend";
import {
  BUILT_IN_EXPORT_PRESETS,
  applyClipboardToEdits,
  areEditsEqual,
  buildClipboardEdits,
  createDefaultEditSettings,
  hasEdits,
  hasNoiseReductionEdits,
  isCopyGroupModified,
  normalizeEditSettings,
} from "../../types/darkknight";
import {
  applyFullPipelineToRgba,
  applyNoiseReductionToRgba,
  computeNeutralizingWb,
} from "../../engine/colorPipeline";
import {
  DarkKnightContextValue,
  DarkKnightProvider,
  useDarkKnight,
} from "../../store/useDarkKnightStore";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

describe("Sprint 8 — Export Presets CRUD, Built-In Guard & Reload Persistence", () => {
  it("seeds all 4 canonical built-in export presets, persists custom CRUD, and rejects built-in deletion", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });

    const initial = await backend.listExportPresets();
    expect(initial.length).toBe(4);
    expect(initial.every((p) => p.isBuiltin)).toBe(true);

    const byId = new Map(initial.map((p) => [p.id, p]));
    expect(byId.get("export-web-2048-jpeg")).toMatchObject({
      name: "Web 2048px JPEG",
      format: "jpeg",
      quality: 85,
      maxEdge: 2048,
      namingTemplate: "{original}_web",
      watermark: null,
    });
    expect(byId.get("export-print-full-png")).toMatchObject({
      name: "Print Full-Res PNG",
      format: "png",
      quality: 100,
      maxEdge: null,
      namingTemplate: "{original}_print",
      watermark: null,
    });
    expect(byId.get("export-instagram-webp")).toMatchObject({
      name: "Social 1080px WebP",
      format: "webp",
      quality: 82,
      maxEdge: 1080,
      namingTemplate: "{date}_{seq}_{original}",
      watermark: null,
    });
    expect(byId.get("export-client-proof")).toMatchObject({
      name: "Client Proof Watermarked",
      format: "jpeg",
      quality: 78,
      maxEdge: 1600,
      namingTemplate: "{original}_proof",
      watermark: {
        enabled: true,
        text: "© Proof — Do Not Print",
        opacity: 55,
        position: "bottom-right",
        fontSize: 28,
      },
    });

    // Reject empty name
    await expect(
      backend.createExportPreset({
        name: "   ",
        format: "jpeg",
        quality: 80,
        maxEdge: 2048,
        namingTemplate: "{original}",
      })
    ).rejects.toThrow(/empty/i);

    // Create custom preset (clamps quality)
    const created = await backend.createExportPreset({
      name: "  My 4K WebP  ",
      format: "webp",
      quality: 150,
      maxEdge: 3840,
      namingTemplate: "{original}_4k",
      watermark: {
        enabled: true,
        text: "© Studio",
        opacity: 60,
        position: "bottom-left",
        fontSize: 32,
      },
    });
    expect(created.isBuiltin).toBe(false);
    expect(created.name).toBe("My 4K WebP");
    expect(created.quality).toBe(100);
    expect(created.maxEdge).toBe(3840);
    expect(created.watermark?.text).toBe("© Studio");

    // Reject deleting any built-in export preset
    for (const builtin of BUILT_IN_EXPORT_PRESETS) {
      await expect(backend.deleteExportPreset(builtin.id)).rejects.toThrow(
        "Cannot delete built-in export preset"
      );
    }

    // Simulate reload with fresh backend instance sharing storage
    const reloaded = createBrowserBackend({ storage, autoSeed: true });
    const afterReload = await reloaded.listExportPresets();
    expect(afterReload.length).toBe(5);
    expect(afterReload.some((p) => p.id === created.id && p.name === "My 4K WebP")).toBe(true);
    // Built-ins come first (isBuiltin DESC, name ASC)
    expect(afterReload.slice(0, 4).every((p) => p.isBuiltin)).toBe(true);
    expect(afterReload[4].isBuiltin).toBe(false);

    // Delete custom preset and verify persistence
    expect(await reloaded.deleteExportPreset(created.id)).toBe(true);
    expect(await reloaded.deleteExportPreset(created.id)).toBe(false);

    const afterDelete = createBrowserBackend({ storage, autoSeed: true });
    expect((await afterDelete.listExportPresets()).length).toBe(4);
  });
});

describe("Sprint 8 — EditSettings Noise Reduction Schema & Detail Copy Group", () => {
  it("normalizes legacy edits to 0, clamps 0..100, and integrates with hasEdits/areEditsEqual/detail clipboard", () => {
    const legacy = normalizeEditSettings({ exposure: 0.5 });
    expect(legacy.nrLuminance).toBe(0);
    expect(legacy.nrColor).toBe(0);

    const defaults = createDefaultEditSettings();
    expect(defaults.nrLuminance).toBe(0);
    expect(defaults.nrColor).toBe(0);
    expect(hasEdits(defaults)).toBe(false);
    expect(hasNoiseReductionEdits(defaults)).toBe(false);

    const clamped = normalizeEditSettings({ nrLuminance: 140, nrColor: -20 });
    expect(clamped.nrLuminance).toBe(100);
    expect(clamped.nrColor).toBe(0);
    expect(hasEdits(clamped)).toBe(true);
    expect(hasNoiseReductionEdits(clamped)).toBe(true);
    expect(isCopyGroupModified(clamped, "detail")).toBe(true);
    expect(areEditsEqual(defaults, clamped)).toBe(false);

    const source = normalizeEditSettings({
      sharpness: 35,
      grainAmount: 20,
      nrLuminance: 65,
      nrColor: 45,
    });
    const copied = buildClipboardEdits(source, [], ["detail"]);
    expect(copied.nrLuminance).toBe(65);
    expect(copied.nrColor).toBe(45);

    const pasted = applyClipboardToEdits(defaults, {
      sourcePhotoId: "p1",
      sourcePhotoName: "a.dng",
      selectedKeys: [],
      selectedGroups: ["detail"],
      edits: copied,
    });
    expect(pasted.nrLuminance).toBe(65);
    expect(pasted.nrColor).toBe(45);
    expect(pasted.sharpness).toBe(35);
    expect(pasted.grainAmount).toBe(20);
  });
});

describe("Sprint 8 — computeNeutralizingWb & Bilateral/YCbCr Noise Reduction", () => {
  it("neutralizes neutral gray, cool blue, warm orange, and green casts accurately", () => {
    expect(computeNeutralizingWb(0.5, 0.5, 0.5)).toEqual({
      temperature: 0,
      tint: 0,
    });

    const cool = computeNeutralizingWb(0.3, 0.4, 0.7);
    expect(cool.temperature).toBeGreaterThan(0);

    const warm = computeNeutralizingWb(0.8, 0.5, 0.3);
    expect(warm.temperature).toBeLessThan(0);

    const green = computeNeutralizingWb(0.4, 0.7, 0.4);
    expect(green.temperature).toBe(0);
    expect(green.tint).toBeGreaterThan(0);

    // Extreme dark values are safely floored at 0.02 and clamped to [-100, 100]
    const dark = computeNeutralizingWb(0, 0, 1);
    expect(dark.temperature).toBeGreaterThanOrEqual(-100);
    expect(dark.temperature).toBeLessThanOrEqual(100);
    expect(dark.tint).toBeGreaterThanOrEqual(-100);
    expect(dark.tint).toBeLessThanOrEqual(100);
  });

  it("bilateral Luminance NR reduces flat-region noise while preserving sharp step edges", () => {
    const w = 32;
    const h = 32;
    const src = new Uint8ClampedArray(w * h * 4);

    // Left half (x < 16): noisy dark flat ~50 ± 10; Right half (x >= 16): clean bright 220
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const checker = (x + y) % 2 === 0 ? 10 : -10;
        const val = x < 16 ? 50 + checker : 220;
        src[i] = val;
        src[i + 1] = val;
        src[i + 2] = val;
        src[i + 3] = 255;
      }
    }

    const out = applyNoiseReductionToRgba(src, w, h, 100, 0);

    // Measure variance in flat left interior (x in 2..13, y in 2..29)
    const variance = (buf: Uint8ClampedArray) => {
      let sum = 0;
      let count = 0;
      for (let y = 2; y < h - 2; y++) {
        for (let x = 2; x < 14; x++) {
          sum += buf[(y * w + x) * 4];
          count++;
        }
      }
      const mean = sum / count;
      let vSum = 0;
      for (let y = 2; y < h - 2; y++) {
        for (let x = 2; x < 14; x++) {
          const d = buf[(y * w + x) * 4] - mean;
          vSum += d * d;
        }
      }
      return vSum / count;
    };

    const rawVar = variance(src);
    const denoisedVar = variance(out);
    expect(denoisedVar).toBeLessThan(rawVar * 0.5);

    // Sharp step edge across x=15 -> x=16 remains crisp (>= 140 delta)
    const leftEdge = out[(16 * w + 15) * 4];
    const rightEdge = out[(16 * w + 16) * 4];
    expect(rightEdge - leftEdge).toBeGreaterThan(140);
  });

  it("YCbCr Color NR reduces chroma speckle while preserving luminance Y", () => {
    const w = 16;
    const h = 16;
    const src = new Uint8ClampedArray(w * h * 4);
    const luma = (r: number, g: number, b: number) =>
      0.299 * r + 0.587 * g + 0.114 * b;

    // Alternating red-ish and blue-ish chroma speckle with identical luminance Y = 128
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if ((x + y) % 2 === 0) {
          // Cr = +25, Cb = -25 around Y=128
          src[i] = 163;
          src[i + 1] = 119;
          src[i + 2] = 84;
        } else {
          // Cr = -25, Cb = +25 around Y=128
          src[i] = 93;
          src[i + 1] = 137;
          src[i + 2] = 172;
        }
        src[i + 3] = 255;
      }
    }

    const dst = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(
      src,
      w,
      h,
      dst,
      w,
      h,
      normalizeEditSettings({ nrColor: 100 }),
      { applyCrop: false }
    );

    let rawChromaEnergy = 0;
    let outChromaEnergy = 0;
    let maxLumaDiff = 0;
    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        const i = (y * w + x) * 4;
        const rIn = src[i], gIn = src[i + 1], bIn = src[i + 2];
        const rOut = dst[i], gOut = dst[i + 1], bOut = dst[i + 2];
        rawChromaEnergy += Math.abs(rIn - bIn);
        outChromaEnergy += Math.abs(rOut - bOut);
        maxLumaDiff = Math.max(
          maxLumaDiff,
          Math.abs(luma(rOut, gOut, bOut) - luma(rIn, gIn, bIn))
        );
      }
    }

    expect(outChromaEnergy).toBeLessThan(rawChromaEnergy * 0.5);
    expect(maxLumaDiff).toBeLessThanOrEqual(2.5);
  });
});

describe("Sprint 8 — Store Ergonomics (Auto-Advance default false, WB Eyedropper, Reference View & NR Reset)", () => {
  it("defaults autoAdvance to false and coordinates WB Eyedropper, Reference View pinning, and NR reset", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    let storeRef: DarkKnightContextValue | null = null;

    const Harness: React.FC = () => {
      storeRef = useDarkKnight();
      return null;
    };

    render(
      React.createElement(DarkKnightProvider, {
        backend,
        children: React.createElement(Harness),
      })
    );

    await waitFor(() => {
      expect(storeRef?.isLoading).toBe(false);
      expect(storeRef?.photos.length).toBeGreaterThanOrEqual(2);
      expect(storeRef?.exportPresets.length).toBe(4);
    });

    // Auto-Advance MUST default to false for Sprint 1-7 determinism
    expect(storeRef!.autoAdvance).toBe(false);
    act(() => {
      storeRef!.toggleAutoAdvance();
    });
    expect(storeRef!.autoAdvance).toBe(true);
    act(() => {
      storeRef!.toggleAutoAdvance();
    });
    expect(storeRef!.autoAdvance).toBe(false);

    const firstPhotoId = storeRef!.photos[0].id;
    const secondPhotoId = storeRef!.photos[1].id;
    expect(storeRef!.selectedPhotoId).toBe(firstPhotoId);

    // WB Eyedropper: enter -> sample cool blue -> updates temp/tint, logs "WB Eyedropper", auto-exits
    act(() => {
      storeRef!.toggleWbPickerMode();
    });
    expect(storeRef!.wbPickerMode).toBe(true);

    act(() => {
      storeRef!.applyWbEyedropperSample(0.3, 0.4, 0.7);
    });
    expect(storeRef!.wbPickerMode).toBe(false);
    expect(storeRef!.selectedPhoto?.edits.temperature).toBeGreaterThan(0);
    expect(
      storeRef!.historyEntries.some((h) => h.label === "WB Eyedropper")
    ).toBe(true);

    // Undo restores neutral WB
    act(() => {
      storeRef!.undo();
    });
    expect(storeRef!.selectedPhoto?.edits.temperature).toBe(0);

    // Reference View: toggle ON auto-picks non-active photo; pinning updates referencePhotoId WITHOUT changing selectedPhotoId
    act(() => {
      storeRef!.toggleReferenceView();
    });
    expect(storeRef!.referenceViewActive).toBe(true);
    expect(storeRef!.referencePhotoId).toBe(secondPhotoId);
    expect(storeRef!.selectedPhotoId).toBe(firstPhotoId);

    const thirdPhotoId = storeRef!.photos[2].id;
    act(() => {
      storeRef!.pinReferencePhoto(thirdPhotoId);
    });
    expect(storeRef!.referencePhotoId).toBe(thirdPhotoId);
    expect(storeRef!.selectedPhotoId).toBe(firstPhotoId);

    // Reset Noise Reduction zeroes nrLuminance & nrColor cleanly
    act(() => {
      storeRef!.updateEditPatch({ nrLuminance: 75, nrColor: 60 }, "NR Test", true);
    });
    expect(storeRef!.selectedPhoto?.edits.nrLuminance).toBe(75);
    expect(storeRef!.selectedPhoto?.edits.nrColor).toBe(60);

    act(() => {
      storeRef!.resetNoiseReduction();
    });
    expect(storeRef!.selectedPhoto?.edits.nrLuminance).toBe(0);
    expect(storeRef!.selectedPhoto?.edits.nrColor).toBe(0);

    // Drain any microtask background smart-collection refreshes cleanly inside act
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  });
});
