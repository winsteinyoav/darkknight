// @vitest-environment jsdom
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import goldenSpec from "../../../shared/pipeline_golden_vectors.json";
import {
  DEFAULT_EDIT_SETTINGS,
  EditSettings,
  HdrFboMode,
  areEditsEqual,
  buildClipboardEdits,
  createDefaultBwMix,
  createDefaultEditSettings,
  createDefaultMaskIntersect,
  hasBwMixEdits,
  hasEdits,
  normalizeEditSettings,
} from "../../types/darkknight";
import {
  LINEAR_TO_SRGB_LUT,
  SRGB_TO_LINEAR_LUT,
  applyBwMixToRgb,
  applyDcpDehazePixel,
  applyEdgeGatedDefringeToRgb,
  applyEditSettingsToRgb,
  applyFullPipelineToRgba,
  applyTextureToRgb,
  getClarityRadius,
  getDcpDehazeRadius,
  getDefringeRadius,
  getGrainCellSize,
  getSharpnessRadius,
  getTextureRadii,
  mapOutputUvToSourceUv,
  scalePresetEdits,
  warpLensDistortionUv,
} from "../colorPipeline";
import { WebglProgramCache } from "../webglProgramCache";
import { computePass1Signature } from "../pass1Signature";
import { DEMO_PHOTO_SPECS } from "../../services/demoGallery";
import {
  clearSourceAnalysisProvider,
  registerSourceAnalysisProvider,
} from "../../services/sourceAnalysisChannel";
import { LensCorrectionsPanel } from "../../components/LensCorrectionsPanel";
import { BUILTIN_PRESETS } from "../../services/builtinPresets";
import {
  registerCloseFlushListener,
  resolveDesktopImageResponse,
} from "../../services/backend";
import {
  applyDehaze,
  applyHslMixer,
  applyVignette,
  evaluateParametricCurve,
} from "../colorToolsMath";
import { applySplitToning, deterministicGrainNoise } from "../colorGradingMath";
import {
  DECODED_IMAGE_CACHE_MAX_ENTRIES,
  DecodedImageLruCache,
  DevelopRenderer,
  HISTOGRAM_FBO_HEIGHT,
  HISTOGRAM_FBO_WIDTH,
  clearDecodedImageCache,
  computeDataUrlCacheKey,
  previewImageLruCache,
  renderEditedBlob,
  stampWatermarkOnCanvas,
} from "../webglRenderer";
import { COLOR_PASS_FRAGMENT_SHADER_SOURCE } from "../shaders/colorPass.frag";
import {
  SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE,
  buildSpatialDisplayPassFragmentShaderSource,
} from "../shaders/spatialDisplayPass.frag";
import { computeColorRangeMaskAlpha, computeMaskAlpha } from "../maskMath";
import { evaluateMaskAlphaPixel } from "../colorPipeline";
import { createDefaultMaskLayer } from "../../types/maskTypes";
import {
  applyColorDenoiseBuffer,
  applyLuminanceDenoiseBuffer,
  rgbToYCbCr,
} from "../denoiseMath";
import { ErrorBoundary } from "../../components/ErrorBoundary";
import {
  COPY_GROUP_SPECS,
  isCopyGroupModified,
} from "../../components/CopySettingsModal";
import { buildSprint1To8ClipboardEdits } from "../../store/developWorkflowActions";
import { applyClipboardToEdits } from "../../types/darkknight";

interface GoldenVector {
  id: string;
  inputRgb: [number, number, number];
  edits: Partial<EditSettings>;
  uv?: [number, number];
  pixelCoords?: [number, number];
  expectedRgb: [number, number, number];
}

function buildEditsFromPartial(partial: Partial<EditSettings>): EditSettings {
  const base = createDefaultEditSettings();
  return normalizeEditSettings({
    ...base,
    ...partial,
    hsl: {
      ...base.hsl,
      ...(partial.hsl ?? {}),
    },
    bwMix: {
      ...base.bwMix,
      ...(partial.bwMix ?? {}),
    },
  });
}

describe("ARCH-003 / ARCH-014 / ARCH-018 / ARCH-021 / ARCH-036 / ARCH-040 / ARCH-042 / ARCH-046-074: Cross-Engine Golden Vector Parity (108 Canonical Vectors)", () => {
  const vectors = goldenSpec.vectors as unknown as GoldenVector[];
  const maxAllowedDelta = goldenSpec.maxChannelDelta; // 2/255

  it("loads 108 canonical vectors (54 v1 Legacy + 12 v2 HDR + 4 D8 Color Range + 4 D9 Perspective + 4 D10 3-Way Grading + 6 D11 Brush/Defringe/Texture + 4 D12 Spatial DCP Dehaze + 8 D13 B&W Mix & Mask Intersect + 4 D14 Film Curve Presets & Full Stress + 4 D16 True 3D LUT + 4 D18 Physical Film Halation) and matches applyEditSettingsToRgb within 1e-4", () => {
    expect(goldenSpec.version).toBe("0.28.0");
    expect(vectors.length).toBeGreaterThanOrEqual(108);
    expect(vectors.length).toBe(108);

    const v1Count = vectors.filter((v) => v.edits.processVersion === 1).length;
    const v2Count = vectors.filter((v) => v.edits.processVersion === 2).length;
    expect(v1Count).toBe(54);
    expect(v2Count).toBe(54);

    for (const vec of vectors) {
      const edits = buildEditsFromPartial(vec.edits);
      const [outR, outG, outB] = applyEditSettingsToRgb(
        vec.inputRgb[0],
        vec.inputRgb[1],
        vec.inputRgb[2],
        edits,
        vec.uv,
        vec.pixelCoords
      );

      expect(
        Math.abs(outR - vec.expectedRgb[0]),
        `${vec.id} R mismatch`
      ).toBeLessThanOrEqual(1e-4);
      expect(
        Math.abs(outG - vec.expectedRgb[1]),
        `${vec.id} G mismatch`
      ).toBeLessThanOrEqual(1e-4);
      expect(
        Math.abs(outB - vec.expectedRgb[2]),
        `${vec.id} B mismatch`
      ).toBeLessThanOrEqual(1e-4);
    }
  });

  it("matches LUT-accelerated applyFullPipelineToRgba (fast-path & fused float path) within <= 2/255 across all 74 golden vectors", () => {
    for (const vec of vectors) {
      // Skip vectors requiring custom pixel coordinates or non-center UV for 1x1 buffer check
      if (vec.pixelCoords) continue;
      const edits = buildEditsFromPartial(vec.edits);

      const src = new Uint8ClampedArray([
        Math.round(vec.inputRgb[0] * 255),
        Math.round(vec.inputRgb[1] * 255),
        Math.round(vec.inputRgb[2] * 255),
        255,
      ]);

      // For UV/spatial-dependent vectors (Vignette, Lens, Perspective, Texture, Masks, Spots, NR), sample on a 21x21 grid
      const needsUvGrid =
        (Boolean(vec.uv) &&
          (edits.vignette !== 0 ||
            edits.lensVignette !== 0 ||
            edits.lensDistortion !== 0 ||
            edits.perspectiveVertical !== 0 ||
            edits.perspectiveHorizontal !== 0 ||
            edits.masks.length > 0 ||
            edits.spots.length > 0)) ||
        Math.abs(edits.texture) > 1e-4 ||
        (edits.processVersion >= 2 && Math.abs(edits.dehaze) > 1e-4) ||
        edits.halationAmount > 1e-4 ||
        edits.nrLuminance > 0 ||
        edits.nrColor > 0;
      if (needsUvGrid) {
        const w = 21;
        const h = 21;
        const gridSrc = new Uint8ClampedArray(w * h * 4);
        const gridDst = new Uint8ClampedArray(w * h * 4);
        for (let i = 0; i < w * h; i++) {
          gridSrc[i * 4] = src[0];
          gridSrc[i * 4 + 1] = src[1];
          gridSrc[i * 4 + 2] = src[2];
          gridSrc[i * 4 + 3] = 255;
        }
        applyFullPipelineToRgba(gridSrc, w, h, gridDst, w, h, edits, {
          applyCrop: false,
        });
        const sampleUv = vec.uv ?? [0.5, 0.5];
        const px = Math.round(sampleUv[0] * (w - 1));
        const py = Math.round(sampleUv[1] * (h - 1));
        const idx = (py * w + px) * 4;
        expect(
          Math.abs(gridDst[idx] / 255 - vec.expectedRgb[0]),
          `${vec.id} LUT R`
        ).toBeLessThanOrEqual(maxAllowedDelta);
        expect(
          Math.abs(gridDst[idx + 1] / 255 - vec.expectedRgb[1]),
          `${vec.id} LUT G`
        ).toBeLessThanOrEqual(maxAllowedDelta);
        expect(
          Math.abs(gridDst[idx + 2] / 255 - vec.expectedRgb[2]),
          `${vec.id} LUT B`
        ).toBeLessThanOrEqual(maxAllowedDelta);
        continue;
      }

      const dst = new Uint8ClampedArray(4);
      applyFullPipelineToRgba(src, 1, 1, dst, 1, 1, edits, {
        applyCrop: false,
      });

      expect(
        Math.abs(dst[0] / 255 - vec.expectedRgb[0]),
        `${vec.id} LUT R`
      ).toBeLessThanOrEqual(maxAllowedDelta);
      expect(
        Math.abs(dst[1] / 255 - vec.expectedRgb[1]),
        `${vec.id} LUT G`
      ).toBeLessThanOrEqual(maxAllowedDelta);
      expect(
        Math.abs(dst[2] / 255 - vec.expectedRgb[2]),
        `${vec.id} LUT B`
      ).toBeLessThanOrEqual(maxAllowedDelta);
    }
  });

  it("exposes accurate 4096-entry gamma LUTs and deduplicated helper parity", () => {
    expect(SRGB_TO_LINEAR_LUT.length).toBe(4097);
    expect(LINEAR_TO_SRGB_LUT.length).toBe(4097);
    expect(SRGB_TO_LINEAR_LUT[0]).toBe(0);
    expect(SRGB_TO_LINEAR_LUT[4096]).toBeCloseTo(1, 6);
    expect(LINEAR_TO_SRGB_LUT[2048]).toBeCloseTo(Math.pow(0.5, 1 / 2.2), 5);

    // Resolution-normalized clarity radius, sharpness radius & grain cell size (ARCH-014)
    expect(getClarityRadius(6, 6)).toBe(1);
    expect(getClarityRadius(1200, 800)).toBe(2);
    expect(getClarityRadius(1600, 1067)).toBe(3);

    expect(getSharpnessRadius(1000, 1000)).toBe(1);
    expect(getSharpnessRadius(6000, 4000)).toBe(6);

    expect(getGrainCellSize(1000, 1000, 0)).toBe(1);
    expect(getGrainCellSize(6000, 4000, 0)).toBe(6);
    expect(getGrainCellSize(1000, 1000, 25)).toBe(2);

    // Optical lens distortion UV warp symmetry & identity at center
    expect(warpLensDistortionUv(0.5, 0.5, 50)).toEqual([0.5, 0.5]);
    const [wu, wv] = warpLensDistortionUv(0.1, 0.1, -50);
    expect(wu).toBeCloseTo(wv, 6);
    expect(wu).toBeGreaterThanOrEqual(0);
    expect(wu).toBeLessThan(0.1);

    // Canonical built-in presets loaded from shared/builtin_presets.json
    expect(BUILTIN_PRESETS.length).toBe(8);
    expect(BUILTIN_PRESETS.every((p) => p.isBuiltin)).toBe(true);

    // Wrapper parity checks
    const curveVal = evaluateParametricCurve(0.65, {
      curveShadows: 0,
      curveDarks: -60,
      curveLights: 80,
      curveHighlights: 0,
    });
    expect(curveVal).toBeGreaterThan(0.7);
    expect(applyDehaze(0.5, 0.5, 0.5, 0)).toEqual([0.5, 0.5, 0.5]);
    expect(applyVignette(0.6, 0.5, 0.4, 0.5, 0.5, -100)).toEqual([
      0.6, 0.5, 0.4,
    ]);
    expect(
      applyHslMixer(0.5, 0.5, 0.5, createDefaultEditSettings().hsl)
    ).toEqual([0.5, 0.5, 0.5]);
    expect(
      applySplitToning(0.4, 0.5, 0.6, {
        splitHighlightHue: 40,
        splitHighlightSat: 0,
        splitShadowHue: 220,
        splitShadowSat: 0,
        splitBalance: 0,
      })
    ).toEqual([0.4, 0.5, 0.6]);
    expect(deterministicGrainNoise(17, 42)).toBeCloseTo(
      deterministicGrainNoise(17, 42),
      6
    );
  });
});

