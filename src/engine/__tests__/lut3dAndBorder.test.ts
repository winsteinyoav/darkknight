import { describe, expect, it, vi } from "vitest";
import {
  createDefaultEditSettings,
  normalizeEditSettings,
} from "../../types/darkknight";
import {
  applyEditSettingsToRgb,
  applyFullPipelineToRgba,
} from "../colorPipeline";
import {
  BUILTIN_LUT3D_PRESETS,
  applyLut3dToRgb,
  exportDevelopGradeToCube,
  getBuiltinLut3d,
  parseCubeLut,
  resolveLut3dData,
  sampleLut3dTrilinear,
  serializeCubeLut,
} from "../lut3dEngine";
import {
  EXPORT_BORDER_COLORS,
  applyExportFrameBorderToRgba,
  computeBorderPadding,
  formatExifMatCaption,
} from "../frameBorder";
import {
  SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE,
  buildSpatialDisplayPassFragmentShaderSource,
} from "../shaders/spatialDisplayPass.frag";
import { WebglProgramCache } from "../webglProgramCache";
import { DevelopRenderer } from "../webglRenderer";
import {
  createBrowserBackend,
  parseXmpSidecar,
  serializePhotoToXmp,
} from "../../services/backend";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe("ARCH-066: True 3D LUT Engine (.cube 17^3/33^3, Built-Ins & Lazy WebGL2 TEXTURE_3D)", () => {
  it("generates all 4 deterministic 17^3 built-in LUTs with exact identity at 0% intensity", () => {
    expect(BUILTIN_LUT3D_PRESETS.map((p) => p.id)).toEqual([
      "lut-kodak-2383",
      "lut-fuji-eterna",
      "lut-cine-teal-orange",
      "lut-silver-oxide",
    ]);

    for (const preset of BUILTIN_LUT3D_PRESETS) {
      const resolved = getBuiltinLut3d(preset.id);
      expect(resolved).not.toBeNull();
      expect(resolved!.size).toBe(17);
      expect(resolved!.floatData.length).toBe(17 * 17 * 17 * 3);
      expect(resolved!.rgba8Data.length).toBe(17 * 17 * 17 * 4);

      // 0% intensity must be exact identity
      const zeroOut = applyLut3dToRgb(0.62, 0.44, 0.29, {
        id: preset.id,
        name: preset.name,
        intensity: 0,
      });
      expect(zeroOut[0]).toBeCloseTo(0.62, 6);
      expect(zeroOut[1]).toBeCloseTo(0.44, 6);
      expect(zeroOut[2]).toBeCloseTo(0.29, 6);

      // 100% intensity transforms a chromatic color visibly
      const fullOut = applyLut3dToRgb(0.62, 0.44, 0.29, {
        id: preset.id,
        name: preset.name,
        intensity: 100,
      });
      const diff =
        Math.abs(fullOut[0] - 0.62) +
        Math.abs(fullOut[1] - 0.44) +
        Math.abs(fullOut[2] - 0.29);
      expect(diff).toBeGreaterThan(0.01);
    }

    // Fuji Eterna lifts pure black [0,0,0] to [0.04, 0.04, 0.04]
    const [fr, fg, fb] = applyLut3dToRgb(0, 0, 0, {
      id: "lut-fuji-eterna",
      name: "Fuji Eterna Warm",
      intensity: 100,
    });
    expect(fr).toBeCloseTo(0.04, 5);
    expect(fg).toBeCloseTo(0.04, 5);
    expect(fb).toBeCloseTo(0.04, 5);

    // Silver Oxide monochrome gives selenium cool tint (b > g > r)
    const [sr, sg, sb] = applyLut3dToRgb(0.75, 0.4, 0.25, {
      id: "lut-silver-oxide",
      name: "Monochrome Silver Oxide",
      intensity: 100,
    });
    expect(sb).toBeGreaterThan(sg);
    expect(sg).toBeGreaterThan(sr);
  });

  it("round-trips 17^3 and 33^3 .cube files cleanly and rejects invalid sizes", () => {
    for (const size of [17, 33] as const) {
      const count = size * size * size;
      const data = new Float32Array(count * 3);
      const inv = 1 / (size - 1);
      let off = 0;
      for (let b = 0; b < size; b++) {
        for (let g = 0; g < size; g++) {
          for (let r = 0; r < size; r++) {
            data[off++] = Math.min(1, r * inv * 0.9 + 0.05);
            data[off++] = g * inv;
            data[off++] = Math.max(0, b * inv * 0.95);
          }
        }
      }

      const cubeText = serializeCubeLut(`Test ${size} Cube`, size, data);
      expect(cubeText).toContain(`TITLE "Test ${size} Cube"`);
      expect(cubeText).toContain(`LUT_3D_SIZE ${size}`);

      const parsed = parseCubeLut(cubeText);
      expect(parsed.name).toBe(`Test ${size} Cube`);
      expect(parsed.size).toBe(size);
      expect(parsed.cubeData?.length).toBe(count * 3);

      const [r1, g1, b1] = sampleLut3dTrilinear(data, size, 0.5, 0.25, 0.75);
      const [r2, g2, b2] = applyLut3dToRgb(0.5, 0.25, 0.75, parsed);
      expect(Math.abs(r1 - r2)).toBeLessThan(1e-5);
      expect(Math.abs(g1 - g2)).toBeLessThan(1e-5);
      expect(Math.abs(b1 - b2)).toBeLessThan(1e-5);
    }

    expect(() => parseCubeLut("LUT_3D_SIZE 65\n0 0 0\n")).toThrow(/Unsupported LUT_3D_SIZE/);
    expect(() => parseCubeLut("LUT_3D_SIZE 17\n0 0 0\n")).toThrow(/Invalid .cube entry count/);
  });

  it("exports current Develop color grade to a valid LUT_3D_SIZE 17 .cube with active lut3d disabled", () => {
    const edits = normalizeEditSettings({
      ...createDefaultEditSettings(),
      exposure: 0.45,
      contrast: 20,
      temperature: 18,
      saturation: 15,
      lut3d: { id: "lut-silver-oxide", name: "Monochrome Silver Oxide", intensity: 100 },
    });

    const cubeText = exportDevelopGradeToCube(edits, 17, "Golden Portrait");
    expect(cubeText).toContain('TITLE "Golden Portrait"');
    expect(cubeText).toContain("LUT_3D_SIZE 17");

    const parsed = parseCubeLut(cubeText);
    expect(parsed.size).toBe(17);
    expect(parsed.cubeData?.length).toBe(17 * 17 * 17 * 3);

    // Must match the Develop color pipeline WITH lut3d disabled (color preserved, not B&W!)
    const editsWithoutLut = normalizeEditSettings({
      ...edits,
      lut3d: { id: null, name: null, intensity: 100 },
    });
    const probe: [number, number, number] = [0.62, 0.44, 0.31];
    const expected = applyEditSettingsToRgb(probe[0], probe[1], probe[2], editsWithoutLut);
    const baked = applyLut3dToRgb(probe[0], probe[1], probe[2], parsed);

    expect(Math.abs(baked[0] - expected[0])).toBeLessThanOrEqual(2 / 255);
    expect(Math.abs(baked[1] - expected[1])).toBeLessThanOrEqual(2 / 255);
    expect(Math.abs(baked[2] - expected[2])).toBeLessThanOrEqual(2 / 255);
  });

  it("lazily compiles #ifdef ENABLE_3D_LUT and caches WebGL2 TEXTURE_3D upload + disposes cleanly", () => {
    expect(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE).not.toContain("#define ENABLE_3D_LUT");
    const lutFrag = buildSpatialDisplayPassFragmentShaderSource({ enable3dLut: true });
    expect(lutFrag).toContain("#define ENABLE_3D_LUT 1");
    expect(lutFrag).toContain("uniform highp sampler3D u_lut3dTex;");
    expect(WebglProgramCache.getPass2VariantKey(false, false, false, false, false, true)).toBe(32);

    const texImage3DSpy = vi.fn();
    const deleteTextureSpy = vi.fn();
    let idCounter = 1;
    const mockGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      TEXTURE_2D: 0x0de1,
      TEXTURE_3D: 0x806f,
      TEXTURE0: 0x84c0,
      TEXTURE1: 0x84c1,
      TEXTURE2: 0x84c2,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      TEXTURE_WRAP_R: 0x8072,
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
      isContextLost: () => false,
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
      texImage3D: texImage3DSpy,
      deleteTexture: deleteTextureSpy,
      createFramebuffer: () => ({ id: idCounter++ }),
      bindFramebuffer: vi.fn(),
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
      drawArrays: vi.fn(),
      getExtension: () => null,
    };

    const mockCanvas = {
      width: 64,
      height: 64,
      getContext: (type: string) => (type === "webgl2" ? mockGl : null),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;

    const renderer = new DevelopRenderer(mockCanvas);
    expect(renderer.mode).toBe("webgl2");
    expect(renderer.hasCompiledLut3dShader()).toBe(false);

    renderer.setImage({ naturalWidth: 64, naturalHeight: 64 } as HTMLImageElement, 64, null);
    renderer.render(createDefaultEditSettings());
    expect(renderer.hasCompiledLut3dShader()).toBe(false);
    expect(texImage3DSpy).toHaveBeenCalledTimes(0);

    // First LUT render lazily compiles ENABLE_3D_LUT and uploads 17^3 RGBA8 TEXTURE_3D once
    renderer.render({
      ...createDefaultEditSettings(),
      lut3d: { id: "lut-kodak-2383", name: "Kodak 2383 Print", intensity: 90 },
    });
    expect(renderer.hasCompiledLut3dShader()).toBe(true);
    expect(texImage3DSpy).toHaveBeenCalledTimes(1);
    expect(texImage3DSpy.mock.calls[0][0]).toBe(mockGl.TEXTURE_3D);
    expect(texImage3DSpy.mock.calls[0][2]).toBe(mockGl.RGBA8);
    expect(texImage3DSpy.mock.calls[0][3]).toBe(17);

    // Scrubbing intensity reuses cached TEXTURE_3D without re-uploading
    renderer.render({
      ...createDefaultEditSettings(),
      lut3d: { id: "lut-kodak-2383", name: "Kodak 2383 Print", intensity: 40 },
    });
    expect(texImage3DSpy).toHaveBeenCalledTimes(1);

    // Switching LUT uploads new lattice
    renderer.render({
      ...createDefaultEditSettings(),
      lut3d: { id: "lut-silver-oxide", name: "Monochrome Silver Oxide", intensity: 100 },
    });
    expect(texImage3DSpy).toHaveBeenCalledTimes(2);

    const prevDeleted = deleteTextureSpy.mock.calls.length;
    renderer.dispose();
    expect(deleteTextureSpy.mock.calls.length).toBeGreaterThanOrEqual(prevDeleted + 5);

    // Verify full RGBA buffer parity matches single-pixel pipeline
    const lutEdits = normalizeEditSettings({
      ...createDefaultEditSettings(),
      lut3d: { id: "lut-cine-teal-orange", name: "Cine Teal & Orange", intensity: 75 },
    });
    const src = new Uint8ClampedArray([180, 120, 80, 255]);
    const dst = new Uint8ClampedArray(4);
    applyFullPipelineToRgba(src, 1, 1, dst, 1, 1, lutEdits, { applyCrop: false });
    const [er, eg, eb] = applyEditSettingsToRgb(180 / 255, 120 / 255, 80 / 255, lutEdits);
    expect(Math.abs(dst[0] / 255 - er)).toBeLessThanOrEqual(1 / 255);
    expect(Math.abs(dst[1] / 255 - eg)).toBeLessThanOrEqual(1 / 255);
    expect(Math.abs(dst[2] / 255 - eb)).toBeLessThanOrEqual(1 / 255);
    expect(resolveLut3dData(lutEdits.lut3d)?.size).toBe(17);
  });
});

