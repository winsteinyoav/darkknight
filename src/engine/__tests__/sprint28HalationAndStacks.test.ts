import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EDIT_SETTINGS,
  PhotoRecord,
  areEditsEqual,
  buildClipboardEdits,
  createDefaultEditSettings,
  hasEdits,
  hasHalationEdits,
  normalizeEditSettings,
} from "../../types/darkknight";
import {
  applyEditSettingsToRgb,
  applyFullPipelineToRgba,
  applyHalationToRgb,
  getHalationRadius,
  scalePresetEdits,
} from "../colorPipeline";
import { computePass1Signature } from "../pass1Signature";
import {
  SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE,
  buildSpatialDisplayPassFragmentShaderSource,
} from "../shaders/spatialDisplayPass.frag";
import { WebglProgramCache } from "../webglProgramCache";
import { DevelopRenderer } from "../webglRenderer";
import {
  BUILTIN_LUT3D_PRESETS,
  evaluateBuiltinLut3dRgb as engineEvalBuiltin,
  parseCubeLut,
} from "../lut3dEngine";
import {
  BUILTIN_LUT3D_OPTIONS,
  DEFAULT_LUT3D_LOCAL,
  evaluateBuiltinLut3dRgb as uiEvalBuiltin,
  generateCubeLut17,
  normalizeLut3d,
  parseCubeLutText,
} from "../../components/lut3dUiHelper";
import { createBrowserBackend } from "../../services/backend";
import { createTauriClient } from "../../services/backend/tauriClient";
import { STORAGE_CATALOG_KEY } from "../../services/backend/types";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
  getItem(key: string): string | null { return this.map.has(key) ? this.map.get(key)! : null; }
  key(index: number): string | null { return Array.from(this.map.keys())[index] ?? null; }
  removeItem(key: string): void { this.map.delete(key); }
  setItem(key: string, value: string): void { this.map.set(key, value); }
}

function makeMockWebgl2() {
  let idCounter = 1;
  return {
    VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1, TEXTURE0: 0x84c0, TEXTURE1: 0x84c1, TEXTURE2: 0x84c2,
    TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803, TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800,
    CLAMP_TO_EDGE: 0x812f, LINEAR: 0x2601, RGBA: 0x1908, RGBA8: 0x8058, UNSIGNED_BYTE: 0x1401,
    UNPACK_ALIGNMENT: 0x0cf5, FRAMEBUFFER: 0x8d40, COLOR_ATTACHMENT0: 0x8ce0,
    FRAMEBUFFER_COMPLETE: 0x8cd5, TRIANGLE_STRIP: 0x0005,
    isContextLost: () => false,
    createShader: () => ({ id: idCounter++ }), shaderSource: vi.fn(), compileShader: vi.fn(),
    getShaderParameter: () => true, getShaderInfoLog: () => "", deleteShader: vi.fn(),
    createProgram: () => ({ id: idCounter++ }), attachShader: vi.fn(), linkProgram: vi.fn(),
    getProgramParameter: () => true, getProgramInfoLog: () => "", deleteProgram: vi.fn(),
    createVertexArray: () => ({ id: idCounter++ }), bindVertexArray: vi.fn(), deleteVertexArray: vi.fn(),
    createTexture: () => ({ id: idCounter++ }), bindTexture: vi.fn(), texParameteri: vi.fn(),
    texImage2D: vi.fn(), deleteTexture: vi.fn(),
    createFramebuffer: () => ({ id: idCounter++ }), bindFramebuffer: vi.fn(),
    framebufferTexture2D: vi.fn(), checkFramebufferStatus: () => 0x8cd5, deleteFramebuffer: vi.fn(),
    getUniformLocation: (_p: unknown, name: string) => ({ name }),
    useProgram: vi.fn(), activeTexture: vi.fn(), pixelStorei: vi.fn(), viewport: vi.fn(),
    uniform1i: vi.fn(), uniform1f: vi.fn(), uniform1fv: vi.fn(), uniform2f: vi.fn(),
    uniform3f: vi.fn(), uniform3fv: vi.fn(), uniform4f: vi.fn(), uniform4fv: vi.fn(),
    drawArrays: vi.fn(), readPixels: vi.fn(), getExtension: () => null,
  };
}

