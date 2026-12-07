// @vitest-environment jsdom
import React from "react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import {
  assessPhotoQualityTs,
  scoreGroupQualityTs,
  sortAndAnnotateDuplicateGroupTs,
} from "../photoQualityScore";
import {
  QUALITY_ANALYSIS_MAX_EDGE,
  clearPhotoQualityAssessmentCache,
  useActivePhotoQualityAssessment,
} from "../../components/useActivePhotoQualityAssessment";
import * as browserExport from "../../services/backend/browserExport";
import { DEFAULT_EDIT_SETTINGS, type PhotoRecord } from "../../types/darkknight";
import type { DuplicateGroup, DuplicatePhotoAssessment } from "../../types/ipc";
import type { BackendService } from "../../services/backend/types";

function makePhoto(overrides: Partial<PhotoRecord> = {}): PhotoRecord {
  return {
    id: "p-1",
    fileName: "IMG_0001.JPG",
    filePath: "browser://p-1",
    folderPath: "browser://",
    width: 6000,
    height: 4000,
    fileSize: 8_000_000,
    format: "JPEG",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    keywords: [],
    capturedAt: "2026-10-01T10:00:00Z",
    importedAt: "2026-10-01T10:01:00Z",
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    stackId: null,
    edits: { ...DEFAULT_EDIT_SETTINGS },
    exif: {
      cameraMake: "Canon",
      cameraModel: "Canon EOS R6 Mark II",
      lens: "RF 85mm F1.4",
      focalLength: 85,
      aperture: 1.4,
      shutterSpeed: "1/250s",
      iso: 200,
    },
    ...overrides,
  };
}

function makeRgbaFromLuma(
  w: number,
  h: number,
  fn: (x: number, y: number) => [number, number, number]
): { rgba: Uint8ClampedArray; width: number; height: number } {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = fn(x, y);
      const o = (y * w + x) * 4;
      rgba[o] = Math.max(0, Math.min(255, Math.round(r)));
      rgba[o + 1] = Math.max(0, Math.min(255, Math.round(g)));
      rgba[o + 2] = Math.max(0, Math.min(255, Math.round(b)));
      rgba[o + 3] = 255;
    }
  }
  return { rgba, width: w, height: h };
}

function gaussianBlurRgba(
  src: { rgba: Uint8ClampedArray; width: number; height: number },
  sigma: number
): { rgba: Uint8ClampedArray; width: number; height: number } {
  const { rgba, width: w, height: h } = src;
  const radius = Math.max(1, Math.ceil(sigma * 3));
  const kernel: number[] = [];
  let sum = 0;
  for (let k = -radius; k <= radius; k++) {
    const v = Math.exp(-(k * k) / (2 * sigma * sigma));
    kernel.push(v);
    sum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;

  const tmp = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = -radius; k <= radius; k++) {
        const sx = Math.max(0, Math.min(w - 1, x + k));
        const o = (y * w + sx) * 4;
        const wt = kernel[k + radius];
        r += rgba[o] * wt;
        g += rgba[o + 1] * wt;
        b += rgba[o + 2] * wt;
      }
      const d = (y * w + x) * 3;
      tmp[d] = r;
      tmp[d + 1] = g;
      tmp[d + 2] = b;
    }
  }

  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = -radius; k <= radius; k++) {
        const sy = Math.max(0, Math.min(h - 1, y + k));
        const d = (sy * w + x) * 3;
        const wt = kernel[k + radius];
        r += tmp[d] * wt;
        g += tmp[d + 1] * wt;
        b += tmp[d + 2] * wt;
      }
      const o = (y * w + x) * 4;
      out[o] = Math.max(0, Math.min(255, Math.round(r)));
      out[o + 1] = Math.max(0, Math.min(255, Math.round(g)));
      out[o + 2] = Math.max(0, Math.min(255, Math.round(b)));
      out[o + 3] = 255;
    }
  }
  return { rgba: out, width: w, height: h };
}