describe("ARCH-001 & ARCH-005: LRU Cache, 2-Pass WebGL2 FBO & Context-Loss Resilience", () => {
  it("enforces bounded LRU eviction (max 8 entries) and fast dataUrl key generation", () => {
    const cache = new DecodedImageLruCache(DECODED_IMAGE_CACHE_MAX_ENTRIES);
    expect(cache.maxEntries).toBe(8);

    const longA = `data:image/jpeg;base64,${"A".repeat(500)}1`;
    const longB = `data:image/jpeg;base64,${"A".repeat(500)}2`;
    expect(computeDataUrlCacheKey(longA)).not.toBe(
      computeDataUrlCacheKey(longB)
    );

    for (let i = 0; i < 10; i++) {
      const fakeImg = { naturalWidth: 100, naturalHeight: 100 } as HTMLImageElement;
      cache.set(`photo-url-${i}`, { img: fakeImg, sourceHistogram: null });
    }
    expect(cache.size).toBe(8);
    expect(cache.evictions).toBe(2);
    // Oldest 2 (0 and 1) were evicted; 2..9 remain
    expect(cache.get("photo-url-0")).toBeUndefined();
    expect(cache.get("photo-url-1")).toBeUndefined();
    expect(cache.get("photo-url-2")).toBeDefined();
    expect(cache.hits).toBe(1);
    expect(cache.misses).toBe(2);
  });

  it("executes 2-pass WebGL2 FBO render, 160x120 unclipped histogram readback, context-loss recovery & zero-leak dispose", () => {
    const listeners = new Map<string, EventListener[]>();
    const loseContextSpy = vi.fn();
    const readPixelsSpy = vi.fn(
      (
        _x: number,
        _y: number,
        _w: number,
        _h: number,
        _fmt: number,
        _type: number,
        dst: Uint8Array
      ) => {
        dst.fill(128);
      }
    );
    const drawArraysSpy = vi.fn();
    const bindFramebufferSpy = vi.fn();
    let contextLostFlag = false;
    let idCounter = 1;

    const mockGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      TEXTURE_2D: 0x0de1,
      TEXTURE0: 0x84c0,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      CLAMP_TO_EDGE: 0x812f,
      LINEAR: 0x2601,
      RGBA: 0x1908,
      RGBA8: 0x8058,
      UNSIGNED_BYTE: 0x1401,
      UNPACK_ALIGNMENT: 0x0cf5,
      FRAMEBUFFER: 0x8d40,
      COLOR_ATTACHMENT0: 0x8ce0,
      FRAMEBUFFER_COMPLETE: 0x8cd5,
      TRIANGLE_STRIP: 0x0005,
      isContextLost: () => contextLostFlag,
      createShader: () => ({ id: idCounter++ }),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: () => true,
      getShaderInfoLog: () => "",
      deleteShader: vi.fn(),
      createProgram: () => ({ id: idCounter++ }),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: () => true,
      getProgramInfoLog: () => "",
      deleteProgram: vi.fn(),
      createVertexArray: () => ({ id: idCounter++ }),
      bindVertexArray: vi.fn(),
      deleteVertexArray: vi.fn(),
      createTexture: () => ({ id: idCounter++ }),
      bindTexture: vi.fn(),
      texParameteri: vi.fn(),
      texImage2D: vi.fn(),
      deleteTexture: vi.fn(),
      createFramebuffer: () => ({ id: idCounter++ }),
      bindFramebuffer: bindFramebufferSpy,
      framebufferTexture2D: vi.fn(),
      checkFramebufferStatus: () => 0x8cd5,
      deleteFramebuffer: vi.fn(),
      getUniformLocation: (_prog: unknown, name: string) => ({ name }),
      useProgram: vi.fn(),
      activeTexture: vi.fn(),
      pixelStorei: vi.fn(),
      viewport: vi.fn(),
      uniform1i: vi.fn(),
      uniform1f: vi.fn(),
      uniform2f: vi.fn(),
      uniform3f: vi.fn(),
      uniform3fv: vi.fn(),
      uniform4f: vi.fn(),
      drawArrays: drawArraysSpy,
      flush: vi.fn(),
      readPixels: readPixelsSpy,
      getExtension: (name: string) =>
        name === "WEBGL_lose_context" ? { loseContext: loseContextSpy } : null,
    };

    const mockCanvas = {
      width: 1200,
      height: 800,
      getContext: (type: string) => (type === "webgl2" ? mockGl : null),
      addEventListener: (type: string, fn: EventListener) => {
        const arr = listeners.get(type) ?? [];
        arr.push(fn);
        listeners.set(type, arr);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        const arr = listeners.get(type) ?? [];
        listeners.set(
          type,
          arr.filter((f) => f !== fn)
        );
      },
    } as unknown as HTMLCanvasElement;

    const modes: Array<"webgl2" | "canvas2d"> = [];
    const renderer = new DevelopRenderer(mockCanvas, (m) => modes.push(m));
    expect(renderer.mode).toBe("webgl2");

    const fakeImg = {
      naturalWidth: 1200,
      naturalHeight: 800,
    } as HTMLImageElement;
    renderer.setImage(fakeImg, 1600, null);
    renderer.render(
      { ...createDefaultEditSettings(), clarity: 50, exposure: 1.0 },
      false,
      -1,
      {
        applyCrop: true,
        showShadowClipping: true,
        showHighlightClipping: true,
      }
    );

    // 2-Pass FBO: Pass 1 (into FBO) + Pass 2 (onto null screen FBO) = exactly 2 draws
    expect(drawArraysSpy).toHaveBeenCalledTimes(2);
    expect(bindFramebufferSpy).toHaveBeenCalledWith(mockGl.FRAMEBUFFER, null);

    // Histogram uses dedicated 160x120 FBO (NEVER full-res 1200x800 & NEVER redraws screen canvas!)
    const hist = renderer.computeHistogram();
    expect(hist).not.toBeNull();
    expect(hist?.pixelCount).toBe(HISTOGRAM_FBO_WIDTH * HISTOGRAM_FBO_HEIGHT);
    expect(readPixelsSpy).toHaveBeenCalledTimes(1);
    expect(readPixelsSpy.mock.calls[0][2]).toBe(HISTOGRAM_FBO_WIDTH);
    expect(readPixelsSpy.mock.calls[0][3]).toBe(HISTOGRAM_FBO_HEIGHT);
    // Only 1 extra tiny draw for 160x120 histogram FBO (no triple-pass clipping redraw!)
    expect(drawArraysSpy).toHaveBeenCalledTimes(3);

    // Simulate webglcontextlost -> preventDefault() called, switches cleanly to canvas2d
    const lostEvent = {
      preventDefault: vi.fn(),
    } as unknown as Event;
    contextLostFlag = true;
    for (const fn of listeners.get("webglcontextlost") ?? []) {
      fn(lostEvent);
    }
    expect(lostEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(renderer.mode).toBe("canvas2d");
    expect(modes).toEqual(["canvas2d"]);

    // Render during context loss must NOT throw or issue WebGL calls
    expect(() =>
      renderer.render(createDefaultEditSettings())
    ).not.toThrow();

    // Simulate webglcontextrestored -> recompiles shaders, re-uploads image, restores webgl2!
    contextLostFlag = false;
    for (const fn of listeners.get("webglcontextrestored") ?? []) {
      fn({} as Event);
    }
    expect(renderer.mode).toBe("webgl2");
    expect(modes).toEqual(["canvas2d", "webgl2"]);

    // Export-style dispose(true) calls WEBGL_lose_context.loseContext() to prevent context leaks
    renderer.dispose(true);
    expect(loseContextSpy).toHaveBeenCalledTimes(1);
  });
});

