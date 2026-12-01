import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BT709_VECTORSCOPE_TARGETS,
  SKIN_TONE_LINE_ANGLE_DEG,
  SKIN_TONE_LINE_VECTOR,
  VECTORSCOPE_GRID_SIZE,
  computeVectorscopeData,
  rgbToBt709YCbCr,
} from "../vectorscopeMath";
import {
  clusterPhotoDuplicates,
  computeDHash64,
  dhashToHex,
  hammingDistance64,
  hexToDHash64,
} from "../perceptualHash";
import {
  CONTACT_SHEET_THEMES,
  computeContactSheetLayout,
  getContactSheetDimensions,
  renderContactSheetRgba,
} from "../contactSheetRenderer";
import {
  getCurrentVectorscope,
  publishScopeReadbackFrame,
  resetHistogramChannel,
  subscribeVectorscope,
} from "../../store/histogramChannel";
import { createBrowserBackend } from "../../services/backend";
import { buildColorPassFragmentShaderSource } from "../shaders/colorPass.frag";
import { buildSpatialDisplayPassFragmentShaderSource } from "../shaders/spatialDisplayPass.frag";

function makeSolidRgba(width: number, height: number, r: number, g: number, b: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = 255;
  }
  return buf;
}

function makeSyntheticScene(
  width: number,
  height: number,
  pattern: "landscape" | "checker" | "diagonal" | "radial",
  noiseAmp = 0
): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const ny = y / Math.max(1, height - 1);
    for (let x = 0; x < width; x++) {
      const nx = x / Math.max(1, width - 1);
      let lum = 0.5;
      if (pattern === "landscape") {
        lum = ny < 0.45 ? 0.72 + 0.18 * nx - 0.25 * ny : 0.18 + 0.35 * Math.sin(nx * Math.PI * 2) * ny;
      } else if (pattern === "checker") {
        const cx = Math.floor(nx * 6) % 2;
        const cy = Math.floor(ny * 5) % 2;
        lum = cx === cy ? 0.85 : 0.15;
      } else if (pattern === "diagonal") {
        lum = 0.5 + 0.45 * Math.cos((nx * 3.1 - ny * 4.3) * Math.PI);
      } else {
        const dx = nx - 0.5, dy = ny - 0.5;
        lum = Math.max(0.05, 0.95 - Math.hypot(dx, dy) * 1.6);
      }
      const jitter = noiseAmp > 0 ? (((x * 17 + y * 31) % 7) - 3) * (noiseAmp / 255) : 0;
      const v = Math.max(0, Math.min(255, Math.round((lum + jitter) * 255)));
      const off = (y * width + x) << 2;
      buf[off] = v;
      buf[off + 1] = v;
      buf[off + 2] = v;
      buf[off + 3] = 255;
    }
  }
  return buf;
}