function motionBlur1dRgba(
  src: { rgba: Uint8ClampedArray; width: number; height: number },
  dx: number,
  dy: number,
  length: number
): { rgba: Uint8ClampedArray; width: number; height: number } {
  const { rgba, width: w, height: h } = src;
  const out = new Uint8ClampedArray(w * h * 4);
  const half = Math.floor(length / 2);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let cnt = 0;
      for (let k = -half; k <= half; k++) {
        const sx = Math.max(0, Math.min(w - 1, x + k * dx));
        const sy = Math.max(0, Math.min(h - 1, y + k * dy));
        const o = (sy * w + sx) * 4;
        r += rgba[o];
        g += rgba[o + 1];
        b += rgba[o + 2];
        cnt++;
      }
      const o = (y * w + x) * 4;
      out[o] = Math.round(r / cnt);
      out[o + 1] = Math.round(g / cnt);
      out[o + 2] = Math.round(b / cnt);
      out[o + 3] = 255;
    }
  }
  return { rgba: out, width: w, height: h };
}

/** Crisp isotropic 2D textured scene (circles, diagonal stripes, and crisp dots) for sharp / blur / motion-blur tests. */
function makeSharp2dTexture(w = 128, h = 128) {
  return makeRgbaFromLuma(w, h, (x, y) => {
    // Tiled crisp circles + micro-dots inside 16x16 cells -> strong isotropic edges along 0°, 45°, 90°, 135°
    const lx = (x % 16) - 7.5;
    const ly = (y % 16) - 7.5;
    const dist = Math.hypot(lx, ly);
    const cellParity = (Math.floor(x / 16) + Math.floor(y / 16)) % 2 === 0;
    const v =
      dist < 2.2
        ? 230
        : dist < 5.2
          ? cellParity
            ? 45
            : 195
          : cellParity
            ? 165
            : 80;
    return [v, v - 4, v - 8];
  });
}

/** Shallow-DOF f/1.4 portrait: 75% smooth bokeh background + 25% razor-sharp center subject. */
function makeShallowDofBokehPortrait(w = 128, h = 128) {
  const x0 = Math.floor(w * 0.25);
  const x1 = Math.floor(w * 0.75);
  const y0 = Math.floor(h * 0.25);
  const y1 = Math.floor(h * 0.75);

  // Soft out-of-focus bokeh circles in background
  const rawBg = makeRgbaFromLuma(w, h, (x, y) => {
    const cx1 = Math.hypot(x - w * 0.14, y - h * 0.18);
    const cx2 = Math.hypot(x - w * 0.86, y - h * 0.80);
    const cx3 = Math.hypot(x - w * 0.82, y - h * 0.20);
    const orb = cx1 < 14 || cx2 < 16 || cx3 < 12;
    return orb ? [190, 175, 150] : [90, 105, 115];
  });
  const blurredBg = gaussianBlurRgba(rawBg, 5.5);

  const rgba = new Uint8ClampedArray(blurredBg.rgba);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      // Crisp subject detail (high-contrast features/edges)
      const inFeature = (Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0;
      const v = inFeature ? 205 : 60;
      const o = (y * w + x) * 4;
      rgba[o] = v;
      rgba[o + 1] = v - 10;
      rgba[o + 2] = v - 20;
      rgba[o + 3] = 255;
    }
  }
  return { rgba, width: w, height: h };
}