describe("ARCH-005: Scoped ErrorBoundary Recovery UI", () => {
  it("catches render exceptions, shows darkroom fallback, and recovers on Reload Panel", () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    let shouldThrow = true;

    const FlakyPanel: React.FC = () => {
      if (shouldThrow) {
        throw new Error("Simulated GPU pipeline failure");
      }
      return React.createElement("div", { "data-testid": "healthy-panel" }, "OK");
    };

    const onReturnToLibrary = vi.fn();

    render(
      React.createElement(
        ErrorBoundary,
        {
          panelName: "Develop Viewport",
          onReturnToLibrary,
        },
        React.createElement(FlakyPanel)
      )
    );

    expect(screen.getByTestId("error-boundary-fallback")).toBeTruthy();
    expect(screen.getByText(/Simulated GPU pipeline failure/)).toBeTruthy();

    fireEvent.click(screen.getByTestId("btn-error-return-library"));
    expect(onReturnToLibrary).toHaveBeenCalledTimes(1);

    // Re-trigger error and verify Reload Panel restores healthy UI
    render(
      React.createElement(
        ErrorBoundary,
        {
          panelName: "Develop Viewport",
          onReset: () => {
            shouldThrow = false;
          },
        },
        React.createElement(FlakyPanel)
      )
    );

    const reloadButtons = screen.getAllByTestId("btn-error-reload");
    fireEvent.click(reloadButtons[reloadButtons.length - 1]);
    expect(screen.getByTestId("healthy-panel")).toBeTruthy();

    consoleErrorSpy.mockRestore();
  });
});

describe("ARCH-014: Desktop Asset Streaming & Close-Flush Handshake", () => {
  it("converts desktop cachePath via convertFileSrc and gracefully falls back to dataUrl", async () => {
    const baseResponse = {
      photoId: "photo-1",
      width: 1200,
      height: 800,
      mimeType: "image/jpeg",
      dataUrl: "data:image/jpeg;base64,FALLBACK",
      cachePath: "C:\\Users\\Yoav\\cache\\photo-1.jpg",
    };

    const streamed = await resolveDesktopImageResponse(
      baseResponse,
      (p) => `asset://localhost/${encodeURIComponent(p)}`
    );
    expect(streamed.dataUrl).toBe(
      `asset://localhost/${encodeURIComponent(baseResponse.cachePath)}`
    );

    // Graceful fallback when cachePath is absent
    const fallbackNoPath = await resolveDesktopImageResponse({
      ...baseResponse,
      cachePath: undefined,
    });
    expect(fallbackNoPath.dataUrl).toBe("data:image/jpeg;base64,FALLBACK");

    // Graceful fallback if converter throws
    const fallbackOnError = await resolveDesktopImageResponse(
      baseResponse,
      () => {
        throw new Error("Tauri asset protocol unavailable");
      }
    );
    expect(fallbackOnError.dataUrl).toBe("data:image/jpeg;base64,FALLBACK");
  });

  it("returns a safe no-op unlisten callback for registerCloseFlushListener in Browser mode", async () => {
    const flushSpy = vi.fn();
    const unlisten = await registerCloseFlushListener(flushSpy);
    expect(typeof unlisten).toBe("function");
    expect(() => unlisten()).not.toThrow();
    expect(flushSpy).not.toHaveBeenCalled();
  });
});

describe("ARCH-017 & ARCH-018: Rec.709 NR Parity, Spatial Spot/Denoise, Modular Exports & Sprint 1-8 Copy Settings", () => {
  it("uses Rec.709 luminance weights (0.2126/0.7152/0.0722) in WebGL2 Luminance NR shader", () => {
    const nrLumaStart = SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE.indexOf(
      "if (u_nrLuminance > 0.0001)"
    );
    expect(nrLumaStart).toBeGreaterThan(-1);
    const nrLumaBlock = SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE.slice(
      nrLumaStart,
      nrLumaStart + 900
    );
    expect(nrLumaBlock).toContain("0.2126");
    expect(nrLumaBlock).toContain("0.7152");
    expect(nrLumaBlock).toContain("0.0722");
    expect(nrLumaBlock).not.toContain("0.299");
    expect(nrLumaBlock).not.toContain("0.587");
    expect(nrLumaBlock).not.toContain("0.114");
  });

  it("matches Rec.709 Luminance NR & BT.601 Color NR between applyFullPipelineToRgba and denoiseMath within <= 1/255", () => {
    const w = 24;
    const h = 24;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        // High-contrast colored step edge + small noise on left half
        if (x < 12) {
          const jitter = ((x * 7 + y * 13) % 5) * 6 - 12;
          src[idx] = Math.max(0, Math.min(255, 30 + jitter));
          src[idx + 1] = Math.max(0, Math.min(255, 180 + jitter));
          src[idx + 2] = Math.max(0, Math.min(255, 45 + jitter));
        } else {
          src[idx] = 220;
          src[idx + 1] = 40;
          src[idx + 2] = 200;
        }
        src[idx + 3] = 255;
      }
    }

    // 1. Luminance NR parity (Rec.709 bilateral 5-tap cross)
    const lumaEdits = normalizeEditSettings({
      ...createDefaultEditSettings(),
      nrLuminance: 80,
    });
    const pipeLuma = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(src, w, h, pipeLuma, w, h, lumaEdits, {
      applyCrop: false,
    });
    const refLuma = applyLuminanceDenoiseBuffer(src, w, h, 80);
    for (let i = 0; i < src.length; i += 4) {
      expect(Math.abs(pipeLuma[i] - refLuma[i])).toBeLessThanOrEqual(1);
      expect(Math.abs(pipeLuma[i + 1] - refLuma[i + 1])).toBeLessThanOrEqual(1);
      expect(Math.abs(pipeLuma[i + 2] - refLuma[i + 2])).toBeLessThanOrEqual(1);
    }

    // 2. Color NR parity (BT.601 YCbCr preserving Y)
    const colorEdits = normalizeEditSettings({
      ...createDefaultEditSettings(),
      nrColor: 85,
    });
    const pipeColor = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(src, w, h, pipeColor, w, h, colorEdits, {
      applyCrop: false,
    });
    const refColor = applyColorDenoiseBuffer(src, w, h, 85);
    for (let i = 0; i < src.length; i += 4) {
      expect(Math.abs(pipeColor[i] - refColor[i])).toBeLessThanOrEqual(1);
      expect(Math.abs(pipeColor[i + 1] - refColor[i + 1])).toBeLessThanOrEqual(1);
      expect(Math.abs(pipeColor[i + 2] - refColor[i + 2])).toBeLessThanOrEqual(1);
      const [yIn] = rgbToYCbCr(src[i] / 255, src[i + 1] / 255, src[i + 2] / 255);
      const [yOut] = rgbToYCbCr(
        pipeColor[i] / 255,
        pipeColor[i + 1] / 255,
        pipeColor[i + 2] / 255
      );
      expect(Math.abs(yOut - yIn)).toBeLessThanOrEqual(2 / 255);
    }
  });

  it("verifies Spot Removal Clone & Heal spatial transfer in applyFullPipelineToRgba", () => {
    const w = 41;
    const h = 41;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const bright = x < 20;
        src[idx] = bright ? 220 : 40;
        src[idx + 1] = bright ? 200 : 50;
        src[idx + 2] = bright ? 180 : 60;
        src[idx + 3] = 255;
      }
    }

    // Clone copies bright left-half source onto dark right-half target
    const cloneEdits = normalizeEditSettings({
      ...createDefaultEditSettings(),
      spots: [
        {
          id: "sp-clone",
          mode: "clone",
          targetX: 0.75,
          targetY: 0.5,
          sourceX: 0.25,
          sourceY: 0.5,
          radius: 0.1,
          feather: 20,
          opacity: 100,
        },
      ],
    });
    const cloneDst = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(src, w, h, cloneDst, w, h, cloneEdits, {
      applyCrop: false,
    });
    const tx = Math.round(0.75 * (w - 1));
    const ty = Math.round(0.5 * (h - 1));
    const cIdx = (ty * w + tx) * 4;
    expect(Math.abs(cloneDst[cIdx] - 220)).toBeLessThanOrEqual(2);
    expect(Math.abs(cloneDst[cIdx + 1] - 200)).toBeLessThanOrEqual(2);
    expect(Math.abs(cloneDst[cIdx + 2] - 180)).toBeLessThanOrEqual(2);

    // Heal adapts bright source toward dark target 8-pt rim shift: src + 0.80 * (tgt - src)
    const healEdits = normalizeEditSettings({
      ...createDefaultEditSettings(),
      spots: [{ ...cloneEdits.spots[0], id: "sp-heal", mode: "heal" }],
    });
    const healDst = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(src, w, h, healDst, w, h, healEdits, {
      applyCrop: false,
    });
    const expectedR = 220 + 0.8 * (40 - 220); // 76
    const expectedG = 200 + 0.8 * (50 - 200); // 80
    const expectedB = 180 + 0.8 * (60 - 180); // 84
    expect(Math.abs(healDst[cIdx] - expectedR)).toBeLessThanOrEqual(2);
    expect(Math.abs(healDst[cIdx + 1] - expectedG)).toBeLessThanOrEqual(2);
    expect(Math.abs(healDst[cIdx + 2] - expectedB)).toBeLessThanOrEqual(2);
  });

  it("preserves backward-compatible webglRenderer re-exports including clearDecodedImageCache and blobExporter", () => {
    expect(typeof clearDecodedImageCache).toBe("function");
    expect(typeof stampWatermarkOnCanvas).toBe("function");
    expect(typeof renderEditedBlob).toBe("function");

    const fakeImg = { naturalWidth: 64, naturalHeight: 64 } as HTMLImageElement;
    previewImageLruCache.set("data:image/jpeg;base64,TEST", {
      img: fakeImg,
      sourceHistogram: null,
    });
    expect(previewImageLruCache.size).toBeGreaterThanOrEqual(1);
    clearDecodedImageCache();
    expect(previewImageLruCache.size).toBe(0);
  });

  it("supports all Sprint 1-8 groups in CopySettingsModal & buildSprint1To8ClipboardEdits with UUID cloning", () => {
    const keys = COPY_GROUP_SPECS.map((g) => g.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        "toneCurve",
        "hsl",
        "effects",
        "colorGrading",
        "detail",
        "cropTransform",
        "masks",
        "lensCorrections",
        "pointCurves",
        "calibration",
        "spots",
        "noiseReduction",
      ])
    );

    const source = normalizeEditSettings({
      ...createDefaultEditSettings(),
      lensDistortion: -25,
      lensChromaticAberration: 30,
      lensDefringe: 45,
      lensVignette: 50,
      pointCurveRgb: [
        { x: 0, y: 0.12 },
        { x: 1, y: 1 },
      ],
      calBlueHue: -60,
      calShadowTint: 25,
      nrLuminance: 40,
      nrColor: 55,
      spots: [
        {
          id: "orig-spot-uuid",
          mode: "heal",
          targetX: 0.4,
          targetY: 0.4,
          sourceX: 0.2,
          sourceY: 0.2,
          radius: 0.04,
          feather: 50,
          opacity: 100,
        },
      ],
    });

    expect(isCopyGroupModified(source, "lensCorrections")).toBe(true);
    expect(isCopyGroupModified(source, "pointCurves")).toBe(true);
    expect(isCopyGroupModified(source, "calibration")).toBe(true);
    expect(isCopyGroupModified(source, "spots")).toBe(true);
    expect(isCopyGroupModified(source, "noiseReduction")).toBe(true);
    // Parametric toneCurve & detail remain unmodified when only pointCurves / noiseReduction are edited
    expect(isCopyGroupModified(source, "toneCurve")).toBe(false);
    expect(isCopyGroupModified(source, "detail")).toBe(false);

    const copiedPartial = buildSprint1To8ClipboardEdits(source, [], [
      "lensCorrections",
      "pointCurves",
      "calibration",
      "spots",
      "noiseReduction",
    ]);
    const pasted = applyClipboardToEdits(createDefaultEditSettings(), {
      sourcePhotoId: "p1",
      sourcePhotoName: "IMG_0001.jpg",
      selectedKeys: [],
      edits: copiedPartial,
    });

    expect(pasted.lensDistortion).toBe(-25);
    expect(pasted.lensDefringe).toBe(45);
    expect(pasted.pointCurveRgb[0].y).toBeCloseTo(0.12, 4);
    expect(pasted.calBlueHue).toBe(-60);
    expect(pasted.calShadowTint).toBe(25);
    expect(pasted.nrLuminance).toBe(40);
    expect(pasted.nrColor).toBe(55);
    expect(pasted.spots).toHaveLength(1);
    expect(pasted.spots[0].id).not.toBe("orig-spot-uuid");
  });
});