describe("ARCH-074: Physical 35mm Film Halation & Lazy 7th Bit #ifdef ENABLE_HALATION", () => {
  it("blooms warm red-orange halo (R > G > B) around specular highlight onto adjacent dark pixels with zero shadow crush", () => {
    const w = 32;
    const h = 32;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const isSpec = x >= 14 && x <= 17 && y >= 14 && y <= 17;
        src[i] = isSpec ? 255 : 18;
        src[i + 1] = isSpec ? 255 : 20;
        src[i + 2] = isSpec ? 255 : 24;
        src[i + 3] = 255;
      }
    }

    // Exact identity when halationAmount === 0
    const dstZero = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(
      src, w, h, dstZero, w, h,
      normalizeEditSettings({ ...createDefaultEditSettings(), halationAmount: 0 }),
      { applyCrop: false }
    );
    expect(Array.from(dstZero)).toEqual(Array.from(src));

    // Active CineStill 800T halation
    const dstHalo = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(
      src, w, h, dstHalo, w, h,
      normalizeEditSettings({
        ...createDefaultEditSettings(),
        halationAmount: 90,
        halationThreshold: 75,
        halationSpread: 50,
      }),
      { applyCrop: false }
    );

    // Adjacent dark pixel 1px outside specular hotspot receives warm red-orange bloom (R > G > B)
    const adjIdx = (15 * w + 18) * 4;
    expect(dstHalo[adjIdx]).toBeGreaterThan(src[adjIdx] + 25);
    expect(dstHalo[adjIdx]).toBeGreaterThan(dstHalo[adjIdx + 1]);
    expect(dstHalo[adjIdx + 1]).toBeGreaterThan(dstHalo[adjIdx + 2]);

    // Far dark corner pixel remains completely uncrushed & untouched
    const farIdx = (2 * w + 2) * 4;
    expect([dstHalo[farIdx], dstHalo[farIdx + 1], dstHalo[farIdx + 2]]).toEqual([18, 20, 24]);

    // Single-pixel midtone below threshold is exact identity
    expect(applyHalationToRgb(0.35, 0.37, 0.41, 90, 82)).toEqual([0.35, 0.37, 0.41]);
    expect(applyHalationToRgb(0.95, 0.93, 0.9, 0, 75)).toEqual([0.95, 0.93, 0.9]);
    expect(applyEditSettingsToRgb(0.35, 0.37, 0.41, normalizeEditSettings({ halationAmount: 100 }))).toEqual([
      0.35, 0.37, 0.41,
    ]);
  });

  it("clamps schema ranges, tracks equality/clipboard/preset scaling, and guards lazy 7th Pass-2 shader bit", () => {
    const base = createDefaultEditSettings();
    expect(DEFAULT_EDIT_SETTINGS.halationAmount).toBe(0);
    expect(DEFAULT_EDIT_SETTINGS.halationThreshold).toBe(82);
    expect(DEFAULT_EDIT_SETTINGS.halationSpread).toBe(50);
    expect(hasHalationEdits(base)).toBe(false);
    expect(hasEdits(base)).toBe(false);

    const clamped = normalizeEditSettings({
      halationAmount: 150,
      halationThreshold: 12,
      halationSpread: 2,
    });
    expect(clamped.halationAmount).toBe(100);
    expect(clamped.halationThreshold).toBe(50);
    expect(clamped.halationSpread).toBe(10);
    expect(hasHalationEdits(clamped)).toBe(true);
    expect(hasEdits(clamped)).toBe(true);
    expect(areEditsEqual(base, clamped)).toBe(false);

    const copied = buildClipboardEdits(clamped, [], ["effects"]);
    expect(copied.halationAmount).toBe(100);
    expect(copied.halationThreshold).toBe(50);
    expect(copied.halationSpread).toBe(10);

    const scaled = scalePresetEdits(clamped, 50);
    expect(scaled.halationAmount).toBe(50);
    expect(scaled.halationThreshold).toBe(50);

    // Radius helper clamps cleanly to 1..8
    expect(getHalationRadius(16, 16, 50)).toBe(1);
    expect(getHalationRadius(6000, 4000, 100)).toBe(8);

    // Pass-1 signature excludes Pass-2-only Halation controls
    const sig0 = computePass1Signature(1, 800, 600, true, false, base);
    const sig1 = computePass1Signature(1, 800, 600, true, false, clamped);
    expect(sig1).toBe(sig0);

    // 7th lazy Pass-2 shader bit (64 = 1 << 6)
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).not.toContain("#define ENABLE_HALATION");
    const haloFrag = buildSpatialDisplayPassFragmentShaderSource({ enableHalation: true });
    expect(haloFrag).toContain("#define ENABLE_HALATION 1");
    expect(haloFrag).toContain("uniform float u_halationAmount;");
    expect(WebglProgramCache.getPass2VariantKey(false, false, false, false, false, false, false)).toBe(0);
    expect(WebglProgramCache.getPass2VariantKey(false, false, false, false, false, false, true)).toBe(64);
    expect(WebglProgramCache.getPass2VariantKey(true, true, true, true, true, true, true)).toBe(127);

    const mockGl = makeMockWebgl2();
    const mockCanvas = {
      width: 64,
      height: 64,
      getContext: (t: string) => (t === "webgl2" ? mockGl : null),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;
    const renderer = new DevelopRenderer(mockCanvas);
    expect(renderer.hasCompiledHalationShader()).toBe(false);
    renderer.setImage({ naturalWidth: 64, naturalHeight: 64 } as HTMLImageElement, 64, null);
    renderer.render(base);
    expect(renderer.hasCompiledHalationShader()).toBe(false);

    renderer.render({ ...base, halationAmount: 85, halationThreshold: 78, halationSpread: 60 });
    expect(renderer.hasCompiledHalationShader()).toBe(true);
    expect(renderer.getPass1RenderCount()).toBe(1);
    expect(renderer.getPass2RenderCount()).toBe(2);
    renderer.dispose();
  });
});