describe("ARCH-070: Broadcast BT.709 Vectorscope & 123 deg Skin-Tone I-Line", () => {
  beforeEach(() => {
    resetHistogramChannel();
  });

  it("maps canonical Rec.709 primaries & secondaries to exact BT.709 angles", () => {
    const byId = Object.fromEntries(BT709_VECTORSCOPE_TARGETS.map((t) => [t.id, t]));
    expect(byId.R.angleDeg).toBeCloseTo(102.91, 1);
    expect(byId.Mg.angleDeg).toBeCloseTo(49.68, 1);
    expect(byId.B.angleDeg).toBeCloseTo(354.76, 1);
    expect(byId.Cy.angleDeg).toBeCloseTo(282.91, 1);
    expect(byId.G.angleDeg).toBeCloseTo(229.68, 1);
    expect(byId.Yl.angleDeg).toBeCloseTo(174.76, 1);

    const red = rgbToBt709YCbCr(1, 0, 0);
    expect(red.cb).toBeCloseTo(-0.114572, 5);
    expect(red.cr).toBeCloseTo(0.5, 5);

    expect(SKIN_TONE_LINE_ANGLE_DEG).toBe(123);
    expect(SKIN_TONE_LINE_VECTOR.u).toBeLessThan(0);
    expect(SKIN_TONE_LINE_VECTOR.v).toBeGreaterThan(0);
    expect((Math.atan2(SKIN_TONE_LINE_VECTOR.v, SKIN_TONE_LINE_VECTOR.u) * 180) / Math.PI).toBeCloseTo(123, 5);
  });

  it("classifies aligned, green-cast (>130 deg), magenta-cast (<116 deg), and non-skin frames", () => {
    // Neutral / blue sky -> no skin tones detected
    const sky = computeVectorscopeData(makeSolidRgba(32, 24, 50, 120, 220), 32, 24);
    expect(sky.skinToneHint.status).toBe("none");
    expect(sky.skinToneHint.message).toBe("No skin tones detected");
    expect(sky.skinToneHint.meanAngleDeg).toBeNull();

    // Natural skin tone right on ~122 deg I-line
    const aligned = computeVectorscopeData(makeSolidRgba(32, 24, 210, 148, 122), 32, 24);
    expect(aligned.skinToneHint.status).toBe("aligned");
    expect(aligned.skinToneHint.message).toBe("Skin tones aligned on I-line");
    expect(aligned.skinToneHint.meanAngleDeg).not.toBeNull();
    expect(Math.abs((aligned.skinToneHint.meanAngleDeg ?? 0) - 123)).toBeLessThanOrEqual(7);
    expect(aligned.skinToneHint.skinCoveragePct).toBeCloseTo(100, 1);

    // Green-shifted skin tone (~142 deg > 130 deg)
    const greenCast = computeVectorscopeData(makeSolidRgba(32, 24, 208, 168, 120), 32, 24);
    expect(greenCast.skinToneHint.status).toBe("green-cast");
    expect(greenCast.skinToneHint.message).toBe("Skin tones lean green — try +Tint");
    expect(greenCast.skinToneHint.meanAngleDeg!).toBeGreaterThan(130);

    // Magenta-shifted skin tone (<116 deg)
    const magentaCast = computeVectorscopeData(makeSolidRgba(32, 24, 212, 134, 144), 32, 24);
    expect(magentaCast.skinToneHint.status).toBe("magenta-cast");
    expect(magentaCast.skinToneHint.message).toBe("Skin tones lean magenta — try -Tint");
    expect(magentaCast.skinToneHint.meanAngleDeg!).toBeLessThan(116);
  });

  it("executes on 160x120 readback frame in < 0.9 ms average with populated 128x128 density grid", () => {
    const frame = makeSolidRgba(160, 120, 210, 148, 122);
    // Warm up JIT
    for (let i = 0; i < 8; i++) computeVectorscopeData(frame, 160, 120);

    const iterations = 25;
    const t0 = performance.now();
    let last = computeVectorscopeData(frame, 160, 120);
    for (let i = 1; i < iterations; i++) {
      last = computeVectorscopeData(frame, 160, 120);
    }
    const avgMs = (performance.now() - t0) / iterations;

    expect(last.gridSize).toBe(VECTORSCOPE_GRID_SIZE);
    expect(last.sampledPixels).toBe(160 * 120);
    expect(last.maxDensity).toBe(160 * 120);
    expect(avgMs).toBeLessThan(0.9);
  });

  it("publishes cached readback frame lazily on histogramChannel with zero extra readbacks", () => {
    const frame = makeSolidRgba(40, 30, 210, 148, 122);
    publishScopeReadbackFrame(frame, 40, 30);

    // Lazy read after mount returns stable cached object
    const snap1 = getCurrentVectorscope();
    const snap2 = getCurrentVectorscope();
    expect(snap1).not.toBeNull();
    expect(snap1).toBe(snap2);
    expect(snap1!.skinToneHint.status).toBe("aligned");

    // Active subscriber receives live updates immediately
    const listener = vi.fn();
    const unsub = subscribeVectorscope(listener);
    publishScopeReadbackFrame(makeSolidRgba(40, 30, 208, 168, 120), 40, 30);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getCurrentVectorscope()?.skinToneHint.status).toBe("green-cast");

    unsub();
    resetHistogramChannel();
    expect(getCurrentVectorscope()).toBeNull();
  });
});