describe("ARCH-021 (AC-D2.3 & AC-D2.4): RGBA16F HDR FBO, Adaptive C1 Filmic Shoulder & v1/v2 Compatibility", () => {
  it("preserves processVersion legacy compatibility & keeps hasEdits false for untouched v1/v2 defaults", () => {
    expect(DEFAULT_EDIT_SETTINGS.processVersion).toBe(2);
    expect(createDefaultEditSettings().processVersion).toBe(2);
    expect(normalizeEditSettings({}).processVersion).toBe(2);
    expect(normalizeEditSettings({ processVersion: 1 }).processVersion).toBe(1);
    expect(normalizeEditSettings({ processVersion: 2 }).processVersion).toBe(2);

    expect(hasEdits(DEFAULT_EDIT_SETTINGS)).toBe(false);
    expect(hasEdits({ ...DEFAULT_EDIT_SETTINGS, processVersion: 1 })).toBe(false);
    expect(hasEdits({ processVersion: 1 })).toBe(false);
    expect(hasEdits({ processVersion: 2 })).toBe(false);

    // Exact 1.0 -> 1.0 algebraic identity on untouched v2 photo (zero Before/After pop)
    const [wR, wG, wB] = applyEditSettingsToRgb(1, 1, 1, DEFAULT_EDIT_SETTINGS);
    expect(wR).toBe(1);
    expect(wG).toBe(1);
    expect(wB).toBe(1);

    const [cR, cG, cB] = applyEditSettingsToRgb(0.92, 0.84, 0.79, DEFAULT_EDIT_SETTINGS);
    expect(cR).toBeCloseTo(0.92, 6);
    expect(cG).toBeCloseTo(0.84, 6);
    expect(cB).toBeCloseTo(0.79, 6);
  });

  it("recovers >= 12/255 tonal separation on 0.65 vs 0.85 under Exposure +2.0 EV + Highlights -80 (AC-D2.3)", () => {
    const edits = normalizeEditSettings({
      ...createDefaultEditSettings(),
      processVersion: 2,
      exposure: 2.0,
      highlights: -80,
    });

    const [loR] = applyEditSettingsToRgb(0.65, 0.65, 0.65, edits);
    const [hiR] = applyEditSettingsToRgb(0.85, 0.85, 0.85, edits);
    const sepFloat = hiR - loR;
    expect(sepFloat).toBeGreaterThanOrEqual(12 / 255);
    expect(sepFloat).toBeGreaterThan(30 / 255); // ~35.5/255 separation

    // Verify full RGBA pipeline (both fast-path & float-fused path via split-toning neutral/zero-op flipH)
    const src = new Uint8ClampedArray([
      Math.round(0.65 * 255), Math.round(0.65 * 255), Math.round(0.65 * 255), 255,
      Math.round(0.85 * 255), Math.round(0.85 * 255), Math.round(0.85 * 255), 255,
    ]);
    const dstFast = new Uint8ClampedArray(8);
    applyFullPipelineToRgba(src, 2, 1, dstFast, 2, 1, edits, { applyCrop: false });
    expect(dstFast[4] - dstFast[0]).toBeGreaterThanOrEqual(12);
    expect(Math.abs(dstFast[0] / 255 - loR)).toBeLessThanOrEqual(2 / 255);
    expect(Math.abs(dstFast[4] / 255 - hiR)).toBeLessThanOrEqual(2 / 255);

    // Force float-fused runFusedColorToFloat path via non-identity geometry (flipV on 2x1 is no-op row)
    const dstFused = new Uint8ClampedArray(8);
    applyFullPipelineToRgba(src, 2, 1, dstFused, 2, 1, { ...edits, flipV: true }, { applyCrop: false });
    expect(Math.abs(dstFused[0] - dstFast[0])).toBeLessThanOrEqual(1);
    expect(Math.abs(dstFused[4] - dstFast[4])).toBeLessThanOrEqual(1);
  });

  it("enforces black-point anchoring at L=0 under Shadows +80 and C1 derivative continuity at k=0.78 (AC-D2.4)", () => {
    const shadowEdits = normalizeEditSettings({
      ...createDefaultEditSettings(),
      processVersion: 2,
      shadows: 80,
    });
    const [bR, bG, bB] = applyEditSettingsToRgb(0, 0, 0, shadowEdits);
    expect(bR).toBe(0);
    expect(bG).toBe(0);
    expect(bB).toBe(0);

    // Dark mid-shadow still lifts significantly
    const [dR, dG, dB] = applyEditSettingsToRgb(0.12, 0.14, 0.18, shadowEdits);
    expect(dR).toBeGreaterThan(0.18);
    expect(dG).toBeGreaterThan(0.21);
    expect(dB).toBeGreaterThan(0.27);

    // C1 slope continuity at the 0.78 knee under +2.0 EV exposure (no kink)
    const expEdits = normalizeEditSettings({
      ...createDefaultEditSettings(),
      processVersion: 2,
      exposure: 2.0,
    });
    const expGain = Math.pow(2.0, 2.0 / 2.2);
    const eps = 1e-4;
    const xKneeIn = 0.78 / expGain;
    const [yMinus] = applyEditSettingsToRgb(xKneeIn - eps, xKneeIn - eps, xKneeIn - eps, expEdits);
    const [yKnee] = applyEditSettingsToRgb(xKneeIn, xKneeIn, xKneeIn, expEdits);
    const [yPlus] = applyEditSettingsToRgb(xKneeIn + eps, xKneeIn + eps, xKneeIn + eps, expEdits);
    const slopeLeft = (yKnee - yMinus) / eps;
    const slopeRight = (yPlus - yKnee) / eps;
    expect(Math.abs(slopeRight - slopeLeft) / slopeLeft).toBeLessThan(0.01);

    // Chromatic convergence pulls bright saturated color smoothly toward white (reduced R-B spread)
    const skyEdits = normalizeEditSettings({
      ...createDefaultEditSettings(),
      processVersion: 2,
      exposure: 2.2,
      temperature: 30,
    });
    const [sR, sG, sB] = applyEditSettingsToRgb(0.92, 0.55, 0.25, skyEdits);
    expect(sR).toBeLessThan(1.0);
    expect(sR).toBeGreaterThan(sG);
    expect(sG).toBeGreaterThan(sB);
    expect(sR - sB).toBeLessThan(0.25); // converged toward creamy white vs hard-clipped 0.67+ spread

    // Pass 1 GLSL shader declares u_processVersion and adaptive C1 shoulder
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform int u_processVersion;");
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("smoothstep(0.38, 1.15, L)");
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("smoothstep(0.0, 0.015, L)");
  });

  it("probes EXT_color_buffer_float / EXT_color_buffer_half_float for RGBA16F Pass 1 FBO, re-probes on context restore, and falls back to RGBA8", () => {
    const createMockWebGlEnv = (opts: {
      floatExt: "float" | "half_float" | "none";
      failHdrFbo?: boolean;
    }) => {
      const listeners = new Map<string, EventListener[]>();
      let contextLostFlag = false;
      let idCounter = 1;
      let activeFloatExt = opts.floatExt;
      let lastTexInternalFormat = 0;
      const texImage2DSpy = vi.fn(
        (
          _target: number,
          _level: number,
          internalformat: number,
          _width?: number,
          _height?: number,
          _border?: number,
          _format?: number,
          _type?: number,
          _source?: unknown
        ) => {
          lastTexInternalFormat = internalformat;
        }
      );

      const mockGl = {
        VERTEX_SHADER: 0x8b31,
        FRAGMENT_SHADER: 0x8b30,
        COMPILE_STATUS: 0x8b81,
        LINK_STATUS: 0x8b82,
        TEXTURE_2D: 0x0de1,
        TEXTURE0: 0x84c0,
        TEXTURE1: 0x84c1,
        TEXTURE_WRAP_S: 0x2802,
        TEXTURE_WRAP_T: 0x2803,
        TEXTURE_MIN_FILTER: 0x2801,
        TEXTURE_MAG_FILTER: 0x2800,
        CLAMP_TO_EDGE: 0x812f,
        LINEAR: 0x2601,
        RGBA: 0x1908,
        RGBA8: 0x8058,
        RGBA16F: 0x881a,
        UNSIGNED_BYTE: 0x1401,
        HALF_FLOAT: 0x140b,
        UNPACK_ALIGNMENT: 0x0cf5,
        FRAMEBUFFER: 0x8d40,
        COLOR_ATTACHMENT0: 0x8ce0,
        FRAMEBUFFER_COMPLETE: 0x8cd5,
        FRAMEBUFFER_INCOMPLETE_ATTACHMENT: 0x8cd6,
        TRIANGLE_STRIP: 0x0005,
        isContextLost: () => contextLostFlag,
        getError: () => 0,
        createShader: () => ({ id: idCounter++ }),
        shaderSource: vi.fn(),
        compileShader: vi.fn(),
        getShaderParameter: () => true,
        getShaderInfoLog: () => "",
        deleteShader: vi.fn(),
        createProgram: () => ({ id: idCounter++ }),
        attachShader: vi.fn(),
        linkProgram: vi.fn(),
        getProgramParameter: () => true,
        getProgramInfoLog: () => "",
        deleteProgram: vi.fn(),
        createVertexArray: () => ({ id: idCounter++ }),
        bindVertexArray: vi.fn(),
        deleteVertexArray: vi.fn(),
        createTexture: () => ({ id: idCounter++ }),
        bindTexture: vi.fn(),
        texParameteri: vi.fn(),
        texImage2D: texImage2DSpy,
        texSubImage2D: vi.fn(),
        deleteTexture: vi.fn(),
        createFramebuffer: () => ({ id: idCounter++ }),
        bindFramebuffer: vi.fn(),
        framebufferTexture2D: vi.fn(),
        checkFramebufferStatus: () =>
          opts.failHdrFbo && lastTexInternalFormat === 0x881a ? 0x8cd6 : 0x8cd5,
        deleteFramebuffer: vi.fn(),
        getUniformLocation: (_prog: unknown, name: string) => ({ name }),
        useProgram: vi.fn(),
        activeTexture: vi.fn(),
        pixelStorei: vi.fn(),
        viewport: vi.fn(),
        uniform1i: vi.fn(),
        uniform1f: vi.fn(),
        uniform2f: vi.fn(),
        uniform3f: vi.fn(),
        uniform3fv: vi.fn(),
        uniform4f: vi.fn(),
        uniform4fv: vi.fn(),
        uniformMatrix3fv: vi.fn(),
        drawArrays: vi.fn(),
        flush: vi.fn(),
        readPixels: vi.fn(),
        getExtension: (name: string) => {
          if (name === "EXT_color_buffer_float" && activeFloatExt === "float") return {};
          if (name === "EXT_color_buffer_half_float" && activeFloatExt === "half_float") return {};
          if (name === "WEBGL_lose_context") return { loseContext: vi.fn() };
          return null;
        },
      };

      const mockCanvas = {
        width: 800,
        height: 600,
        getContext: (type: string) => (type === "webgl2" ? mockGl : null),
        addEventListener: (type: string, fn: EventListener) => {
          const arr = listeners.get(type) ?? [];
          arr.push(fn);
          listeners.set(type, arr);
        },
        removeEventListener: vi.fn(),
      } as unknown as HTMLCanvasElement;

      return {
        mockCanvas,
        mockGl,
        texImage2DSpy,
        setContextLost: (v: boolean) => { contextLostFlag = v; },
        setFloatExt: (v: "float" | "half_float" | "none") => { activeFloatExt = v; },
        dispatch: (type: string, ev: Event = { preventDefault: vi.fn() } as unknown as Event) => {
          for (const fn of listeners.get(type) ?? []) fn(ev);
        },
      };
    };

    // 1. EXT_color_buffer_float supported -> RGBA16F + HALF_FLOAT + context-restore re-probe
    const envFloat = createMockWebGlEnv({ floatExt: "float" });
    const hdrModes: HdrFboMode[] = [];
    const rFloat = new DevelopRenderer(envFloat.mockCanvas);
    rFloat.setOnHdrFboModeChange((m) => hdrModes.push(m));
    expect(rFloat.getHdrFboMode()).toBe("rgba16f");

    rFloat.setImage({ naturalWidth: 640, naturalHeight: 480 } as HTMLImageElement, 1600, null);
    rFloat.render(createDefaultEditSettings());
    const rgba16fCall = envFloat.texImage2DSpy.mock.calls.find(
      (call) => call[2] === envFloat.mockGl.RGBA16F && call[3] === 640 && call[4] === 480
    );
    expect(rgba16fCall).toBeDefined();
    expect(rgba16fCall?.[7]).toBe(envFloat.mockGl.HALF_FLOAT);

    // Context lost resets hdrFboMode -> "rgba8"; context restore re-probes -> "rgba16f"
    envFloat.setContextLost(true);
    envFloat.dispatch("webglcontextlost");
    expect(rFloat.getHdrFboMode()).toBe("rgba8");
    envFloat.setContextLost(false);
    envFloat.dispatch("webglcontextrestored");
    expect(rFloat.getHdrFboMode()).toBe("rgba16f");
    expect(hdrModes).toEqual(["rgba8", "rgba16f"]);

    // If float extension is absent after a second restore, re-probe downgrades cleanly to "rgba8"
    envFloat.setContextLost(true);
    envFloat.dispatch("webglcontextlost");
    envFloat.setFloatExt("none");
    envFloat.setContextLost(false);
    envFloat.dispatch("webglcontextrestored");
    expect(rFloat.getHdrFboMode()).toBe("rgba8");
    rFloat.dispose();

    // 2. EXT_color_buffer_half_float fallback also enables RGBA16F
    const envHalf = createMockWebGlEnv({ floatExt: "half_float" });
    const rHalf = new DevelopRenderer(envHalf.mockCanvas);
    expect(rHalf.getHdrFboMode()).toBe("rgba16f");
    rHalf.dispose();

    // 3. Incomplete RGBA16F framebuffer falls back gracefully to RGBA8
    const envFail = createMockWebGlEnv({ floatExt: "float", failHdrFbo: true });
    const rFail = new DevelopRenderer(envFail.mockCanvas);
    expect(rFail.getHdrFboMode()).toBe("rgba8");
    rFail.setImage({ naturalWidth: 320, naturalHeight: 240 } as HTMLImageElement, 1600, null);
    rFail.render(createDefaultEditSettings());
    const rgba8FallbackCall = envFail.texImage2DSpy.mock.calls.find(
      (call) => call[2] === envFail.mockGl.RGBA8 && call[3] === 320 && call[4] === 240
    );
    expect(rgba8FallbackCall).toBeDefined();
    rFail.dispose();
  });
});