/** Deterministic PRNG for reproducible high-ISO grain tests. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("v0.78.2 Quality Tags & Best Pick Accuracy", () => {
  beforeEach(() => {
    clearPhotoQualityAssessmentCache();
    vi.restoreAllMocks();
  });

  it("1. Shallow-DOF bokeh portrait (75% smooth bokeh + 25% sharp subject) scores high sharpness and is NOT flagged Blurry", () => {
    const portrait = makePhoto({
      id: "bokeh-portrait",
      exif: { ...makePhoto().exif, aperture: 1.4, shutterSpeed: "1/500s", iso: 100 },
    });
    const decoded = makeShallowDofBokehPortrait(128, 128);
    const assessment = assessPhotoQualityTs(portrait, decoded);

    expect(assessment.sharpnessScore).toBeGreaterThanOrEqual(68);
    expect(assessment.focusVerdict).toBe("sharp");
    expect(assessment.tags.some((t) => t.id === "blurry")).toBe(false);
    expect(assessment.tags.some((t) => t.id === "motion_blur")).toBe(false);
  });

  it("2. Globally out-of-focus / Gaussian-blurred frame IS flagged Blurry (danger) and scores far below sharp frame (including noisy blurry frame)", () => {
    const sharpTex = makeSharp2dTexture(128, 128);
    const blurredTex = gaussianBlurRgba(sharpTex, 3.2);
    const photo = makePhoto({ id: "oof-frame", exif: { ...makePhoto().exif, iso: 200 } });

    const sharpAssessment = assessPhotoQualityTs(photo, sharpTex);
    const blurAssessment = assessPhotoQualityTs(photo, blurredTex);

    expect(sharpAssessment.sharpnessScore).toBeGreaterThanOrEqual(68);
    expect(sharpAssessment.tags.some((t) => t.id === "blurry")).toBe(false);

    expect(blurAssessment.sharpnessScore).toBeLessThan(28);
    expect(blurAssessment.sharpnessScore).toBeLessThan(sharpAssessment.sharpnessScore - 40);
    expect(blurAssessment.focusVerdict).toBe("blurry");
    const blurryTag = blurAssessment.tags.find((t) => t.id === "blurry");
    expect(blurryTag).toBeTruthy();
    expect(blurryTag?.severity).toBe("danger");

    // High-ISO grainy blurry photo: Immerkaer noise floor prevents grain from masquerading as sharpness
    const rng = mulberry32(42);
    const noisyBlurRgba = new Uint8ClampedArray(blurredTex.rgba);
    for (let i = 0; i < blurredTex.width * blurredTex.height; i++) {
      // Zero-mean approximate Gaussian grain (sigma ~ 18/255)
      const g1 = (rng() + rng() + rng() - 1.5) * 32;
      const g2 = (rng() + rng() + rng() - 1.5) * 32;
      const g3 = (rng() + rng() + rng() - 1.5) * 32;
      const o = i * 4;
      noisyBlurRgba[o] = Math.max(0, Math.min(255, Math.round(noisyBlurRgba[o] + g1)));
      noisyBlurRgba[o + 1] = Math.max(0, Math.min(255, Math.round(noisyBlurRgba[o + 1] + g2)));
      noisyBlurRgba[o + 2] = Math.max(0, Math.min(255, Math.round(noisyBlurRgba[o + 2] + g3)));
    }
    const noisyBlurPhoto = makePhoto({
      id: "grainy-blur",
      exif: { ...makePhoto().exif, iso: 6400 },
    });
    const noisyBlurAssessment = assessPhotoQualityTs(noisyBlurPhoto, {
      rgba: noisyBlurRgba,
      width: blurredTex.width,
      height: blurredTex.height,
    });
    expect(noisyBlurAssessment.sharpnessScore).toBeLessThan(30);
    expect(noisyBlurAssessment.focusVerdict).toBe("blurry");
    expect(noisyBlurAssessment.sharpnessScore).toBeLessThan(sharpAssessment.sharpnessScore - 40);
  });

  it("3. Sharp crisp horizontal horizon / architecture (with smooth sky gradient) is NOT falsely flagged Motion Blur", () => {
    const horizon = makeRgbaFromLuma(128, 128, (x, y) => {
      // Smooth sky with subtle horizontal sunset glow on top, crisp dark horizon + horizontal architecture below
      if (y < 64) {
        const glow = (x / 128) * 28;
        return [120 + glow, 155 + glow * 0.7, 210];
      }
      if (y === 64 || y === 65) return [22, 30, 42];
      const band = Math.floor((y - 66) / 14) % 2 === 0 ? 55 : 95;
      return [band, band + 6, band + 14];
    });
    const photo = makePhoto({
      id: "horizon-1",
      exif: { ...makePhoto().exif, shutterSpeed: "1/60s", iso: 100 },
    });
    const assessment = assessPhotoQualityTs(photo, horizon);

    expect(assessment.tags.some((t) => t.id === "motion_blur")).toBe(false);
    expect(assessment.focusVerdict).not.toBe("motionBlurred");
    expect(assessment.motionBlurScore).toBeLessThan(35);
  });

  it("4. Genuine horizontal AND 45-degree diagonal motion blur IS flagged at 1/15s, and suppressed at fast shutter 1/1000s", () => {
    const sharpTex = makeSharp2dTexture(128, 128);
    const horizMotion = motionBlur1dRgba(sharpTex, 1, 0, 11);
    const diag45Motion = motionBlur1dRgba(sharpTex, 1, 1, 11);

    const slowPhoto = makePhoto({
      id: "motion-slow",
      exif: { ...makePhoto().exif, shutterSpeed: "1/15s", iso: 200 },
    });
    const fastPhoto = makePhoto({
      id: "motion-fast",
      exif: { ...makePhoto().exif, shutterSpeed: "1/1000s", iso: 200 },
    });

    const slowHoriz = assessPhotoQualityTs(slowPhoto, horizMotion);
    expect(slowHoriz.focusVerdict).toBe("motionBlurred");
    expect(slowHoriz.tags.some((t) => t.id === "motion_blur" && t.severity === "danger")).toBe(true);

    const slowDiag = assessPhotoQualityTs(slowPhoto, diag45Motion);
    expect(slowDiag.focusVerdict).toBe("motionBlurred");
    expect(slowDiag.tags.some((t) => t.id === "motion_blur" && t.severity === "danger")).toBe(true);

    // Same frames at fast shutter 1/1000s must suppress false Motion Blur
    const fastHoriz = assessPhotoQualityTs(fastPhoto, horizMotion);
    expect(fastHoriz.tags.some((t) => t.id === "motion_blur")).toBe(false);
    expect(fastHoriz.focusVerdict).not.toBe("motionBlurred");

    const fastDiag = assessPhotoQualityTs(fastPhoto, diag45Motion);
    expect(fastDiag.tags.some((t) => t.id === "motion_blur")).toBe(false);
    expect(fastDiag.focusVerdict).not.toBe("motionBlurred");
  });

  it("5. High ISO tag threshold is 6400 (ISO 3200 silent, ISO 6400+ fires) and Crushed Shadows / Underexposed stay unified", () => {
    const tex = makeSharp2dTexture(64, 64);

    const iso3200 = makePhoto({ id: "iso-3200", exif: { ...makePhoto().exif, iso: 3200 } });
    const a3200 = assessPhotoQualityTs(iso3200, tex);
    expect(a3200.tags.some((t) => t.id === "high_iso")).toBe(false);

    const iso6400 = makePhoto({ id: "iso-6400", exif: { ...makePhoto().exif, iso: 6400 } });
    const a6400 = assessPhotoQualityTs(iso6400, tex);
    expect(a6400.tags.some((t) => t.id === "high_iso" && t.label === "High ISO 6400")).toBe(true);

    const iso12800 = makePhoto({ id: "iso-12800", exif: { ...makePhoto().exif, iso: 12800 } });
    const a12800 = assessPhotoQualityTs(iso12800, null);
    expect(a12800.tags.some((t) => t.id === "high_iso" && t.label === "High ISO 12800")).toBe(true);

    // Small intentional dark backdrop (39% dark outer border, well-lit center subject): NOT underexposed
    const lowKeyPortrait = makeRgbaFromLuma(64, 64, (x, y) => {
      const inCenter = x >= 7 && x < 57 && y >= 7 && y < 57;
      return inCenter ? [150, 140, 130] : [2, 2, 2];
    });
    const aLowKey = assessPhotoQualityTs(makePhoto({ id: "low-key" }), lowKeyPortrait);
    expect(aLowKey.exposureVerdict).toBe("wellExposed");
    expect(aLowKey.tags.some((t) => t.id === "crushed_shadows")).toBe(false);

    // Truly crushed / underexposed frame: BOTH exposureVerdict and crushed_shadows tag fire in lockstep
    const crushedFrame = makeRgbaFromLuma(64, 64, (x, y) => (x < 48 && y < 48 ? [2, 2, 2] : [90, 90, 90]));
    const aCrushed = assessPhotoQualityTs(makePhoto({ id: "crushed" }), crushedFrame);
    expect(aCrushed.exposureVerdict).toBe("underexposed");
    expect(aCrushed.tags.some((t) => t.id === "crushed_shadows")).toBe(true);
  });

  it("6. scoreGroupQualityTs: decoded bokeh portrait beats undecoded sibling; unsharpened RAW gets +16 parity vs oversharpened JPEG", () => {
    // 6a: Decoded bokeh portrait vs undecoded (pixels: null) high-MP 5-star sibling
    const decodedPortrait = makePhoto({
      id: "decoded-bokeh",
      fileName: "IMG_0100.JPG",
      width: 4000,
      height: 3000,
      rating: 0,
    });
    const undecodedSibling = makePhoto({
      id: "undecoded-sibling",
      fileName: "IMG_0101.CR3",
      format: "CR3",
      width: 8192,
      height: 5464,
      rating: 5,
    });

    const aDecoded = assessPhotoQualityTs(decodedPortrait, makeShallowDofBokehPortrait(128, 128));
    const aUndecoded = assessPhotoQualityTs(undecodedSibling, null);

    // Undecoded fallback must NOT fabricate high 66..95 sharpness
    expect(aUndecoded.sharpnessScore).toBeLessThan(40);
    expect(aUndecoded.focusVerdict).toBe("unscoreable");
    expect(aDecoded.qualityScore).toBeGreaterThan(aUndecoded.qualityScore);

    const group1: DuplicateGroup = {
      id: "grp-bokeh-vs-null",
      kind: "burst",
      photoIds: [undecodedSibling.id, decodedPortrait.id],
      bestPhotoId: undecodedSibling.id,
      similarityPct: 95,
      maxHammingDistance: 3,
    };
    const ranked1 = scoreGroupQualityTs(
      group1,
      new Map([
        [decodedPortrait.id, decodedPortrait],
        [undecodedSibling.id, undecodedSibling],
      ]),
      new Map([
        [decodedPortrait.id, aDecoded],
        [undecodedSibling.id, aUndecoded],
      ])
    );
    expect(ranked1.bestPhotoId).toBe(decodedPortrait.id);
    expect(ranked1.photoIds[0]).toBe(decodedPortrait.id);

    // 6b: Unsharpened RAW (.CR3) vs camera-sharpened JPEG (+12 raw sharpness higher) in same burst group
    const rawPhoto = makePhoto({
      id: "raw-master",
      fileName: "IMG_2000.CR3",
      format: "CR3",
    });
    const jpegPhoto = makePhoto({
      id: "jpg-pair",
      fileName: "IMG_2000.JPG",
      format: "JPEG",
    });
    const softJpeg = makePhoto({
      id: "jpg-soft",
      fileName: "IMG_2001.JPG",
      format: "JPEG",
    });

    const aRaw: DuplicatePhotoAssessment = {
      photoId: rawPhoto.id,
      qualityScore: 84,
      sharpnessScore: 68, // Unsharpened RAW -> +16 parity => effective 84
      exposureScore: 95,
      noiseScore: 96,
      motionBlurScore: 4,
      blownHighlightsPct: 0,
      crushedShadowsPct: 0,
      focusVerdict: "sharp",
      exposureVerdict: "wellExposed",
      isRaw: true,
      sensorVerified: false,
      relativeNote: null,
      tags: [],
    };
    const aJpeg: DuplicatePhotoAssessment = {
      photoId: jpegPhoto.id,
      qualityScore: 89,
      sharpnessScore: 80, // Camera-sharpened JPEG (12pts higher raw score than RAW, within +16 compensation)
      exposureScore: 95,
      noiseScore: 96,
      motionBlurScore: 4,
      blownHighlightsPct: 0,
      crushedShadowsPct: 0,
      focusVerdict: "sharp",
      exposureVerdict: "wellExposed",
      isRaw: false,
      sensorVerified: false,
      relativeNote: null,
      tags: [],
    };
    const aSoft: DuplicatePhotoAssessment = {
      ...aJpeg,
      photoId: softJpeg.id,
      qualityScore: 72,
      sharpnessScore: 54,
      focusVerdict: "acceptable",
    };

    const group2: DuplicateGroup = {
      id: "grp-raw-jpeg",
      kind: "duplicate",
      photoIds: [jpegPhoto.id, softJpeg.id, rawPhoto.id],
      bestPhotoId: jpegPhoto.id,
      similarityPct: 98,
      maxHammingDistance: 1,
    };
    const ranked2 = sortAndAnnotateDuplicateGroupTs(
      group2,
      new Map([
        [rawPhoto.id, rawPhoto],
        [jpegPhoto.id, jpegPhoto],
        [softJpeg.id, softJpeg],
      ]),
      new Map([
        [rawPhoto.id, aRaw],
        [jpegPhoto.id, aJpeg],
        [softJpeg.id, aSoft],
      ])
    );

    expect(ranked2.bestPhotoId).toBe(rawPhoto.id);
    expect(ranked2.photoIds[0]).toBe(rawPhoto.id);
    const rawResult = ranked2.assessments?.find((a) => a.photoId === rawPhoto.id);
    expect(rawResult?.tags.some((t) => t.id === "raw_master")).toBe(true);
    // Relative Softer drop computed strictly against #1 Best's effective sharpness (84 - 54 = -30)
    const softResult = ranked2.assessments?.find((a) => a.photoId === softJpeg.id);
    expect(softResult?.tags.some((t) => t.id === "softer")).toBe(true);
    expect(softResult?.relativeNote).toBe("-30 softer than Best");
  });

  it("7. useActivePhotoQualityAssessment analyzes at 512px, prefers preview over thumb, and invalidates on dk-wasm-preview-ready", async () => {
    expect(QUALITY_ANALYSIS_MAX_EDGE).toBe(512);

    const blurredThumb = gaussianBlurRgba(makeSharp2dTexture(64, 64), 3.2);
    const sharpPreview = makeSharp2dTexture(64, 64);

    const decodeSpy = vi
      .spyOn(browserExport, "decodeDataUrlToSmallRgba")
      .mockImplementation(async (url) => {
        if (url === "data:image/jpeg;base64,WASM_PREVIEW") return sharpPreview;
        return blurredThumb;
      });

    const photo = makePhoto({ id: "wasm-cr3", fileName: "IMG_9001.CR3", format: "CR3" });
    let previewUrl: string | undefined = undefined;
    const previewListeners = new Set<() => void>();

    const mockCache = {
      getThumbnail: () => ({ dataUrl: "data:image/jpeg;base64,EMBEDDED_THUMB" }),
      getPreview: () => (previewUrl ? { dataUrl: previewUrl } : undefined),
      subscribePreview: (_id: string, fn: () => void) => {
        previewListeners.add(fn);
        return () => previewListeners.delete(fn);
      },
    };
    const mockBackend = {
      getPhotoThumbnail: vi.fn(async () => ({ dataUrl: "data:image/jpeg;base64,EMBEDDED_THUMB" })),
    } as unknown as BackendService;

    const Harness: React.FC = () => {
      const assessed = useActivePhotoQualityAssessment({
        activePhoto: photo,
        baseAssessment: null,
        hasPixelScanAssessment: false,
        backend: mockBackend,
        cache: mockCache,
      });
      return React.createElement(
        "div",
        { "data-testid": "verdict" },
        assessed ? `${assessed.focusVerdict}:${assessed.sharpnessScore}` : "pending"
      );
    };

    render(React.createElement(Harness));

    // Initial assessment decodes thumbnail at max-edge 512 -> blurry
    await waitFor(() => {
      expect(screen.getByTestId("verdict").textContent).toMatch(/^blurry:/);
    });
    expect(decodeSpy).toHaveBeenCalledWith("data:image/jpeg;base64,EMBEDDED_THUMB", 512);

    // Upgrade to full WASM RAW preview -> invalidates stale thumbnail score and re-scores at 512px
    act(() => {
      previewUrl = "data:image/jpeg;base64,WASM_PREVIEW";
      window.dispatchEvent(
        new CustomEvent("dk-wasm-preview-ready", {
          detail: { photoId: photo.id, dataUrl: previewUrl },
        })
      );
    });

    await waitFor(() => {
      expect(screen.getByTestId("verdict").textContent).toMatch(/^sharp:/);
    });
    expect(decodeSpy).toHaveBeenCalledWith("data:image/jpeg;base64,WASM_PREVIEW", 512);
  });

  it("8. Crisp coastal seascape with horizontal wave ripples, seafoam curves & sea stacks (DK_003_Pacific_Dusk style at 1/60s) produces ZERO Motion Blur / Blurry tags", () => {
    // Render at 2x (1024x682) then 2x2 area-downscale to 512x341 to faithfully mimic
    // canvas anti-aliasing + high-quality downscaling of DK_003_Pacific_Dusk.jpg
    const w0 = 1024;
    const h0 = 682;
    const rgba0 = new Uint8ClampedArray(w0 * h0 * 4);
    const horizon = Math.round(h0 * 0.56);
    const sunX = w0 * 0.42;

    for (let y = 0; y < h0; y++) {
      for (let x = 0; x < w0; x++) {
        let r: number;
        let g: number;
        let b: number;
        if (y < horizon) {
          const t = y / horizon;
          r = 28 + 227 * t;
          g = 45 + 182 * t;
          b = 82 + 81 * t;
        } else {
          const t = (y - horizon) / (h0 - horizon);
          r = 117 - 104 * t;
          g = 82 - 51 * t;
          b = 100 - 54 * t;
        }
        const dSun = Math.hypot(x - sunX, y - horizon) / (w0 * 0.36);
        if (dSun < 1) {
          const a = Math.pow(1 - dSun, 2) * 0.85;
          r = r * (1 - a) + 255 * a;
          g = g * (1 - a) + 235 * a;
          b = b * (1 - a) + 185 * a;
        }
        const o = (y * w0 + x) * 4;
        rgba0[o] = Math.min(255, Math.round(r));
        rgba0[o + 1] = Math.min(255, Math.round(g));
        rgba0[o + 2] = Math.min(255, Math.round(b));
        rgba0[o + 3] = 255;
      }
    }

    // 60 crisp horizontal sun-reflection wave ripples
    const rng = mulberry32(303);
    for (let i = 0; i < 60; i++) {
      const t = i / 60;
      const y0 = Math.round(horizon + t * (h0 - horizon));
      const bw = w0 * (0.05 + t * 0.22) * (0.6 + rng() * 0.6);
      const a = 0.5 * (1 - t * 0.65);
      for (let dy = 0; dy < 3; dy++) {
        const yy = Math.min(h0 - 1, y0 + dy);
        for (let x = Math.max(0, Math.round(sunX - bw / 2)); x < Math.min(w0, Math.round(sunX + bw / 2)); x++) {
          const o = (yy * w0 + x) * 4;
          rgba0[o] = Math.round(rgba0[o] * (1 - a) + 255 * a);
          rgba0[o + 1] = Math.round(rgba0[o + 1] * (1 - a) + 210 * a);
          rgba0[o + 2] = Math.round(rgba0[o + 2] * (1 - a) + 140 * a);
        }
      }
    }

    // 5 horizontal sinusoidal seafoam shore curves
    for (let i = 0; i < 5; i++) {
      const wy = h0 * (0.76 + i * 0.05);
      for (let x = 0; x < w0; x++) {
        const yy = Math.round(wy + Math.sin(x * 0.015 + i * 1.4) * h0 * 0.012);
        for (let dy = 0; dy < 3; dy++) {
          const y2 = Math.max(0, Math.min(h0 - 1, yy + dy));
          const o = (y2 * w0 + x) * 4;
          rgba0[o] = Math.round(rgba0[o] * 0.58 + 230 * 0.42);
          rgba0[o + 1] = Math.round(rgba0[o + 1] * 0.58 + 244 * 0.42);
          rgba0[o + 2] = Math.round(rgba0[o + 2] * 0.58 + 248 * 0.42);
        }
      }
    }

    // Silhouetted sea stacks on right
    for (let y = Math.round(horizon - h0 * 0.22); y < Math.round(horizon + h0 * 0.24); y++) {
      for (let x = Math.round(w0 * 0.72); x < w0; x++) {
        const s1 =
          x >= w0 * 0.72 &&
          x <= w0 * 0.87 &&
          y <= horizon + h0 * 0.12 &&
          y >= horizon - h0 * 0.14 + Math.abs(x - w0 * 0.79) * 1.4;
        const s2 =
          x >= w0 * 0.85 &&
          y <= horizon + h0 * 0.24 &&
          y >= horizon - h0 * 0.22 + Math.abs(x - w0 * 0.92) * 1.8;
        if (s1 || s2) {
          const o = (y * w0 + x) * 4;
          rgba0[o] = 22;
          rgba0[o + 1] = 27;
          rgba0[o + 2] = 38;
        }
      }
    }

    // 2x2 area downscale to 512x341
    const w = 512;
    const h = 341;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const o = ((y * 2 + dy) * w0 + (x * 2 + dx)) * 4;
            r += rgba0[o];
            g += rgba0[o + 1];
            b += rgba0[o + 2];
          }
        }
        const o = (y * w + x) * 4;
        rgba[o] = Math.round(r / 4);
        rgba[o + 1] = Math.round(g / 4);
        rgba[o + 2] = Math.round(b / 4);
        rgba[o + 3] = 255;
      }
    }

    const coastalPhoto = makePhoto({
      id: "dk-003-pacific-dusk",
      fileName: "DK_003_Pacific_Dusk.jpg",
      exif: { ...makePhoto().exif, shutterSpeed: "1/60s", iso: 200 },
    });

    const assessment = assessPhotoQualityTs(coastalPhoto, { rgba, width: w, height: h });
    expect(assessment.tags.some((t) => t.id === "motion_blur")).toBe(false);
    expect(assessment.tags.some((t) => t.id === "blurry")).toBe(false);
    expect(assessment.focusVerdict).not.toBe("motionBlurred");
    expect(assessment.focusVerdict).not.toBe("blurry");
    expect(assessment.motionBlurScore).toBeLessThan(35);
    expect(assessment.sharpnessScore).toBeGreaterThanOrEqual(68);

    // Also verify after mild 3x3 cross softening (mimicking Chromium JPEG/canvas antialiasing)
    const softened = new Uint8ClampedArray(rgba);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        for (let c = 0; c < 3; c++) {
          softened[(y * w + x) * 4 + c] = Math.round(
            (rgba[((y - 1) * w + x) * 4 + c] +
              rgba[((y + 1) * w + x) * 4 + c] +
              rgba[(y * w + x - 1) * 4 + c] +
              rgba[(y * w + x + 1) * 4 + c] +
              4 * rgba[(y * w + x) * 4 + c]) /
              8
          );
        }
      }
    }
    const softAssessment = assessPhotoQualityTs(coastalPhoto, { rgba: softened, width: w, height: h });
    expect(softAssessment.tags.some((t) => t.id === "motion_blur")).toBe(false);
    expect(softAssessment.tags.some((t) => t.id === "blurry")).toBe(false);
    expect(softAssessment.focusVerdict).not.toBe("motionBlurred");
    expect(softAssessment.motionBlurScore).toBeLessThan(65);
  });
});