describe("ARCH-071: Perceptual 64-bit dHash & Duplicate/Burst Clustering", () => {
  it("computes exact 64-bit dHash for horizontal ramps and round-trips 16-char lowercase hex", () => {
    const w = 90, h = 80;
    const inc = new Uint8ClampedArray(w * h * 4);
    const dec = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const off = (y * w + x) << 2;
        const vInc = Math.round((x / (w - 1)) * 255);
        const vDec = 255 - vInc;
        inc[off] = inc[off + 1] = inc[off + 2] = vInc; inc[off + 3] = 255;
        dec[off] = dec[off + 1] = dec[off + 2] = vDec; dec[off + 3] = 255;
      }
    }

    const hInc = computeDHash64(inc, w, h);
    const hDec = computeDHash64(dec, w, h);
    expect(dhashToHex(hInc)).toBe("ffffffffffffffff");
    expect(dhashToHex(hDec)).toBe("0000000000000000");
    expect(hexToDHash64(dhashToHex(hInc))).toBe(hInc);
    expect(hammingDistance64(hInc, hDec)).toBe(64);
  });

  it("clusters near-identical copies (<=4) as duplicates, bursts (5..10) as burst, and separates distinct scenes (>=20)", () => {
    const sceneA = makeSyntheticScene(72, 64, "landscape", 0);
    const sceneACopy = makeSyntheticScene(72, 64, "landscape", 3);
    const sceneB = makeSyntheticScene(72, 64, "checker", 0);
    const sceneC = makeSyntheticScene(72, 64, "diagonal", 0);

    const hashA = computeDHash64(sceneA, 72, 64);
    const hashACopy = computeDHash64(sceneACopy, 72, 64);
    const hashB = computeDHash64(sceneB, 72, 64);
    const hashC = computeDHash64(sceneC, 72, 64);

    expect(hammingDistance64(hashA, hashACopy)).toBeLessThanOrEqual(4);
    expect(hammingDistance64(hashA, hashB)).toBeGreaterThanOrEqual(20);
    expect(hammingDistance64(hashB, hashC)).toBeGreaterThanOrEqual(20);

    // Flip 7 bits on hashC to synthesize a rapid-fire burst pair
    const hashCBurst = hashC ^ 0x000000000000007fn;
    expect(hammingDistance64(hashC, hashCBurst)).toBe(7);

    const groups = clusterPhotoDuplicates(
      [
        { photoId: "p-a1", hash: hashA, rating: 3, flag: "none", width: 1200, height: 800 },
        { photoId: "p-a2", hash: hashACopy, rating: 5, flag: "pick", width: 1200, height: 800 },
        { photoId: "p-b1", hash: hashB, rating: 4, flag: "none", width: 1200, height: 800 },
        { photoId: "p-c1", hash: hashC, rating: 2, flag: "none", width: 1200, height: 800 },
        { photoId: "p-c2", hash: hashCBurst, rating: 4, flag: "none", width: 1200, height: 800 },
      ],
      10
    );

    expect(groups).toHaveLength(2);
    expect(groups[0].kind).toBe("duplicate");
    expect(groups[0].bestPhotoId).toBe("p-a2");
    expect(groups[0].photoIds).toContain("p-a1");
    expect(groups[0].similarityPct).toBeGreaterThanOrEqual(94);

    expect(groups[1].kind).toBe("burst");
    expect(groups[1].bestPhotoId).toBe("p-c2");
    expect(groups[1].maxHammingDistance).toBe(7);
    expect(groups[1].similarityPct).toBe(Math.round(((64 - 7) / 64) * 100));
  });

  it("scans Browser catalog Virtual Copies as duplicate groups cleanly", async () => {
    const backend = createBrowserBackend({ storage: null, autoSeed: true });
    const photos = await backend.listPhotos();
    expect(photos.length).toBeGreaterThanOrEqual(2);

    const vc = await backend.createVirtualCopy(photos[0].id, "Edit B");
    const report = await backend.scanCatalogDuplicatesAndIntegrity(10);

    expect(report.scannedCount).toBe(photos.length + 1);
    expect(report.duplicateGroupCount).toBeGreaterThanOrEqual(1);
    expect(report.offlineCount).toBe(0);
    const group = report.groups.find(
      (g) => g.photoIds.includes(photos[0].id) && g.photoIds.includes(vc.id)
    );
    expect(group).toBeDefined();
    expect(group!.kind).toBe("duplicate");
    expect(group!.bestPhotoId).toBe(photos[0].id);
  });
});