describe("ARCH-077: lut3dUiHelper Thin Wrapper Delegation to lut3dEngine", () => {
  it("delegates built-in evaluation, 17^3 .cube export, and .cube parsing cleanly to lut3dEngine", () => {
    expect(BUILTIN_LUT3D_OPTIONS).toBe(BUILTIN_LUT3D_PRESETS);
    expect(DEFAULT_LUT3D_LOCAL).toEqual({ id: null, name: null, intensity: 100 });

    for (const opt of BUILTIN_LUT3D_OPTIONS) {
      expect(uiEvalBuiltin(opt.id, 0.72, 0.45, 0.28)).toEqual(
        engineEvalBuiltin(opt.id, 0.72, 0.45, 0.28)
      );
    }

    const cubeText = generateCubeLut17(
      normalizeEditSettings({
        exposure: 0.3,
        lut3d: { id: "lut-kodak-2383", name: "Kodak 2383 Print", intensity: 80 },
      }),
      "Delegated Grade"
    );
    expect(cubeText).toContain('TITLE "Delegated Grade"');
    expect(cubeText).toContain("LUT_3D_SIZE 17");

    const parsedUi = parseCubeLutText(cubeText, "delegated.cube");
    expect(parsedUi.ok).toBe(true);
    const parsedEngine = parseCubeLut(cubeText);
    if (parsedUi.ok) {
      expect(parsedUi.lut.size).toBe(17);
      expect(parsedUi.lut.cubeData).toEqual(parsedEngine.cubeData);
    }

    expect(parseCubeLutText("LUT_1D_SIZE 32\n0 0 0\n").ok).toBe(false);
    expect(normalizeLut3d({ id: "lut-fuji-eterna", intensity: 120 })).toEqual({
      id: "lut-fuji-eterna",
      name: "Fuji Eterna Warm",
      intensity: 100,
    });
  });
});

