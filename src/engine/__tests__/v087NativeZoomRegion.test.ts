// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultEditSettings, createDefaultMaskLayer } from "../../types/darkknight";
import type { FullResRegionResponse } from "../../types/ipc";
import type { BackendService } from "../../services/backend";
import { MAX_EFFECTIVE_DPR, MOBILE_MAX_UPLOAD_DIM, computeHiDpiUploadMaxDim } from "../hidpi";
import { MOBILE_DECODED_IMAGE_CACHE_MAX_ENTRIES } from "../previewImageCache";
import { buildColorPassFragmentShaderSource } from "../shaders/colorPass.frag";
import { SPLIT_BEFORE_FUNCTIONS_GLSL, SPLIT_BEFORE_UNIFORMS_GLSL } from "../shaders/splitBeforeGlsl";
import { buildSpatialDisplayPassFragmentShaderSource } from "../shaders/spatialDisplayPass.frag";
import { remapSourceSpotToSubRect } from "../webglRetouchCache";
import { DevelopRenderer } from "../webglRenderer";
import {
  NativeZoomTileOverlay,
  REGION_FETCH_DEBOUNCE_MS,
  REGION_OVERFETCH_MARGIN,
  computeRegionFetchPlan,
  computeRequiredSourceRect,
  computeVisiblePostCropRect,
  expandRectWithMargin,
  isFetchedRegionCacheHit,
} from "../../components/NativeZoomTileOverlay";

interface MockWebGlEnv {
  gl: WebGL2RenderingContext;
  mockCanvas: HTMLCanvasElement;
  feedbackLoops: string[];
  activeUnitViolations: string[];
  uniform4fCalls: Array<{ name: string; x: number; y: number; z: number; w: number }>;
  texFormats: Map<unknown, { internalFormat: number; width: number; height: number }>;
  viewportCalls: Array<[number, number, number, number]>;
}