describe("ARCH-072: Contact Sheet Renderer & Browser Export", () => {
  it("computes exact 300 DPI and Browser fast-export paper dimensions", () => {
    expect(getContactSheetDimensions("letter", 0)).toEqual({ width: 2550, height: 3300 });
    expect(getContactSheetDimensions("a4", 0)).toEqual({ width: 2480, height: 3508 });
    expect(getContactSheetDimensions("square", 0)).toEqual({ width: 2400, height: 2400 });
    expect(getContactSheetDimensions("uhd4k", 0)).toEqual({ width: 3840, height: 2160 });

    expect(getContactSheetDimensions("letter", 1600)).toEqual({ width: 1236, height: 1600 });
    expect(getContactSheetDimensions("square", 1600)).toEqual({ width: 1600, height: 1600 });
    expect(getContactSheetDimensions("uhd4k", 1600)).toEqual({ width: 1600, height: 900 });
  });

  it("renders light (#f6f5f2) and dark (#181818) archival mats with multi-cell photo pixels", () => {
    const redTile = makeSolidRgba(32, 24, 220, 30, 40);
    const blueTile = makeSolidRgba(32, 24, 30, 90, 230);
    const items = [
      { photoId: "1", fileName: "A.jpg", rating: 5, width: 32, height: 24, rgba: redTile },
      { photoId: "2", fileName: "B.jpg", rating: 4, width: 32, height: 24, rgba: blueTile },
    ];

    const light = renderContactSheetRgba(items, {
      grid: "2x2",
      paper: "square",
      theme: "light",
      showFilenames: true,
      showRatings: true,
    }, 400);
    expect(light.width).toBe(400);
    expect(light.height).toBe(400);
    expect(light.photoCount).toBe(2);
    // Corner pixel matches exact #f6f5f2 mat
    expect([light.rgba[0], light.rgba[1], light.rgba[2]]).toEqual([...CONTACT_SHEET_THEMES.light.bgRgb]);

    const layout = computeContactSheetLayout(400, 400, "2x2", true);
    const c0 = layout.cells[0];
    const c1 = layout.cells[1];
    const mid0 = (((c0.y + Math.floor(c0.imageH / 2)) * 400) + (c0.x + Math.floor(c0.w / 2))) << 2;
    const mid1 = (((c1.y + Math.floor(c1.imageH / 2)) * 400) + (c1.x + Math.floor(c1.w / 2))) << 2;
    expect(light.rgba[mid0]).toBe(220);
    expect(light.rgba[mid1 + 2]).toBe(230);

    const dark = renderContactSheetRgba(items, {
      grid: "3x3",
      paper: "letter",
      theme: "dark",
    }, 400);
    expect([dark.rgba[0], dark.rgba[1], dark.rgba[2]]).toEqual([...CONTACT_SHEET_THEMES.dark.bgRgb]);
  });

  it("exports a Browser Contact Sheet via BackendService cleanly", async () => {
    const backend = createBrowserBackend({ storage: null, autoSeed: true });
    const photos = await backend.listPhotos();
    const res = await backend.exportContactSheet({
      photoIds: photos.slice(0, 4).map((p) => p.id),
      grid: "2x2",
      paper: "square",
      theme: "dark",
      title: "Client Proof",
      showFilenames: true,
      showRatings: true,
      format: "jpeg",
      quality: 90,
    });
    expect(res.width).toBe(1600);
    expect(res.height).toBe(1600);
    expect(res.photoCount).toBe(4);
    expect(res.fileSize).toBeGreaterThan(0);
    expect(res.format).toBe("jpeg");
  });
});

describe("ARCH-073: Modular Shader Assembly Integrity", () => {
  it("assembles complete Pass 1 and Pass 2 GLSL shaders from extracted helpers", () => {
    const p1 = buildColorPassFragmentShaderSource(true);
    expect(p1).toContain("#define ENABLE_SPOTS 1");
    expect(p1).toContain("vec3 applyHsl(vec3 rgb)");
    expect(p1).toContain("vec3 applyCameraProfile(vec3 rgb, int profile)");
    expect(p1).toContain("vec3 samplePostCrop(vec2 pcUv, bool hasLens)");

    const p2 = buildSpatialDisplayPassFragmentShaderSource({
      enableNightDenoise: true,
      enableMasks: true,
      enableBrushMask: true,
      enableSoftProof: true,
      enableDcpDehaze: true,
      enable3dLut: true,
    });
    expect(p2).toContain("#define ENABLE_NIGHT_DENOISE 1");
    expect(p2).toContain("float evalMaskAlpha(");
    expect(p2).toContain("float computeStarEdgeProtect(");
    expect(p2).toContain("float hashGrainCoord(");
    expect(p2).toContain("u_nrNightMode == 1");
  });
});