describe("ARCH-036: Color Range Local Masking Parity & Lazy ENABLE_MASKS Guard", () => {
  it("matches maskMath and pipeline/masks alpha verbatim and isolates blue sky vs warm/neutral pixels", () => {
    const skyMask = createDefaultMaskLayer("colorRange", 1, "cr-1");
    expect(skyMask.colorHue).toBe(210);
    expect(skyMask.colorSatMin).toBe(0.15);
    expect(skyMask.colorRange).toBe(30);
    expect(skyMask.colorFeather).toBe(40);

    const samples: Array<[number, number, number]> = [
      [0.18, 0.45, 0.72], // sky blue hit (H=210, S=0.75)
      [0.82, 0.34, 0.16], // warm orange miss
      [0.49, 0.5, 0.51], // neutral gray sat-gate miss
      [0.1, 0.55, 0.75], // cyan-blue feather shoulder
    ];
    for (const [r, g, b] of samples) {
      const a1 = computeMaskAlpha(skyMask, 0.5, 0.5, [r, g, b]);
      const a2 = evaluateMaskAlphaPixel(skyMask, 0.5, 0.5, r, g, b);
      const a3 = computeColorRangeMaskAlpha(
        r,
        g,
        b,
        skyMask.colorHue,
        skyMask.colorSatMin,
        skyMask.colorRange,
        skyMask.colorFeather
      );
      expect(a1).toBeCloseTo(a2, 6);
      expect(a1).toBeCloseTo(a3, 6);
    }

    expect(evaluateMaskAlphaPixel(skyMask, 0.5, 0.5, 0.18, 0.45, 0.72)).toBeCloseTo(1.0, 5);
    expect(evaluateMaskAlphaPixel(skyMask, 0.5, 0.5, 0.82, 0.34, 0.16)).toBe(0);
    expect(evaluateMaskAlphaPixel(skyMask, 0.5, 0.5, 0.49, 0.5, 0.51)).toBe(0);

    // Keeps Color Range strictly inside #ifdef ENABLE_MASKS (zero startup shader impact)
    const baseShader = buildSpatialDisplayPassFragmentShaderSource({ enableMasks: false });
    const maskShader = buildSpatialDisplayPassFragmentShaderSource({ enableMasks: true });
    expect(baseShader).not.toContain("#define ENABLE_MASKS 1");
    expect(maskShader).toContain("#define ENABLE_MASKS 1");
    expect(maskShader).toContain("Color Range (type == 3)");
  });
});