describe("ARCH-068: Fine-Art Gallery Borders & EXIF Mat Dimension/Color Math", () => {
  it("expands dimensions by 2*pad (and weighted bottom margin on exifMat) with exact mat colors", () => {
    const w = 100;
    const h = 80;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < src.length; i += 4) {
      src[i] = 42;
      src[i + 1] = 128;
      src[i + 2] = 210;
      src[i + 3] = 255;
    }

    // galleryWhite at 10% -> pad = round(80 * 0.10) = 8 -> 116x96
    const gwPad = computeBorderPadding(w, h, { style: "galleryWhite", widthPct: 10 });
    expect(gwPad).toEqual({ top: 8, right: 8, bottom: 8, left: 8, pad: 8 });
    const gw = applyExportFrameBorderToRgba(src, w, h, { style: "galleryWhite", widthPct: 10 });
    expect(gw.width).toBe(116);
    expect(gw.height).toBe(96);
    expect([gw.rgba[0], gw.rgba[1], gw.rgba[2]]).toEqual([...EXPORT_BORDER_COLORS.galleryWhite.rgb]);
    // Inner photo pixel preserved bit-for-bit
    const innerIdx = (8 * gw.width + 8) * 4;
    expect([gw.rgba[innerIdx], gw.rgba[innerIdx + 1], gw.rgba[innerIdx + 2]]).toEqual([42, 128, 210]);

    // warmRag adds 1px #d4cec2 inner stroke around image
    const wr = applyExportFrameBorderToRgba(src, w, h, { style: "warmRag", widthPct: 10 });
    expect([wr.rgba[0], wr.rgba[1], wr.rgba[2]]).toEqual([...EXPORT_BORDER_COLORS.warmRag.rgb]);
    const strokeIdx = (7 * wr.width + 7) * 4;
    expect([wr.rgba[strokeIdx], wr.rgba[strokeIdx + 1], wr.rgba[strokeIdx + 2]]).toEqual([
      ...EXPORT_BORDER_COLORS.warmRag.innerStrokeRgb!,
    ]);

    // darkroomBlack
    const db = applyExportFrameBorderToRgba(src, w, h, { style: "darkroomBlack", widthPct: 5 });
    expect(db.width).toBe(108);
    expect(db.height).toBe(88);
    expect([db.rgba[0], db.rgba[1], db.rgba[2]]).toEqual([...EXPORT_BORDER_COLORS.darkroomBlack.rgb]);

    // exifMat weighted bottom margin: pad = max(4, round(80*0.08)) = 6, bottom = max(round(6*1.9), 44) = 44
    const emPad = computeBorderPadding(w, h, { style: "exifMat", widthPct: 8 });
    expect(emPad.pad).toBe(6);
    expect(emPad.bottom).toBe(44);
    const em = applyExportFrameBorderToRgba(src, w, h, { style: "exifMat", widthPct: 8 });
    expect(em.width).toBe(w + 12);
    expect(em.height).toBe(h + 6 + 44);
    expect([em.rgba[0], em.rgba[1], em.rgba[2]]).toEqual([...EXPORT_BORDER_COLORS.exifMat.rgb]);

    expect(
      formatExifMatCaption({
        cameraMake: "Canon",
        cameraModel: "EOS R5",
        lens: "RF 50mm f/1.2L",
        focalLength: 50,
        aperture: 2,
        shutterSpeed: "1/250s",
        iso: 100,
      })
    ).toBe("Canon EOS R5  ·  RF 50mm f/1.2L  ·  50mm  ·  f/2  ·  1/250s  ·  ISO 100");
    expect(formatExifMatCaption(null)).toBe("DarkKnight Studio");
  });
});