describe("ARCH-075 & ARCH-076: Browser Capture Time Shift, Smart Photo Stacking & Reload Persistence", () => {
  it("shifts capturedAt atomically across selected photos and persists across full reload", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const photos = await backend.listPhotos();
    const targetIds = [photos[0].id, photos[1].id];
    const origMs0 = Date.parse(photos[0].capturedAt!);
    const origMs1 = Date.parse(photos[1].capturedAt!);
    const origIso2 = photos[2].capturedAt;

    const res = await backend.shiftCaptureTimeBatch({
      photoIds: targetIds,
      offsetSeconds: 7200, // +2 hours
    });
    expect(res.updatedCount).toBe(2);
    expect(res.photos.length).toBe(2);

    const shifted0 = res.photos.find((p) => p.id === targetIds[0])!;
    const shifted1 = res.photos.find((p) => p.id === targetIds[1])!;
    expect(Date.parse(shifted0.capturedAt!)).toBe(origMs0 + 7200 * 1000);
    expect(Date.parse(shifted1.capturedAt!)).toBe(origMs1 + 7200 * 1000);

    // Reload from persistent storage
    const reloaded = createBrowserBackend({ storage, autoSeed: true });
    const reloadedPhotos = await reloaded.listPhotos();
    expect(Date.parse(reloadedPhotos.find((p) => p.id === targetIds[0])!.capturedAt!)).toBe(
      origMs0 + 7200 * 1000
    );
    expect(reloadedPhotos.find((p) => p.id === photos[2].id)!.capturedAt).toBe(origIso2);
  });

  it("stacks photos with index 0 as hero, persists across reload, unstacks cleanly, and auto-stacks <= 3s bursts", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const photos = await backend.listPhotos();
    const [p0, p1, p2] = photos;

    // Stack p1 as hero (stackOrder 0), p0 (1), p2 (2)
    const stacked = await backend.stackPhotos([p1.id, p0.id, p2.id]);
    expect(stacked.stackId.length).toBeGreaterThan(0);
    expect(stacked.count).toBe(3);
    expect(stacked.photos.map((p) => [p.id, p.stackOrder])).toEqual([
      [p1.id, 0],
      [p0.id, 1],
      [p2.id, 2],
    ]);

    // Verify reload persistence of stackId & stackOrder
    const reloaded1 = createBrowserBackend({ storage, autoSeed: true });
    const list1 = await reloaded1.listPhotos();
    const rHero = list1.find((p) => p.id === p1.id)!;
    const rMember = list1.find((p) => p.id === p2.id)!;
    expect(rHero.stackId).toBe(stacked.stackId);
    expect(rHero.stackOrder).toBe(0);
    expect(rMember.stackId).toBe(stacked.stackId);
    expect(rMember.stackOrder).toBe(2);

    // Unstack cleanly & verify reload persistence
    const unstacked = await reloaded1.unstackPhotos(stacked.stackId);
    expect(unstacked.count).toBe(3);
    expect(unstacked.photos.every((p) => p.stackId === null && p.stackOrder === 0)).toBe(true);

    const reloaded2 = createBrowserBackend({ storage, autoSeed: true });
    const list2 = await reloaded2.listPhotos();
    expect(list2.every((p) => !p.stackId)).toBe(true);

    // Seed exact burst timestamps directly in persisted catalog:
    // Burst A: 3 frames 1s apart; Isolated frame 10 minutes later; Burst B: 2 frames 2s apart
    const rawCatalog = JSON.parse(storage.getItem(STORAGE_CATALOG_KEY)!) as PhotoRecord[];
    const burstTimes = [
      "2026-06-15T12:00:00.000Z",
      "2026-06-15T12:00:01.000Z",
      "2026-06-15T12:00:03.000Z",
      "2026-06-15T12:10:00.000Z",
      "2026-06-15T12:20:00.000Z",
      "2026-06-15T12:20:02.000Z",
    ];
    for (let i = 0; i < Math.min(rawCatalog.length, burstTimes.length); i++) {
      rawCatalog[i].capturedAt = burstTimes[i];
      rawCatalog[i].stackId = null;
      rawCatalog[i].stackOrder = 0;
    }
    storage.setItem(STORAGE_CATALOG_KEY, JSON.stringify(rawCatalog));

    const burstBackend = createBrowserBackend({ storage, autoSeed: false });
    const autoRes = await burstBackend.autoStackByCaptureTime(3);
    expect(autoRes.stacksCreated).toBe(2);
    expect(autoRes.photosStacked).toBe(5);
    expect(autoRes.photos.length).toBe(5);

    const afterAuto = await createBrowserBackend({ storage, autoSeed: false }).listPhotos();
    const isolated = afterAuto.find((p) => p.id === rawCatalog[3].id)!;
    expect(isolated.stackId ?? null).toBeNull();
    const burstA = afterAuto.filter((p) =>
      [rawCatalog[0].id, rawCatalog[1].id, rawCatalog[2].id].includes(p.id)
    );
    expect(new Set(burstA.map((p) => p.stackId)).size).toBe(1);
    expect(burstA[0].stackId).toBeTruthy();
  });

  it("exposes IPC #43-#46 methods on Tauri client cleanly", () => {
    const tauri = createTauriClient(createBrowserBackend);
    expect(tauri.isDesktopRuntime()).toBe(true);
    expect(typeof tauri.shiftCaptureTimeBatch).toBe("function");
    expect(typeof tauri.stackPhotos).toBe("function");
    expect(typeof tauri.unstackPhotos).toBe("function");
    expect(typeof tauri.autoStackByCaptureTime).toBe("function");
  });
});