function createStrictMockWebGl2(canvasW = 1080, canvasH = 720): MockWebGlEnv {
  let nextId = 1;
  let activeUnit = 0x84c0;
  const boundTex2d = new Map<number, unknown>();
  const boundTex3d = new Map<number, unknown>();
  let boundFbo: { id: number } | null = null;
  const fboAttachments = new Map<number, unknown>();
  const texFormats = new Map<unknown, { internalFormat: number; width: number; height: number }>();

  const feedbackLoops: string[] = [];
  const activeUnitViolations: string[] = [];
  const uniform4fCalls: Array<{ name: string; x: number; y: number; z: number; w: number }> = [];
  const viewportCalls: Array<[number, number, number, number]> = [];
  let drawCount = 0;

  const GL = {
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE2: 0x84c2,
    TEXTURE3: 0x84c3,
    TEXTURE_2D: 0x0de1,
    TEXTURE_3D: 0x806f,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_WRAP_R: 0x8072,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    CLAMP_TO_EDGE: 0x812f,
    LINEAR: 0x2601,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    RGBA16F: 0x881a,
    R8: 0x8229,
    RED: 0x1903,
    FLOAT: 0x1406,
    HALF_FLOAT: 0x140b,
    UNSIGNED_BYTE: 0x1401,
    UNPACK_ALIGNMENT: 0x0cf5,
    MAX_TEXTURE_SIZE: 0x0d33,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    COLOR_BUFFER_BIT: 0x4000,
    TRIANGLE_STRIP: 0x0005,
    OUT_OF_MEMORY: 0x0505,
    INVALID_FRAMEBUFFER_OPERATION: 0x0506,
    drawingBufferWidth: 0,
    drawingBufferHeight: 0,

    isContextLost: () => false,
    getParameter: (pname: number) => (pname === 0x0d33 ? 4096 : 0),
    getError: () => 0,
    getExtension: (name: string) => {
      if (name === "EXT_color_buffer_float") return {};
      if (name === "WEBGL_lose_context") return { loseContext: vi.fn() };
      return null;
    },

    createShader: () => ({ id: nextId++ }),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: () => true,
    getShaderInfoLog: () => "",
    deleteShader: vi.fn(),
    createProgram: () => ({ id: nextId++ }),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: () => true,
    getProgramInfoLog: () => "",
    deleteProgram: vi.fn(),
    createVertexArray: () => ({ id: nextId++ }),
    bindVertexArray: vi.fn(),
    deleteVertexArray: vi.fn(),

    createTexture: () => ({ id: nextId++ }),
    deleteTexture: vi.fn(),
    activeTexture: vi.fn((unit: number) => {
      activeUnit = unit;
    }),
    bindTexture: vi.fn((target: number, tex: unknown) => {
      if (target === GL.TEXTURE_2D) boundTex2d.set(activeUnit, tex);
      else if (target === GL.TEXTURE_3D) boundTex3d.set(activeUnit, tex);
    }),
    texParameteri: vi.fn((target: number) => {
      if ((target === GL.TEXTURE_2D || target === GL.TEXTURE_3D) && activeUnit !== GL.TEXTURE0) {
        activeUnitViolations.push(`texParameteri on TEXTURE${activeUnit - GL.TEXTURE0}`);
      }
    }),
    texImage2D: vi.fn((...args: unknown[]) => {
      if (activeUnit !== GL.TEXTURE0) {
        activeUnitViolations.push(`texImage2D on TEXTURE${activeUnit - GL.TEXTURE0}`);
      }
      const tex = boundTex2d.get(activeUnit);
      if (args.length >= 8) {
        texFormats.set(tex, {
          internalFormat: Number(args[2]),
          width: Number(args[3]),
          height: Number(args[4]),
        });
      } else if (args.length === 6) {
        const src = args[5] as { naturalWidth?: number; naturalHeight?: number; width?: number; height?: number };
        texFormats.set(tex, {
          internalFormat: Number(args[2]),
          width: src?.naturalWidth ?? src?.width ?? 0,
          height: src?.naturalHeight ?? src?.height ?? 0,
        });
      }
    }),
    texSubImage2D: vi.fn(),
    texImage3D: vi.fn(),
    pixelStorei: vi.fn(),

    createFramebuffer: () => ({ id: nextId++ }),
    deleteFramebuffer: vi.fn(),
    bindFramebuffer: vi.fn((_target: number, fbo: { id: number } | null) => {
      boundFbo = fbo;
    }),
    framebufferTexture2D: vi.fn((_target: number, _attachment: number, _texTarget: number, tex: unknown) => {
      if (boundFbo) fboAttachments.set(boundFbo.id, tex);
    }),
    checkFramebufferStatus: vi.fn(() => GL.FRAMEBUFFER_COMPLETE),
    viewport: vi.fn((x: number, y: number, w: number, h: number) => {
      viewportCalls.push([x, y, w, h]);
    }),
    clearColor: vi.fn(),
    clear: vi.fn(),

    getUniformLocation: (_prog: unknown, name: string) => ({ name }),
    useProgram: vi.fn(),
    uniform1i: vi.fn(),
    uniform1f: vi.fn(),
    uniform1fv: vi.fn(),
    uniform2f: vi.fn(),
    uniform3f: vi.fn(),
    uniform3fv: vi.fn(),
    uniform4f: vi.fn((loc: { name?: string } | null, x: number, y: number, z: number, w: number) => {
      if (loc?.name) uniform4fCalls.push({ name: loc.name, x, y, z, w });
    }),
    uniform4fv: vi.fn(),
    uniformMatrix3fv: vi.fn(),

    drawArrays: vi.fn(() => {
      drawCount += 1;
      if (boundFbo) {
        const targetTex = fboAttachments.get(boundFbo.id);
        for (let u = 0; u < 8; u++) {
          if (targetTex && boundTex2d.get(GL.TEXTURE0 + u) === targetTex) {
            feedbackLoops.push(`Draw #${drawCount}: FBO #${boundFbo.id} aliased on TEXTURE${u}`);
          }
        }
      }
    }),
    readPixels: vi.fn(),
    flush: vi.fn(),
  };

  const mockCanvas = {
    width: canvasW,
    height: canvasH,
    isConnected: false,
    getContext: (type: string) => (type === "webgl2" ? GL : null),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as HTMLCanvasElement;

  return {
    gl: GL as unknown as WebGL2RenderingContext,
    mockCanvas,
    feedbackLoops,
    activeUnitViolations,
    uniform4fCalls,
    texFormats,
    viewportCalls,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("v0.87.0 True 1:1 Native-Pixel Zoom & Full-Resolution Live Editing", () => {
  it("1. Shaders fix both cropped-region bugs: toSourceTexUv(srcUv) in u_showBefore==1 and u_tileSrcRect remap in mapSplitBeforeUv", () => {
    const pass1Base = buildColorPassFragmentShaderSource(false);
    const pass1Spots = buildColorPassFragmentShaderSource(true);
    for (const frag of [pass1Base, pass1Spots]) {
      expect(frag).toContain("if (u_showBefore == 1)");
      expect(frag).toContain("texture(u_image, toSourceTexUv(srcUv)).rgb");
      expect(frag).not.toContain("texture(u_image, srcUv).rgb");
    }

    expect(SPLIT_BEFORE_UNIFORMS_GLSL).toContain("uniform vec4 u_tileSrcRect;");
    expect(SPLIT_BEFORE_FUNCTIONS_GLSL).toContain("if (u_tileSrcRect.z > 0.0 && u_tileSrcRect.w > 0.0)");
    expect(SPLIT_BEFORE_FUNCTIONS_GLSL).toContain("(clamped - u_tileSrcRect.xy) / u_tileSrcRect.zw");

    const pass2Full = buildSpatialDisplayPassFragmentShaderSource({ enableMasks: true, enableDcpDehaze: true });
    expect(pass2Full).toContain("uniform vec4 u_tileSrcRect;");
    expect(pass2Full).toContain("mapSplitBeforeUv(outUv)");
  });

  it("2. HiDPI & Android 2-speed constants: MAX_EFFECTIVE_DPR=3 (zoom), MOBILE_MAX_UPLOAD_DIM=1600 (fast Fit browse), MOBILE_DECODED_IMAGE_CACHE_MAX_ENTRIES=8", () => {
    expect(MAX_EFFECTIVE_DPR).toBe(3);
    expect(MOBILE_MAX_UPLOAD_DIM).toBe(1600);
    expect(MOBILE_DECODED_IMAGE_CACHE_MAX_ENTRIES).toBe(8);
    expect(computeHiDpiUploadMaxDim(3, true)).toBe(1600);
    expect(computeHiDpiUploadMaxDim(3, false)).toBe(3200);
  });

  it("3. DevelopRenderer.setRegionSource + renderViewportRegion caches Pass-1 on Pass-2 slider scrubs, binds & resets u_tileSrcRect, has ZERO feedback loops, and shrinks VRAM on releaseFbos()", () => {
    const env = createStrictMockWebGl2(1080, 720);
    const renderer = new DevelopRenderer(env.mockCanvas);
    expect(renderer.mode).toBe("webgl2");

    // Upload a 1:1 native cropped sensor region (2000x1500 out of 6000x4000)
    const fakeRegionImg = { naturalWidth: 2000, naturalHeight: 1500 } as HTMLImageElement;
    renderer.setRegionSource(fakeRegionImg, {
      cropX: 0.25,
      cropY: 0.2,
      cropW: 0.3333,
      cropH: 0.375,
      fullW: 6000,
      fullH: 4000,
    });

    const baseEdits = {
      ...createDefaultEditSettings(),
      exposure: 0.4,
      dehaze: 25,
      clarity: 20,
      nrLuminance: 20,
      sharpness: 40,
      masks: [createDefaultMaskLayer("radial", 1, "mask-1")],
    };
    const viewRect = { x: 0.3, y: 0.25, w: 0.18, h: 0.18 };

    // First region render: executes Pass 1 + Dehaze + Denoise + Pass 2 with split curtain & blinkies
    renderer.renderViewportRegion(baseEdits, viewRect, 1080, 720, false, 0.4, {
      highlightBlinkOverlay: true,
    });
    expect(renderer.getPass1RenderCount()).toBe(1);
    expect(renderer.getPass2RenderCount()).toBe(1);

    // Check u_tileSrcRect was bound to (0.25, 0.2, 0.3333, 0.375) AND reset to (0, 0, 0, 0)
    const tileSrcCalls = env.uniform4fCalls.filter((c) => c.name === "u_tileSrcRect");
    expect(tileSrcCalls.length).toBeGreaterThanOrEqual(2);
    expect(tileSrcCalls[0]).toMatchObject({ x: 0.25, y: 0.2, z: 0.3333, w: 0.375 });
    expect(tileSrcCalls[tileSrcCalls.length - 1]).toEqual({
      name: "u_tileSrcRect",
      x: 0,
      y: 0,
      z: 0,
      w: 0,
    });

    // Scrub Pass-2-only controls (Clarity, Texture, Sharpness, Grain, Vignette, Split Curtain):
    // Pass 1 MUST be skipped (count stays 1) while Pass 2 updates at 60 FPS!
    renderer.renderViewportRegion(
      { ...baseEdits, clarity: 55, texture: 35, sharpness: 75, grainAmount: 18, vignette: -30 },
      viewRect,
      1080,
      720,
      false,
      0.55
    );
    expect(renderer.getPass1RenderCount()).toBe(1);
    expect(renderer.getPass2RenderCount()).toBe(2);

    // Scrub a Pass-1 control (Exposure): Pass 1 MUST re-run (count becomes 2)
    renderer.renderViewportRegion(
      { ...baseEdits, exposure: 0.85 },
      viewRect,
      1080,
      720,
      false,
      0.55
    );
    expect(renderer.getPass1RenderCount()).toBe(2);
    expect(renderer.getPass2RenderCount()).toBe(3);

    // Release FBOs on return to "fit": shrinks FBOs, sourceTexture, and canvas to 1x1
    renderer.releaseFbos();
    expect(env.mockCanvas.width).toBe(1);
    expect(env.mockCanvas.height).toBe(1);
    const shrunkTextures = Array.from(env.texFormats.values()).filter(
      (f) => f.width === 1 && f.height === 1
    );
    expect(shrunkTextures.length).toBeGreaterThanOrEqual(3);

    // Shaders remain compiled and ready for instant re-entry on next zoom!
    renderer.setRegionSource(fakeRegionImg, {
      cropX: 0.25,
      cropY: 0.2,
      cropW: 0.3333,
      cropH: 0.375,
      fullW: 6000,
      fullH: 4000,
    });
    renderer.renderViewportRegion(baseEdits, viewRect, 1080, 720, true, -1);
    expect(renderer.getPass2RenderCount()).toBe(4);

    // Strict Android WebGL2 invariants: ZERO feedback loops, ZERO active-unit violations
    expect(env.feedbackLoops).toEqual([]);
    expect(env.activeUnitViolations).toEqual([]);

    renderer.dispose();
  });

  it("4. WebglRetouchCache.remapSourceSpotToSubRect accurately remaps spots inside a cropped region and skips off-region spots", () => {
    const sub = {
      cropX: 0.25,
      cropY: 0.25,
      cropW: 0.5,
      cropH: 0.5,
      fullW: 6000,
      fullH: 4000,
    };

    const insideSpot = {
      id: "s1",
      mode: "remove" as const,
      targetX: 0.5,
      targetY: 0.5,
      sourceX: 0.4,
      sourceY: 0.4,
      radius: 0.02,
      feather: 40,
      opacity: 100,
      points: [
        [0.45, 0.45] as [number, number],
        [0.55, 0.55] as [number, number],
      ],
    };
    const mapped = remapSourceSpotToSubRect(insideSpot, sub);
    expect(mapped).not.toBeNull();
    expect(mapped!.targetX).toBeCloseTo(0.5, 5);
    expect(mapped!.targetY).toBeCloseTo(0.5, 5);
    expect(mapped!.radius).toBeCloseTo(0.04, 5); // 0.02 / 0.5
    expect(mapped!.points?.[0]?.[0]).toBeCloseTo(0.4, 5);
    expect(mapped!.points?.[0]?.[1]).toBeCloseTo(0.4, 5);
    expect(mapped!.points?.[1]?.[0]).toBeCloseTo(0.6, 5);
    expect(mapped!.points?.[1]?.[1]).toBeCloseTo(0.6, 5);

    const outsideSpot = {
      ...insideSpot,
      id: "s2",
      targetX: 0.05,
      targetY: 0.05,
      points: undefined,
    };
    expect(remapSourceSpotToSubRect(outsideSpot, sub)).toBeNull();
  });

  it("5. NativeZoomTileOverlay 25% over-fetch pan-cache hit avoids duplicate getPhotoFullResRegion IPC on micro-pans", async () => {
    vi.useFakeTimers();

    // Pure geometry check first
    const baseLayout = computeVisiblePostCropRect({
      viewportW: 400,
      viewportH: 600,
      frameW: 2000,
      frameH: 1333,
      panX: 0,
      panY: 0,
    });
    expect(baseLayout).not.toBeNull();
    const expanded = expandRectWithMargin(baseLayout!.visRect, REGION_OVERFETCH_MARGIN);
    expect(expanded.w).toBeCloseTo(baseLayout!.visRect.w * 1.5, 4);
    expect(expanded.h).toBeCloseTo(baseLayout!.visRect.h * 1.5, 4);

    const edits = createDefaultEditSettings();
    const plan = computeRegionFetchPlan({
      fullW: 6000,
      fullH: 4000,
      visRect: baseLayout!.visRect,
      edits,
      canvasPxW: 1200,
      canvasPxH: 1800,
      maxTextureSize: 4096,
      isMobile: true,
    });
    const fetchedRegion = {
      photoId: "photo-1",
      cropX: plan.reqSrc.x,
      cropY: plan.reqSrc.y,
      cropW: plan.reqSrc.w,
      cropH: plan.reqSrc.h,
      fullW: 6000,
      fullH: 4000,
      regionWidth: Math.round(plan.reqSrc.w * 6000),
      regionHeight: Math.round(plan.reqSrc.h * 4000),
    };
    // Small pan inside the 25% over-fetch margin -> MUST be a cache hit!
    const microPanLayout = computeVisiblePostCropRect({
      viewportW: 400,
      viewportH: 600,
      frameW: 2000,
      frameH: 1333,
      panX: 40,
      panY: -30,
    })!;
    const neededAfterMicroPan = computeRequiredSourceRect(6000, 4000, microPanLayout.visRect, edits);
    expect(isFetchedRegionCacheHit(fetchedRegion, neededAfterMicroPan, 1200, 1800, 4096, true)).toBe(true);

    // Large pan outside the 25% margin -> MUST be a cache miss!
    const farPanLayout = computeVisiblePostCropRect({
      viewportW: 400,
      viewportH: 600,
      frameW: 2000,
      frameH: 1333,
      panX: 600,
      panY: 0,
    })!;
    const neededAfterFarPan = computeRequiredSourceRect(6000, 4000, farPanLayout.visRect, edits);
    expect(isFetchedRegionCacheHit(fetchedRegion, neededAfterFarPan, 1200, 1800, 4096, true)).toBe(false);

    // Live React component integration test: verify IPC call count stays 1 across micro-pan + slider scrub!
    const env = createStrictMockWebGl2(1200, 1800);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      ((type: string) => (type === "webgl2" ? env.gl : null)) as unknown as typeof HTMLCanvasElement.prototype.getContext
    );

    const OriginalImage = globalThis.Image;
    class MockLoadedImage {
      crossOrigin = "";
      naturalWidth = 1800;
      naturalHeight = 2700;
      width = 1800;
      height = 2700;
      onload: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      private _src = "";
      get src() {
        return this._src;
      }
      set src(val: string) {
        this._src = val;
        if (val) {
          queueMicrotask(() => this.onload?.());
        }
      }
    }
    vi.stubGlobal("Image", MockLoadedImage);

    try {
      const getPhotoFullResRegion = vi.fn(
        async (
          photoId: string,
          normX: number,
          normY: number,
          normW: number,
          normH: number,
          _targetMaxEdge: number
        ): Promise<FullResRegionResponse> => ({
          photoId,
          dataUrl: "asset://localhost/region-1.png",
          mimeType: "image/png",
          regionWidth: Math.round(normW * 6000),
          regionHeight: Math.round(normH * 4000),
          // Exact Rust FullResRegionResponse contract: integer source-pixel coordinates!
          cropX: Math.floor(normX * 6000),
          cropY: Math.floor(normY * 4000),
          cropW: Math.max(1, Math.round(normW * 6000)),
          cropH: Math.max(1, Math.round(normH * 4000)),
          fullWidth: 6000,
          fullHeight: 4000,
        })
      );
      const mockBackend = { getPhotoFullResRegion } as unknown as BackendService;

      const commonProps = {
        photoId: "photo-1",
        fullWidth: 6000,
        fullHeight: 4000,
        edits,
        backend: mockBackend,
        zoom: 3.0,
        viewportBox: { width: 400, height: 600 },
        frameBox: { width: 2000, height: 1333 },
        positioningMode: "frame" as const,
      };

      const { rerender } = render(
        React.createElement(NativeZoomTileOverlay, { ...commonProps, pan: { x: 0, y: 0 } })
      );

      // Advance past 55ms debounce and flush async region fetch + image decode
      await act(async () => {
        vi.advanceTimersByTime(REGION_FETCH_DEBOUNCE_MS + 10);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(getPhotoFullResRegion).toHaveBeenCalledTimes(1);

      // Micro-pan within 25% over-fetch bounds -> ZERO new IPC calls!
      rerender(React.createElement(NativeZoomTileOverlay, { ...commonProps, pan: { x: 35, y: -25 } }));
      await act(async () => {
        vi.advanceTimersByTime(REGION_FETCH_DEBOUNCE_MS + 20);
        await Promise.resolve();
      });
      expect(getPhotoFullResRegion).toHaveBeenCalledTimes(1);

      // Scrubbing live exposure/clarity slider -> ZERO new IPC calls!
      rerender(
        React.createElement(NativeZoomTileOverlay, {
          ...commonProps,
          pan: { x: 35, y: -25 },
          edits: { ...edits, exposure: 0.6, clarity: 45 },
        })
      );
      await act(async () => {
        vi.advanceTimersByTime(REGION_FETCH_DEBOUNCE_MS + 20);
        await Promise.resolve();
      });
      expect(getPhotoFullResRegion).toHaveBeenCalledTimes(1);

      // Far pan outside 25% over-fetch bounds -> triggers 2nd region IPC call!
      rerender(React.createElement(NativeZoomTileOverlay, { ...commonProps, pan: { x: 650, y: 0 } }));
      await act(async () => {
        vi.advanceTimersByTime(REGION_FETCH_DEBOUNCE_MS + 10);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(getPhotoFullResRegion).toHaveBeenCalledTimes(2);
    } finally {
      vi.stubGlobal("Image", OriginalImage);
    }
  });
});