describe("ARCH-067: IPTC Batch Persistence & XMP dc:* Round-Trip", () => {
  it("persists updatePhotoIptcBatch across reload and round-trips dc:title/description/creator/rights via XMP", async () => {
    const storage = createMemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const photos = await backend.listPhotos();
    expect(photos.length).toBeGreaterThanOrEqual(2);

    const targetIds = [photos[0].id, photos[1].id];
    const iptcPayload = {
      title: "Alpenglow & Ridge <Dawn>",
      caption: 'First light across the ridge — "Golden Hour" edition.',
      creator: "Ansel & Studio",
      copyright: "© 2026 DarkKnight Studio",
    };

    const updated = await backend.updatePhotoIptcBatch(targetIds, iptcPayload);
    expect(updated.length).toBe(2);
    expect(updated[0].iptc).toEqual(iptcPayload);
    expect(updated[1].iptc).toEqual(iptcPayload);

    // Simulate full browser reload with a brand-new backend reading the same storage
    const reloaded = createBrowserBackend({ storage, autoSeed: true });
    const reloadedPhotos = await reloaded.listPhotos();
    const p0 = reloadedPhotos.find((p) => p.id === targetIds[0]);
    const p1 = reloadedPhotos.find((p) => p.id === targetIds[1]);
    expect(p0?.iptc).toEqual(iptcPayload);
    expect(p1?.iptc).toEqual(iptcPayload);

    // Serialize & parse XMP sidecar with Dublin Core dc:* tags
    const xml = serializePhotoToXmp(p0!);
    expect(xml).toContain("<dc:title>");
    expect(xml).toContain("<dc:description>");
    expect(xml).toContain("<dc:creator>");
    expect(xml).toContain("<dc:rights>");

    const parsed = parseXmpSidecar(xml);
    expect(parsed.iptc).toEqual(iptcPayload);

    // Import XMP into a third photo and verify IPTC transfers cleanly
    const target3 = reloadedPhotos.find((p) => !targetIds.includes(p.id))!;
    const imported = await reloaded.importXmpSidecar(target3.id, xml);
    expect(imported.iptc).toEqual(iptcPayload);
  });
});