describe("ARCH-040: Optical Perspective / Upright Keystone Homography & UI", () => {
  it("enforces exact closed-form auto-inscribed corner safety, spatial gradient warp parity, and GLSL alignment", () => {
    const base = createDefaultEditSettings();
    expect(base.perspectiveVertical).toBe(0);
    expect(base.perspectiveHorizontal).toBe(0);
    expect(hasEdits(base)).toBe(false);
    expect(hasEdits({ ...base, perspectiveVertical: -40 })).toBe(true);
    expect(hasEdits({ ...base, perspectiveHorizontal: 35 })).toBe(true);

    // Extreme -100 vertical: worst corner (1, 1) hits exact 1.000000 boundary (zero black wedges)
    const extV = normalizeEditSettings({ ...base, perspectiveVertical: -100 });
    const [u11, v11] = mapOutputUvToSourceUv(1, 1, 100, 100, extV, false);
    expect(u11).toBeCloseTo(1.0, 5);
    expect(v11).toBeCloseTo(1.0, 5);
    expect(mapOutputUvToSourceUv(0.5, 0.5, 100, 100, extV, false)).toEqual([0.5, 0.5]);

    // Spatial UV-gradient test (R = u, G = v, B = 0.5) proves exact projective warp with zero black corners
    const w = 65;
    const h = 65;
    const gradSrc = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        gradSrc[i] = Math.round((x / (w - 1)) * 255);
        gradSrc[i + 1] = Math.round((y / (h - 1)) * 255);
        gradSrc[i + 2] = 180;
        gradSrc[i + 3] = 255;
      }
    }

    const comboEdits = normalizeEditSettings({
      ...base,
      perspectiveVertical: -60,
      perspectiveHorizontal: 50,
    });
    const gradDst = new Uint8ClampedArray(gradSrc.length);
    applyFullPipelineToRgba(gradSrc, w, h, gradDst, w, h, comboEdits, { applyCrop: false });

    const samplePts: Array<[number, number]> = [
      [0, 0],
      [w - 1, 0],
      [0, h - 1],
      [w - 1, h - 1],
      [16, 48],
      [32, 32],
    ];
    for (const [sx, sy] of samplePts) {
      const [expU, expV] = mapOutputUvToSourceUv(
        sx / (w - 1),
        sy / (h - 1),
        w,
        h,
        comboEdits,
        false
      );
      const idx = (sy * w + sx) * 4;
      expect(Math.abs(gradDst[idx] / 255 - expU)).toBeLessThanOrEqual(2 / 255);
      expect(Math.abs(gradDst[idx + 1] / 255 - expV)).toBeLessThanOrEqual(2 / 255);
      // Blue channel stays 180 everywhere (proves zero black wedges at all 4 corners!)
      expect(Math.abs(gradDst[idx + 2] - 180)).toBeLessThanOrEqual(1);
    }

    // WebGL2 Pass 1 shader declares matching perspective uniforms and closed-form scale
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform float u_perspectiveVertical;");
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform float u_perspectiveHorizontal;");
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("1.0 / (1.0 + 0.5 * (abs(kv) + abs(kh)))");
  });

  it("renders Perspective / Upright sliders and Reset Upright button inside LensCorrectionsPanel", () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(
      React.createElement(LensCorrectionsPanel, {
        edits: {
          lensDistortion: 0,
          lensChromaticAberration: 0,
          lensDefringe: 0,
          lensVignette: 0,
          perspectiveVertical: -40,
          perspectiveHorizontal: 25,
        },
        defaultOpen: true,
        onChange,
        onCommit,
      })
    );

    const vSlider = screen.getByTestId("slider-perspectiveVertical") as HTMLInputElement;
    const hSlider = screen.getByTestId("slider-perspectiveHorizontal") as HTMLInputElement;
    const resetBtn = screen.getByTestId("btn-reset-perspective") as HTMLButtonElement;

    expect(vSlider.value).toBe("-40");
    expect(hSlider.value).toBe("25");
    expect(screen.getByTestId("slider-value-perspectiveVertical").textContent).toBe("-40");
    expect(screen.getByTestId("slider-value-perspectiveHorizontal").textContent).toBe("+25");
    expect(resetBtn.disabled).toBe(false);

    fireEvent.click(resetBtn);
    expect(onChange).toHaveBeenCalledWith({
      perspectiveVertical: 0,
      perspectiveHorizontal: 0,
    });
    expect(onCommit).toHaveBeenCalledWith("Reset Perspective");
  });

  it("wires btn-auto-upright in LensCorrectionsPanel to detectVerticalKeystone and commits 1 undoable History step", () => {
    const w = 160;
    const h = 120;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const tanA = Math.tan((10 * Math.PI) / 180);
    for (let y = 0; y < h; y++) {
      const leftWall = 44 - (y - h / 2) * tanA;
      const rightWall = 116 + (y - h / 2) * tanA;
      for (let x = 0; x < w; x++) {
        const inside = x >= leftWall && x <= rightWall;
        const v = inside ? 45 : 220;
        const i = (y * w + x) * 4;
        rgba[i] = v;
        rgba[i + 1] = v;
        rgba[i + 2] = v;
        rgba[i + 3] = 255;
      }
    }

    registerSourceAnalysisProvider("test-upright", () => ({
      data: rgba,
      width: w,
      height: h,
    }));
    try {
      const onChange = vi.fn();
      const onCommit = vi.fn();
      render(
        React.createElement(LensCorrectionsPanel, {
          edits: {
            lensDistortion: 0,
            lensChromaticAberration: 0,
            lensDefringe: 0,
            lensVignette: 0,
            perspectiveVertical: 0,
            perspectiveHorizontal: 0,
          },
          defaultOpen: true,
          onChange,
          onCommit,
        })
      );

      const autoBtns = screen.getAllByTestId("btn-auto-upright");
      fireEvent.click(autoBtns[autoBtns.length - 1]);
      expect(onChange).toHaveBeenCalledTimes(1);
      const patch = onChange.mock.calls[0][0] as { perspectiveVertical: number };
      expect(patch.perspectiveVertical).toBeLessThan(-20);
      expect(patch.perspectiveVertical).toBeGreaterThanOrEqual(-65);
      expect(onCommit).toHaveBeenCalledWith("Auto Upright");
    } finally {
      clearSourceAnalysisProvider();
    }
  });
});

describe("ARCH-042: True 3-Way Color Grading Schema Defaults, Blending & Luminance Parity", () => {
  it("normalizes legacy partial edits with splitBlending=50 and zero midtone/lum fields while keeping hasEdits false", () => {
    const legacy = normalizeEditSettings({ splitHighlightHue: 0 } as Partial<EditSettings>);
    expect(legacy.splitBlending).toBe(50);
    expect(legacy.splitMidtoneHue).toBe(0);
    expect(legacy.splitMidtoneSat).toBe(0);
    expect(legacy.splitShadowLum).toBe(0);
    expect(legacy.splitMidtoneLum).toBe(0);
    expect(legacy.splitHighlightLum).toBe(0);
    expect(hasEdits(legacy)).toBe(false);
    expect(hasEdits(DEFAULT_EDIT_SETTINGS)).toBe(false);

    expect(hasEdits({ ...DEFAULT_EDIT_SETTINGS, splitMidtoneSat: 35 })).toBe(true);
    expect(hasEdits({ ...DEFAULT_EDIT_SETTINGS, splitShadowLum: -25 })).toBe(true);
    expect(hasEdits({ ...DEFAULT_EDIT_SETTINGS, splitMidtoneLum: 15 })).toBe(true);
    expect(hasEdits({ ...DEFAULT_EDIT_SETTINGS, splitHighlightLum: 40 })).toBe(true);
    expect(hasEdits({ ...DEFAULT_EDIT_SETTINGS, splitBlending: 80 })).toBe(true);

    // Preserves explicit splitBlending=0 (must not fall back to 50!)
    expect(normalizeEditSettings({ splitBlending: 0 }).splitBlending).toBe(0);

    // WebGL2 Pass 2 shader declares all 6 new 3-Way Color Grading uniforms
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("u_splitMidtoneTint");
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("u_splitMidtoneSat");
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("u_splitShadowLum");
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("u_splitMidtoneLum");
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("u_splitHighlightLum");
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("u_splitBlending");
  });
});

