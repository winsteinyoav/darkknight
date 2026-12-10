import { describe, expect, it, vi } from "vitest";
import { createDefaultEditSettings, createDefaultMaskLayer } from "../../types/darkknight";
import { buildColorPassFragmentShaderSource } from "../shaders/colorPass.frag";
import { buildSpatialDisplayPassFragmentShaderSource } from "../shaders/spatialDisplayPass.frag";
import { PASS1_VERTEX_SHADER_SOURCE, PASS2_VERTEX_SHADER_SOURCE } from "../shaders/fullscreen.vert";
import { WebglFboManager } from "../webglFboManager";
import { DevelopRenderer } from "../webglRenderer";

interface StatefulMockWebGlOptions {
  hdrExt?: "float" | "half_float" | "none";
  drawingBufferWidth?: number;
  drawingBufferHeight?: number;
  /** Simulate full-res (>1px) RGBA16F FBO incompleteness on specified FBO allocation ordinal(s) or all full-res RGBA16F. */
  failFullResRgba16fOn?: "none" | "pass1" | "dehaze" | "denoise" | "all";
  /** Simulate a single OUT_OF_MEMORY error on the first offscreen drawArrays while in RGBA16F. */
  failFirstDrawWithOom?: boolean;
}

function createStrictAndroidMockWebGl2(opts: StatefulMockWebGlOptions = {}) {
  const {
    hdrExt = "float",
    drawingBufferWidth,
    drawingBufferHeight,
    failFullResRgba16fOn = "none",
    failFirstDrawWithOom = false,
  } = opts;

  let nextId = 1;
  let activeUnit = 0x84c0; // TEXTURE0
  const boundTex2d = new Map<number, unknown>(); // unit -> WebGLTexture | null
  const boundTex3d = new Map<number, unknown>();
  let boundFbo: { id: number } | null = null;
  const fboAttachments = new Map<number, unknown>(); // fbo.id -> WebGLTexture
  const texFormats = new Map<unknown, { internalFormat: number; width: number; height: number; type: number }>();
  const fboRoles = new Map<number, string>();
  const uniformValues = new Map<string, number>();

  const feedbackLoops: string[] = [];
  const activeUnitViolations: string[] = [];
  const viewportCalls: Array<[number, number, number, number]> = [];
  const clearCalls: Array<{ fbo: number | null; r: number; g: number; b: number; a: number }> = [];
  let clearRgba: [number, number, number, number] = [0, 0, 0, 0];
  let pendingError = 0;
  let injectedOomOnce = false;
  let drawCount = 0;
  let fullResAllocIndex = 0;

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
    FRAMEBUFFER_INCOMPLETE_ATTACHMENT: 0x8cd6,
    COLOR_BUFFER_BIT: 0x4000,
    TRIANGLE_STRIP: 0x0005,
    OUT_OF_MEMORY: 0x0505,
    INVALID_FRAMEBUFFER_OPERATION: 0x0506,
    drawingBufferWidth: drawingBufferWidth ?? 0,
    drawingBufferHeight: drawingBufferHeight ?? 0,

    isContextLost: () => false,
    getParameter: (pname: number) => (pname === 0x0d33 ? 4096 : 0),
    getError: vi.fn(() => {
      const e = pendingError;
      pendingError = 0;
      return e;
    }),
    getExtension: (name: string) => {
      if (name === "EXT_color_buffer_float" && hdrExt === "float") return {};
      if (name === "EXT_color_buffer_half_float" && hdrExt === "half_float") return {};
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
      if (target === GL.TEXTURE_2D) {
        boundTex2d.set(activeUnit, tex);
      } else if (target === GL.TEXTURE_3D) {
        boundTex3d.set(activeUnit, tex);
      }
    }),
    texParameteri: vi.fn((target: number) => {
      // Every texture parameter setup on TEXTURE_2D / TEXTURE_3D must happen on TEXTURE0
      if ((target === GL.TEXTURE_2D || target === GL.TEXTURE_3D) && activeUnit !== GL.TEXTURE0) {
        activeUnitViolations.push(`texParameteri on unit TEXTURE${activeUnit - GL.TEXTURE0}`);
      }
    }),
    texImage2D: vi.fn((...args: unknown[]) => {
      if (activeUnit !== GL.TEXTURE0) {
        activeUnitViolations.push(`texImage2D on unit TEXTURE${activeUnit - GL.TEXTURE0}`);
      }
      const tex = boundTex2d.get(activeUnit);
      if (args.length >= 8) {
        const internalFormat = Number(args[2]);
        const width = Number(args[3]);
        const height = Number(args[4]);
        const type = Number(args[7]);
        texFormats.set(tex, { internalFormat, width, height, type });
      }
    }),
    texSubImage2D: vi.fn(),
    texImage3D: vi.fn(() => {
      if (activeUnit !== GL.TEXTURE0) {
        activeUnitViolations.push(`texImage3D on unit TEXTURE${activeUnit - GL.TEXTURE0}`);
      }
    }),
    pixelStorei: vi.fn(),

    createFramebuffer: () => {
      const fbo = { id: nextId++ };
      return fbo;
    },
    deleteFramebuffer: vi.fn(),
    bindFramebuffer: vi.fn((_target: number, fbo: { id: number } | null) => {
      boundFbo = fbo;
    }),
    framebufferTexture2D: vi.fn((_target: number, _attachment: number, _texTarget: number, tex: unknown) => {
      if (boundFbo) {
        fboAttachments.set(boundFbo.id, tex);
        const fmt = texFormats.get(tex);
        if (fmt && fmt.width > 1 && fmt.height > 1 && !fboRoles.has(boundFbo.id)) {
          // Track allocation order of full-res FBOs: hist (160x120 during init) -> pass1 -> dehaze -> denoise
          if (fmt.width === 160 && fmt.height === 120) {
            fboRoles.set(boundFbo.id, "hist");
          } else {
            const roleNames = ["pass1", "dehaze", "denoise"];
            fboRoles.set(boundFbo.id, roleNames[fullResAllocIndex++] ?? `extra${fullResAllocIndex}`);
          }
        }
      }
    }),
    checkFramebufferStatus: vi.fn(() => {
      if (!boundFbo) return GL.FRAMEBUFFER_COMPLETE;
      const att = fboAttachments.get(boundFbo.id);
      const fmt = texFormats.get(att);
      if (!fmt) return GL.FRAMEBUFFER_COMPLETE;
      if (fmt.internalFormat === GL.RGBA16F && fmt.width > 1 && fmt.height > 1) {
        const role = fboRoles.get(boundFbo.id) ?? "unknown";
        if (
          failFullResRgba16fOn === "all" ||
          (failFullResRgba16fOn !== "none" && failFullResRgba16fOn === role)
        ) {
          return GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT;
        }
      }
      return GL.FRAMEBUFFER_COMPLETE;
    }),

    viewport: vi.fn((x: number, y: number, w: number, h: number) => {
      viewportCalls.push([x, y, w, h]);
    }),
    clearColor: vi.fn((r: number, g: number, b: number, a: number) => {
      clearRgba = [r, g, b, a];
    }),
    clear: vi.fn(() => {
      clearCalls.push({
        fbo: boundFbo ? boundFbo.id : null,
        r: clearRgba[0],
        g: clearRgba[1],
        b: clearRgba[2],
        a: clearRgba[3],
      });
    }),

    getUniformLocation: (_prog: unknown, name: string) => ({ name }),
    useProgram: vi.fn(),
    uniform1i: vi.fn((loc: { name?: string } | null, v: number) => {
      if (loc?.name) uniformValues.set(loc.name, v);
    }),
    uniform1f: vi.fn(),
    uniform1fv: vi.fn(),
    uniform2f: vi.fn(),
    uniform3f: vi.fn(),
    uniform3fv: vi.fn(),
    uniform4f: vi.fn(),
    uniform4fv: vi.fn(),
    uniformMatrix3fv: vi.fn(),

    drawArrays: vi.fn(() => {
      drawCount += 1;
      if (boundFbo) {
        const targetTex = fboAttachments.get(boundFbo.id);
        // Assert ZERO texture-FBO feedback loops across ALL texture units TEXTURE0..TEXTURE7!
        for (let u = 0; u < 8; u++) {
          const boundOnUnit = boundTex2d.get(GL.TEXTURE0 + u);
          if (targetTex && boundOnUnit === targetTex) {
            feedbackLoops.push(
              `Draw #${drawCount}: FBO #${boundFbo.id} (${fboRoles.get(boundFbo.id) ?? "fbo"}) COLOR_ATTACHMENT0 is simultaneously bound to TEXTURE${u}!`
            );
          }
        }
        if (failFirstDrawWithOom && !injectedOomOnce) {
          const fmt = texFormats.get(targetTex);
          if (fmt?.internalFormat === GL.RGBA16F) {
            injectedOomOnce = true;
            pendingError = GL.OUT_OF_MEMORY;
          }
        }
      }
    }),
    readPixels: vi.fn(),
    flush: vi.fn(),
  };

  const mockCanvas = {
    width: drawingBufferWidth ?? 800,
    height: drawingBufferHeight ?? 600,
    isConnected: false,
    getContext: (type: string) => (type === "webgl2" ? GL : null),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as HTMLCanvasElement;

  return {
    gl: GL as unknown as WebGL2RenderingContext,
    rawGl: GL,
    mockCanvas,
    feedbackLoops,
    activeUnitViolations,
    viewportCalls,
    clearCalls,
    texFormats,
    fboAttachments,
    fboRoles,
    uniformValues,
  };
}