describe("ARCH-046 / ARCH-047 / ARCH-049 (D11): Band-Pass Texture, Edge-Gated Defringe, Lazy Brush Shader & As-Shot Kelvin", () => {
  it("ARCH-046: boosts medium-frequency micro-contrast at +80, smooths at -80, stops halos at hard step edges, and integrates schema/preset/clipboard", () => {
    const base = createDefaultEditSettings();
    expect(base.texture).toBe(0);
    expect(hasEdits(base)).toBe(false);
    expect(hasEdits({ ...base, texture: 45 })).toBe(true);
    expect(areEditsEqual(base, normalizeEditSettings({ ...base, texture: 15 }))).toBe(false);
    expect(normalizeEditSettings({ texture: 180 }).texture).toBe(100);
    expect(normalizeEditSettings({ texture: -180 }).texture).toBe(-100);

    const scaled = scalePresetEdits(normalizeEditSettings({ ...base, texture: 60 }), 50);
    expect(scaled.texture).toBe(30);
    const copied = buildClipboardEdits(normalizeEditSettings({ ...base, texture: 55 }), [], ["effects"]);
    expect(copied.texture).toBe(55);

    expect(getTextureRadii(1000, 800)).toEqual([1, 4]);
    expect(getTextureRadii(128, 128)).toEqual([1, 2]);
    expect(applyTextureToRgb(0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 80)).toEqual([0.5, 0.5, 0.5]);

    // 64x64 test buffer: left half medium-frequency pattern, right half hard step edge
    const w = 64, h = 64;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const val = x < 32
          ? Math.round(128 + 26 * Math.sin((x * Math.PI) / 2.5) * Math.cos((y * Math.PI) / 2.5))
          : x < 48 ? 20 : 235;
        src[i] = val; src[i + 1] = val; src[i + 2] = val; src[i + 3] = 255;
      }
    }

    const plusDst = new Uint8ClampedArray(src.length);
    const minusDst = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(src, w, h, plusDst, w, h, normalizeEditSettings({ ...base, texture: 80 }), { applyCrop: false });
    applyFullPipelineToRgba(src, w, h, minusDst, w, h, normalizeEditSettings({ ...base, texture: -80 }), { applyCrop: false });

    const meanDev = (buf: Uint8ClampedArray): number => {
      let sum = 0, cnt = 0;
      for (let y = 6; y < h - 6; y++) {
        for (let x = 6; x < 26; x++) {
          sum += Math.abs(buf[(y * w + x) * 4] - 128);
          cnt++;
        }
      }
      return sum / cnt;
    };
    const origDev = meanDev(src);
    expect(meanDev(plusDst)).toBeGreaterThan(origDev * 1.15);
    expect(meanDev(minusDst)).toBeLessThan(origDev * 0.85);

    // Edge-stopping suppresses strong halo on high-contrast dark-to-bright step edge (x=47..48)
    const edgeIdx = (32 * w + 47) * 4;
    expect(Math.abs(plusDst[edgeIdx] - src[edgeIdx])).toBeLessThanOrEqual(8);

    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform float u_texture;");
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform float u_textureR1;");
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform float u_textureR2;");
  });

  it("ARCH-049: v2 Edge-Gated Defringe preserves >= 95% flat purple/green chroma while removing >= 80% backlit edge fringe, and v1 remains backward-compatible", () => {
    expect(getDefringeRadius(128, 128)).toBe(1);
    expect(getDefringeRadius(2000, 1333)).toBe(3);

    // Pure helper checks: flat edgeContrast=0 -> unchanged; strong edgeContrast=0.8 -> strongly desaturated
    expect(applyEdgeGatedDefringeToRgb(0.75, 0.15, 0.80, 0.0, 100)).toEqual([0.75, 0.15, 0.8]);
    const [er, eg, eb] = applyEdgeGatedDefringeToRgb(0.85, 0.15, 0.9, 0.85, 100);
    expect(Math.max(er, eg, eb) - Math.min(er, eg, eb)).toBeLessThan(0.05);

    const w = 64, h = 64;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        let r = 120, g = 120, b = 120;
        if (x < 28 && y < 28) { r = 190; g = 42; b = 200; }
        else if (x < 28 && y >= 36) { r = 40; g = 195; b = 50; }
        else if (x >= 32 && y < 32) {
          if (x < 48) { r = 16; g = 16; b = 16; }
          else if (x === 48) { r = 215; g = 36; b = 225; }
          else { r = 245; g = 245; b = 245; }
        } else if (x >= 32 && y >= 32) {
          if (x < 48) { r = 16; g = 16; b = 16; }
          else if (x === 48) { r = 34; g = 220; b = 38; }
          else { r = 245; g = 245; b = 245; }
        }
        src[i] = r; src[i + 1] = g; src[i + 2] = b; src[i + 3] = 255;
      }
    }

    const dstV2 = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(src, w, h, dstV2, w, h, normalizeEditSettings({ processVersion: 2, lensDefringe: 100 }), { applyCrop: false });

    const chromaAt = (buf: Uint8ClampedArray, x: number, y: number): number => {
      const i = (y * w + x) * 4;
      return Math.max(buf[i], buf[i + 1], buf[i + 2]) - Math.min(buf[i], buf[i + 1], buf[i + 2]);
    };

    expect(chromaAt(dstV2, 14, 14) / chromaAt(src, 14, 14)).toBeGreaterThanOrEqual(0.95);
    expect(chromaAt(dstV2, 14, 50) / chromaAt(src, 14, 50)).toBeGreaterThanOrEqual(0.95);
    expect(1 - chromaAt(dstV2, 48, 16) / chromaAt(src, 48, 16)).toBeGreaterThanOrEqual(0.8);
    expect(1 - chromaAt(dstV2, 48, 48) / chromaAt(src, 48, 48)).toBeGreaterThanOrEqual(0.8);

    // v1 legacy still desaturates flat purple globally while leaving flat green untouched
    const dstV1 = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(src, w, h, dstV1, w, h, normalizeEditSettings({ processVersion: 1, lensDefringe: 100 }), { applyCrop: false });
    expect(chromaAt(dstV1, 14, 14)).toBeLessThan(10);
    expect(chromaAt(dstV1, 14, 50)).toBe(chromaAt(src, 14, 50));

    // Canon EOS R50 demo CR3 exposes asShotKelvin: 5600
    const r50 = DEMO_PHOTO_SPECS.find((s) => s.format === "cr3");
    expect(r50?.exif.asShotKelvin).toBe(5600);
  });

  it("ARCH-047: guards Capsule-SDF Brush Mask behind lazy 4-bit #ifdef ENABLE_BRUSH_MASK cache", () => {
    expect(WebglProgramCache.getPass2VariantKey(false, false, false, false)).toBe(0);
    expect(WebglProgramCache.getPass2VariantKey(false, true, false, false)).toBe(2);
    expect(WebglProgramCache.getPass2VariantKey(false, false, false, true)).toBe(0);
    expect(WebglProgramCache.getPass2VariantKey(false, true, false, true)).toBe(10);
    expect(WebglProgramCache.getPass2VariantKey(true, true, true, true)).toBe(15);

    const baseSrc = buildSpatialDisplayPassFragmentShaderSource({ enableMasks: false, enableBrushMask: false });
    const nonBrushMaskSrc = buildSpatialDisplayPassFragmentShaderSource({ enableMasks: true, enableBrushMask: false });
    const brushMaskSrc = buildSpatialDisplayPassFragmentShaderSource({ enableMasks: true, enableBrushMask: true });

    expect(baseSrc).not.toContain("#define ENABLE_BRUSH_MASK 1");
    expect(nonBrushMaskSrc).not.toContain("#define ENABLE_BRUSH_MASK 1");
    expect(brushMaskSrc).toContain("#define ENABLE_MASKS 1");
    expect(brushMaskSrc).toContain("#define ENABLE_BRUSH_MASK 1");
    expect(brushMaskSrc).toContain("uniform vec4 u_brushGeom[MAX_BRUSH_STROKES];");
  });

  it("ARCH-050 (D12): Spatial DCP Atmospheric Dehaze (v2), lazy 5-bit #ifdef ENABLE_DCP_DEHAZE & v1 backward compatibility", () => {
    expect(getDcpDehazeRadius(128, 128)).toBe(2);
    expect(getDcpDehazeRadius(1200, 800)).toBe(5);
    expect(getDcpDehazeRadius(4000, 3000)).toBe(10);

    // Pure helper checks: zero dehaze = identity; hazy patch cleared more strongly than crisp shadow
    expect(applyDcpDehazePixel(0.5, 0.5, 0.5, 0.5, 0)).toEqual([0.5, 0.5, 0.5]);
    const hazyOut = applyDcpDehazePixel(0.62, 0.65, 0.72, 0.62, 80);
    const shadowOut = applyDcpDehazePixel(0.12, 0.14, 0.18, 0.12, 80);
    const hazyDrop = 0.65 - hazyOut[1];
    const shadowDrop = 0.14 - shadowOut[1];
    expect(hazyDrop).toBeGreaterThan(shadowDrop + 0.1);

    // Spatial 64x64 two-zone buffer: hazy left half vs crisp dark shadow right half
    const w = 64, h = 64;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (x < 32) { src[i] = 158; src[i + 1] = 166; src[i + 2] = 184; }
        else { src[i] = 31; src[i + 1] = 36; src[i + 2] = 46; }
        src[i + 3] = 255;
      }
    }
    const base = createDefaultEditSettings();
    const dstPlus = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(src, w, h, dstPlus, w, h, normalizeEditSettings({ ...base, processVersion: 2, dehaze: 80 }), { applyCrop: false });
    const hazyIdx = (32 * w + 16) * 4;
    const shIdx = (32 * w + 48) * 4;
    expect(src[hazyIdx] - dstPlus[hazyIdx]).toBeGreaterThan(src[shIdx] - dstPlus[shIdx] + 25);

    const dstMist = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(src, w, h, dstMist, w, h, normalizeEditSettings({ ...base, processVersion: 2, dehaze: -60 }), { applyCrop: false });
    expect(dstMist[shIdx]).toBeGreaterThan(src[shIdx] + 45);

    // 5-bit lazy Pass 2 shader cache (0..31) & Pass 1 guard against double-application
    expect(WebglProgramCache.getPass2VariantKey(false, false, false, false, false)).toBe(0);
    expect(WebglProgramCache.getPass2VariantKey(false, false, false, false, true)).toBe(16);
    expect(WebglProgramCache.getPass2VariantKey(true, true, true, true, true)).toBe(31);

    const baseSrc = buildSpatialDisplayPassFragmentShaderSource({ enableDcpDehaze: false });
    const dcpSrc = buildSpatialDisplayPassFragmentShaderSource({ enableDcpDehaze: true });
    expect(baseSrc).not.toContain("#define ENABLE_DCP_DEHAZE 1");
    expect(dcpSrc).toContain("#define ENABLE_DCP_DEHAZE 1");
    expect(dcpSrc).toContain("uniform float u_dcpDehaze;");
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("if (u_processVersion <= 1 && abs(u_dehaze) > 0.0001)");
  });

  it("ARCH-054 / ARCH-055 (D13): 8-Channel B&W Mixer & Mask Range Intersection schema, equality, clipboard, preset scaling & GLSL", () => {
    const base = createDefaultEditSettings();
    expect(base.bwEnabled).toBe(false);
    expect(base.bwMix).toEqual(createDefaultBwMix());
    expect(hasBwMixEdits(base.bwMix)).toBe(false);
    expect(hasEdits(base)).toBe(false);

    const bwEdits = normalizeEditSettings({ ...base, bwEnabled: true, bwMix: { ...base.bwMix, blue: -80, orange: 35 } });
    expect(hasBwMixEdits(bwEdits.bwMix)).toBe(true);
    expect(hasEdits(bwEdits)).toBe(true);
    expect(areEditsEqual(base, bwEdits)).toBe(false);
    expect(normalizeEditSettings({ bwMix: { ...base.bwMix, blue: -180, red: 250 } }).bwMix.blue).toBe(-100);
    expect(normalizeEditSettings({ bwMix: { ...base.bwMix, blue: -180, red: 250 } }).bwMix.red).toBe(100);

    const copied = buildClipboardEdits(bwEdits, [], ["hsl"]);
    expect(copied.bwEnabled).toBe(true);
    expect(copied.bwMix?.blue).toBe(-80);
    const scaled = scalePresetEdits(bwEdits, 50);
    expect(scaled.bwEnabled).toBe(true);
    expect(scaled.bwMix.blue).toBe(-40);
    expect(scaled.bwMix.orange).toBe(17.5);

    // Pure helper checks: blue sky darkened dramatically, neutral gray invariant
    const [bR, bG, bB] = applyBwMixToRgb(0.18, 0.45, 0.82, { ...createDefaultBwMix(), blue: -80 });
    expect(bR).toBeCloseTo(bG, 6);
    expect(bG).toBeCloseTo(bB, 6);
    expect(bR).toBeLessThan(0.28);
    expect(applyBwMixToRgb(0.5, 0.5, 0.5, { ...createDefaultBwMix(), blue: -100, red: 100 })).toEqual([0.5, 0.5, 0.5]);

    // Mask Range Intersection equality & alpha compositing
    const mA = createDefaultMaskLayer("linear", 1, "inter-1");
    const mB = createDefaultMaskLayer("linear", 1, "inter-1");
    mB.intersect = { ...createDefaultMaskIntersect(), mode: "luminance", lumaMin: 0.55, lumaMax: 1.0, feather: 30 };
    expect(areEditsEqual(normalizeEditSettings({ masks: [mA] }), normalizeEditSettings({ masks: [mB] }))).toBe(false);
    expect(computeMaskAlpha(mB, 0.5, 0.2, [0.8, 0.82, 0.85])).toBeCloseTo(
      evaluateMaskAlphaPixel(mB, 0.5, 0.2, 0.8, 0.82, 0.85),
      6
    );
    expect(evaluateMaskAlphaPixel(mB, 0.5, 0.2, 0.8, 0.82, 0.85)).toBeGreaterThan(0.9);
    expect(evaluateMaskAlphaPixel(mB, 0.5, 0.2, 0.15, 0.16, 0.18)).toBe(0);

    // GLSL contracts: B&W in Pass 1, Mask Intersect strictly inside #ifdef ENABLE_MASKS
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform int u_bwEnabled;");
    expect(COLOR_PASS_FRAGMENT_SHADER_SOURCE).toContain("uniform float u_bwMix[8];");
    const maskShader = buildSpatialDisplayPassFragmentShaderSource({ enableMasks: true });
    expect(maskShader).toContain("uniform vec4 u_maskIntersectA[MAX_MASKS];");
    expect(maskShader).toContain("uniform vec4 u_maskIntersectB[MAX_MASKS];");
    expect(maskShader).toContain("uniform int u_splitOrientation;");
  });

  it("ARCH-056 / ARCH-057 (D13): Pass-1 Dirty-Signature Cache skips Pass 1 on Pass-2 drags, zero per-frame getBoundingClientRect reflows, no mid-frame gl.flush, and horizontal split parity", () => {
    const base = createDefaultEditSettings();
    const sigBase = computePass1Signature(1, 800, 600, true, false, base);
    const sigPass2Only = computePass1Signature(1, 800, 600, true, false, normalizeEditSettings({
      ...base, vignette: -60, clarity: 50, texture: 40, dehaze: 60, splitShadowSat: 40,
      nrLuminance: 30, sharpness: 50, grainAmount: 25, masks: [createDefaultMaskLayer("linear", 1, "m1")],
    }));
    expect(sigPass2Only).toBe(sigBase);

    const sigBw = computePass1Signature(1, 800, 600, true, false, normalizeEditSettings({ ...base, bwEnabled: true }));
    expect(sigBw).not.toBe(sigBase);
    const sigV1Dehaze = computePass1Signature(1, 800, 600, true, false, normalizeEditSettings({ ...base, processVersion: 1, dehaze: 40 }));
    expect(sigV1Dehaze).not.toBe(sigBase);

    // Mock WebGL2 renderer verifying Pass-1 skip, 0 gl.flush(), and 0 per-frame getBoundingClientRect() reflows
    const drawArraysSpy = vi.fn();
    const flushSpy = vi.fn();
    const getRectSpy = vi.fn(() => ({ width: 800, height: 600 }));
    let idCounter = 1;
    const mockGl = {
      VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
      TEXTURE_2D: 0x0de1, TEXTURE0: 0x84c0, TEXTURE1: 0x84c1,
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
      drawArrays: drawArraysSpy, flush: flushSpy, readPixels: vi.fn(), getExtension: () => null,
    };
    const mockCanvas = {
      width: 800, height: 600,
      getContext: (t: string) => (t === "webgl2" ? mockGl : null),
      getBoundingClientRect: getRectSpy,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;

    const prevDpr = window.devicePixelRatio;
    Object.defineProperty(window, "devicePixelRatio", { value: 2, configurable: true });
    try {
      const renderer = new DevelopRenderer(mockCanvas);
      renderer.setImage({ naturalWidth: 800, naturalHeight: 600 } as HTMLImageElement, 1600, null);
      renderer.render(base, false, -1, { applyCrop: false });
      renderer.render({ ...base, vignette: -55 }, false, -1, { applyCrop: false });
      renderer.render({ ...base, vignette: -55, clarity: 40 }, false, 0.5, { applyCrop: false, splitOrientation: "horizontal" });
      const mask = createDefaultMaskLayer("linear", 1, "m-cache");
      mask.adjustments.exposure = -1.0;
      renderer.render({ ...base, vignette: -55, clarity: 40, masks: [mask] }, false, -1, { applyCrop: false });

      expect(renderer.getPass1RenderCount()).toBe(1);
      expect(renderer.getPass2RenderCount()).toBe(4);
      expect(drawArraysSpy).toHaveBeenCalledTimes(5); // 1 Pass 1 + 4 Pass 2
      expect(flushSpy).not.toHaveBeenCalled();
      expect(getRectSpy).toHaveBeenCalledTimes(1); // Measured ONCE, 0 per-frame reflows!

      // Pass-1 edit invalidates cache cleanly
      renderer.render({ ...base, bwEnabled: true }, false, -1, { applyCrop: false });
      expect(renderer.getPass1RenderCount()).toBe(2);
      expect(renderer.getPass2RenderCount()).toBe(5);
      renderer.dispose();
    } finally {
      Object.defineProperty(window, "devicePixelRatio", { value: prevDpr, configurable: true });
    }

    // Horizontal Split Canvas2D parity: top half = Before, bottom half = After
    const w = 16, h = 16;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      src[i * 4] = 120; src[i * 4 + 1] = 80; src[i * 4 + 2] = 200; src[i * 4 + 3] = 255;
    }
    const dst = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(src, w, h, dst, w, h, normalizeEditSettings({ ...base, bwEnabled: true }), {
      applyCrop: false, splitX: 0.5, splitOrientation: "horizontal",
    });
    const topIdx = (2 * w + 8) * 4;
    const botIdx = (12 * w + 8) * 4;
    expect([dst[topIdx], dst[topIdx + 1], dst[topIdx + 2]]).toEqual([120, 80, 200]); // Before (color)
    expect(dst[botIdx]).toBe(dst[botIdx + 1]);
    expect(dst[botIdx + 1]).toBe(dst[botIdx + 2]); // After (B&W)
  });
});