describe("v0.86 Android WebGL2 Mobile GPU Safety (Adreno / Mali / Exynos Xclipse)", () => {
  it("1. Declares precision highp float, highp int, and highp sampler2D in every Pass 1 & Pass 2 fragment shader variant (plus explicit highp uint hashes)", () => {
    // Vertex shaders
    for (const vertSrc of [PASS1_VERTEX_SHADER_SOURCE, PASS2_VERTEX_SHADER_SOURCE]) {
      expect(vertSrc).toContain("precision highp float;");
      expect(vertSrc).toContain("precision highp int;");
    }

    // Pass 1 fragment shader variants (base + spots)
    for (const enableSpots of [false, true]) {
      const frag = buildColorPassFragmentShaderSource(enableSpots);
      expect(frag).toContain("precision highp float;");
      expect(frag).toContain("precision highp int;");
      expect(frag).toContain("precision highp sampler2D;");
      expect(frag).toContain("uniform highp sampler2D u_image;");
      expect(frag).toContain("uniform highp sampler2D u_pointCurveLut;");
    }

    // Pass 2 fragment shader variants across all feature combinations
    const variants = [
      {},
      { enableNightDenoise: true },
      { enableMasks: true },
      { enableMasks: true, enableBrushMask: true },
      { enableSoftProof: true },
      { enableDcpDehaze: true },
      { enable3dLut: true },
      { enableHalation: true },
      {
        enableNightDenoise: true,
        enableMasks: true,
        enableBrushMask: true,
        enableSoftProof: true,
        enableDcpDehaze: true,
        enable3dLut: true,
        enableHalation: true,
      },
    ];

    for (const opts of variants) {
      const frag = buildSpatialDisplayPassFragmentShaderSource(opts);
      expect(frag).toContain("precision highp float;");
      expect(frag).toContain("precision highp int;");
      expect(frag).toContain("precision highp sampler2D;");
      expect(frag).toContain("uniform highp sampler2D u_sourceTex;");
      // Explicit highp uint on 32-bit TPDF dither & film grain hashes (no 16-bit mediump shift-by-16 UB)
      expect(frag).toContain("highp uint h1 =");
      expect(frag).toContain("highp uint h2 =");
      expect(frag).toContain("float hashGrainCoord(highp uint gx, highp uint gy)");
      expect(frag).toContain("highp uint gx0 =");
      expect(frag).toContain("highp uint gy0 =");
    }
  });

  it("2. Guards every smoothstep(edge0, edge1, x) call so edge0 >= edge1 NaN UB cannot occur when feather == 0", () => {
    const pass1Spots = buildColorPassFragmentShaderSource(true);
    const pass2Full = buildSpatialDisplayPassFragmentShaderSource({
      enableNightDenoise: true,
      enableMasks: true,
      enableBrushMask: true,
      enableSoftProof: true,
      enableDcpDehaze: true,
      enable3dLut: true,
      enableHalation: true,
    });

    // All literal smoothstep(a, b, x) calls must have strictly a < b
    const literalSmoothstepRe = /smoothstep\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,/g;
    for (const [label, src] of [
      ["pass1", pass1Spots],
      ["pass2", pass2Full],
    ] as const) {
      let m: RegExpExecArray | null;
      while ((m = literalSmoothstepRe.exec(src)) !== null) {
        expect(parseFloat(m[1]), `${label} literal smoothstep(${m[1]}, ${m[2]})`).toBeLessThan(
          parseFloat(m[2])
        );
      }
    }

    // Dynamic smoothsteps in spot removal, radial mask, luminance range, and color range must guard edge1 >= edge0 + 1e-5
    expect(pass1Spots).toContain("float outer = max(radius, inner + 1e-5);");
    expect(pass1Spots).toContain("smoothstep(inner, outer, dist)");
    expect(pass1Spots).not.toContain("smoothstep(inner, radius, dist)");

    expect(pass2Full).toContain("float outer = max(1.0, inner + 1e-5);");
    expect(pass2Full).toContain("smoothstep(inner, outer, dist)");
    expect(pass2Full).not.toContain("smoothstep(inner, 1.0, dist)");

    expect(pass2Full).toContain("float lowE1 = max(lumaMin + f * 0.25, lowE0 + 1e-5);");
    expect(pass2Full).toContain("float highE1 = max(lumaMax + f, highE0 + 1e-5);");
    expect(pass2Full).toContain("float hueE1 = max(halfW + fDeg * 0.5, hueE0 + 1e-5);");
    expect(pass2Full).toContain("float satE1 = max(satMin + satRamp * 0.5, satE0 + 1e-5);");
  });

  it("3. Enforces TEXTURE0 on all texture uploads, ZERO texture-FBO feedback loops across Auto-Enhance + Blinkies + Denoise + Masks, and drawingBuffer viewport", () => {
    const env = createStrictAndroidMockWebGl2({
      hdrExt: "float",
      drawingBufferWidth: 1440,
      drawingBufferHeight: 1080,
    });
    const renderer = new DevelopRenderer(env.mockCanvas);
    expect(renderer.mode).toBe("webgl2");
    expect(renderer.getHdrFboMode()).toBe("rgba16f");

    // Upload initial image
    renderer.setImage({ naturalWidth: 1200, naturalHeight: 900 } as HTMLImageElement, 1600, null);

    // Frame 1: Auto-Enhance (dehaze > 0 + clarity > 0) + highlightBlinkOverlay = true
    const autoEnhanceEdits = {
      ...createDefaultEditSettings(),
      exposure: 0.35,
      contrast: 18,
      dehaze: 42,
      clarity: 32,
      vibrance: 16,
    };
    renderer.render(autoEnhanceEdits, false, -1, { highlightBlinkOverlay: true });

    // Frame 2: Change dehaze + add NR & Sharpness (triggers Pass 1 + Pass 1.5 Dehaze + Pass 2A Denoise + Pass 2B Display) with blinkies ON
    const fullChainEdits = {
      ...autoEnhanceEdits,
      dehaze: 55,
      nrLuminance: 40,
      nrColor: 30,
      sharpness: 65,
      masks: [createDefaultMaskLayer("radial", 1, "m-1")],
    };
    renderer.render(fullChainEdits, false, -1, { highlightBlinkOverlay: true });

    // Frame 3: Toggle blinkies OFF and enable split view, then change exposure to force Pass 1 + Dehaze + Denoise redraws
    renderer.render(
      { ...fullChainEdits, exposure: 0.5, dehaze: 60 },
      false,
      0.5,
      { highlightBlinkOverlay: false }
    );

    // Frame 4: Compute histogram + switch photo (setImage) + render again
    renderer.computeHistogram();
    renderer.setImage({ naturalWidth: 800, naturalHeight: 600 } as HTMLImageElement, 1600, null);
    renderer.render(autoEnhanceEdits, false, -1, { highlightBlinkOverlay: true });

    // ZERO active-texture unit violations on any texImage2D / texParameteri
    expect(env.activeUnitViolations).toEqual([]);
    // ZERO texture-FBO feedback loops on ANY drawArrays call
    expect(env.feedbackLoops).toEqual([]);
    // Offscreen FBOs were cleared before draws
    expect(env.clearCalls.filter((c) => c.fbo !== null).length).toBeGreaterThanOrEqual(4);
    // Final display pass used drawingBufferWidth x drawingBufferHeight (1440 x 1080)
    expect(env.viewportCalls).toContainEqual([0, 0, 1440, 1080]);

    renderer.dispose();
  });

  it("4. Gracefully downgrades RGBA16F -> RGBA8 (UNSIGNED_BYTE) when full-res checkFramebufferStatus fails in ensurePass1Size, ensureDehazeSize, or ensureDenoiseSize", () => {
    for (const failTarget of ["pass1", "dehaze", "denoise"] as const) {
      const env = createStrictAndroidMockWebGl2({
        hdrExt: "float",
        failFullResRgba16fOn: failTarget,
      });
      const hdrChanges: string[] = [];
      const renderer = new DevelopRenderer(env.mockCanvas);
      renderer.setOnHdrFboModeChange((m) => hdrChanges.push(m));

      // 1x1 probe succeeded -> starts in rgba16f
      expect(renderer.getHdrFboMode(), `initial mode before ${failTarget} fail`).toBe("rgba16f");

      renderer.setImage({ naturalWidth: 1000, naturalHeight: 750 } as HTMLImageElement, 1600, null);
      renderer.render(
        {
          ...createDefaultEditSettings(),
          dehaze: 45,
          clarity: 30,
          nrLuminance: 35,
          sharpness: 60,
        },
        false,
        -1,
        { highlightBlinkOverlay: true }
      );

      // Must cleanly downgrade to rgba8
      expect(renderer.getHdrFboMode(), `downgraded mode after ${failTarget} fail`).toBe("rgba8");
      expect(hdrChanges).toContain("rgba8");

      // Every allocated full-res FBO texture (pass1, dehaze, denoise) must now be RGBA8 + UNSIGNED_BYTE
      for (const [fboId, role] of env.fboRoles.entries()) {
        if (role === "hist") continue;
        const att = env.fboAttachments.get(fboId);
        const fmt = env.texFormats.get(att);
        expect(fmt?.internalFormat, `${failTarget} -> ${role} internalFormat`).toBe(env.rawGl.RGBA8);
        expect(fmt?.type, `${failTarget} -> ${role} type`).toBe(env.rawGl.UNSIGNED_BYTE);
      }

      // Zero feedback loops & zero active-texture violations even during fallback recovery
      expect(env.feedbackLoops, `${failTarget} feedback loops`).toEqual([]);
      expect(env.activeUnitViolations, `${failTarget} activeUnit violations`).toEqual([]);
      expect(renderer.getPass2RenderCount()).toBe(1);

      renderer.dispose();
    }
  });

  it("5. Recovers from an OUT_OF_MEMORY WebGL draw error during RGBA16F offscreen pass by downgrading to RGBA8 and retrying cleanly", () => {
    const env = createStrictAndroidMockWebGl2({
      hdrExt: "float",
      failFirstDrawWithOom: true,
    });
    const renderer = new DevelopRenderer(env.mockCanvas);
    expect(renderer.getHdrFboMode()).toBe("rgba16f");

    renderer.setImage({ naturalWidth: 1024, naturalHeight: 768 } as HTMLImageElement, 1600, null);
    renderer.render({ ...createDefaultEditSettings(), dehaze: 40, clarity: 25 });

    // OOM on first RGBA16F draw triggered automatic RGBA8 downgrade & clean retry
    expect(renderer.getHdrFboMode()).toBe("rgba8");
    expect(renderer.getPass2RenderCount()).toBe(1);
    expect(env.feedbackLoops).toEqual([]);
    expect(env.activeUnitViolations).toEqual([]);
    renderer.dispose();
  });

  it("6. WebglFboManager unit check: ensurePass1Size / ensureDehazeSize / ensureDenoiseSize fall back to RGBA8 when full-res RGBA16F returns FRAMEBUFFER_INCOMPLETE_ATTACHMENT", () => {
    const env = createStrictAndroidMockWebGl2({
      hdrExt: "float",
      failFullResRgba16fOn: "all",
    });
    const mgr = new WebglFboManager();
    expect(mgr.init(env.gl, new Uint8Array(256 * 4), new Float32Array(1024 * 4))).toBe(true);
    expect(mgr.getHdrFboMode()).toBe("rgba16f");

    expect(mgr.ensurePass1Size(env.gl, 1200, 800)).toBe(true);
    expect(mgr.getHdrFboMode()).toBe("rgba8");
    expect(mgr.ensureDehazeSize(env.gl, 1200, 800)).toBe(true);
    expect(mgr.ensureDenoiseSize(env.gl, 1200, 800)).toBe(true);

    for (const tex of [mgr.getPass1Tex(), mgr.getDehazeTex(), mgr.getDenoiseTex()]) {
      const fmt = env.texFormats.get(tex);
      expect(fmt?.internalFormat).toBe(env.rawGl.RGBA8);
      expect(fmt?.type).toBe(env.rawGl.UNSIGNED_BYTE);
      expect(fmt?.width).toBe(1200);
      expect(fmt?.height).toBe(800);
    }
    expect(env.activeUnitViolations).toEqual([]);
    mgr.dispose(env.gl);
  });
});
