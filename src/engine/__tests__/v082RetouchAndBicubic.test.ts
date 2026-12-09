import { describe, expect, it } from "vitest";
import { DEFAULT_EDIT_SETTINGS, EditSettings, SpotRemoval } from "../../types/darkknight";
import { clampSpotRemoval } from "../../types/editsCurveSpot";
import {
  applyFullPipelineToRgba,
  getOutputDimensions,
  getStraightenScale,
  mapOutputUvToSourceUv,
} from "../colorPipeline";
import { sampleCatmullRomRgba } from "../pipeline/geometry";
import { applyContentAwareFillRgba } from "../retouchFill";
import {
  applyFreeformSpotBrushRgba,
  applySpotsToImageBuffer,
} from "../spotHealMath";
import {
  MAX_RETOUCH_ROI_PIXELS,
  applyDownscaledRoiMaskAlpha,
  applyLocalRoiRemoveSpotsToRgba,
  buildRetouchSpotKey,
  computeRemoveSpotRoiPx,
  isPrebakedRetouchSpot,
  mapSpotToSourceUvSpace,
} from "../webglRetouchCache";
import { buildColorPassFragmentShaderSource } from "../shaders/colorPass.frag";

/**
 * Generates a clean diagonal brightness + color gradient where moving toward (+u, +v)
 * becomes noticeably brighter and cooler (replicating Critic #4's exact gradient benchmark).
 */
function buildDiagonalGradientRgba(w: number, h: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const v = y / Math.max(h - 1, 1);
    for (let x = 0; x < w; x++) {
      const u = x / Math.max(w - 1, 1);
      const i = (y * w + x) * 4;
      // Diagonal warm-to-cool & dark-to-bright linear gradient
      buf[i] = Math.round(90 + 60 * u + 36 * v);     // R: 90..186
      buf[i + 1] = Math.round(95 + 88 * u + 52 * v); // G: 95..235
      buf[i + 2] = Math.round(85 + 122 * u + 74 * v); // B: 85..281 (clamped inside test region)
      buf[i + 3] = 255;
    }
  }
  return buf;
}

describe("Sprint 2 (v0.82.0): Zero-Seam Poisson Heal, Freeform Brush, Multi-Scale Remove & Catmull-Rom Bicubic", () => {
  describe("1. Exact 16-Tap Analytic Poisson Kernel Circular Heal (Zero Stamped Disc)", () => {
    it("heals a dark [20,20,25] blemish on a diagonal gradient from a far brighter/cooler donor with MAE < 2.0 LSB and MaxErr < 5 LSB", () => {
      const w = 256;
      const h = 256;
      const clean = buildDiagonalGradientRgba(w, h);
      const blemished = new Uint8ClampedArray(clean);

      // Paint a dark [20,20,25] circular blemish at (0.35, 0.35), radius ~12px
      const tx = 0.35;
      const ty = 0.35;
      const sx = 0.65;
      const sy = 0.60;
      const blemishR = 11;
      const cx = Math.round(tx * (w - 1));
      const cy = Math.round(ty * (h - 1));

      // Verify donor is dramatically brighter & cooler: src - tgt ~= [+24, +35, +49]
      const tIdx = (cy * w + cx) * 4;
      const sIdx = (Math.round(sy * (h - 1)) * w + Math.round(sx * (w - 1))) * 4;
      expect(clean[sIdx] - clean[tIdx]).toBeGreaterThanOrEqual(22);
      expect(clean[sIdx + 1] - clean[tIdx + 1]).toBeGreaterThanOrEqual(32);
      expect(clean[sIdx + 2] - clean[tIdx + 2]).toBeGreaterThanOrEqual(45);

      for (let y = cy - blemishR; y <= cy + blemishR; y++) {
        for (let x = cx - blemishR; x <= cx + blemishR; x++) {
          if ((x - cx) ** 2 + (y - cy) ** 2 <= blemishR * blemishR) {
            const idx = (y * w + x) * 4;
            blemished[idx] = 20;
            blemished[idx + 1] = 20;
            blemished[idx + 2] = 25;
          }
        }
      }

      const spot: SpotRemoval = clampSpotRemoval({
        id: "heal-grad",
        mode: "heal",
        targetX: tx,
        targetY: ty,
        sourceX: sx,
        sourceY: sy,
        radius: 16 / h, // slightly larger than 11px blemish so rim at 1.04*R sits on clean gradient
        feather: 25,
        opacity: 100,
      });

      const healed = applySpotsToImageBuffer(blemished, w, h, [spot]);

      let absErrSum = 0;
      let maxErr = 0;
      let count = 0;
      for (let y = cy - 15; y <= cy + 15; y++) {
        for (let x = cx - 15; x <= cx + 15; x++) {
          if ((x - cx) ** 2 + (y - cy) ** 2 <= 14 * 14) {
            const idx = (y * w + x) * 4;
            for (let c = 0; c < 3; c++) {
              const err = Math.abs(healed[idx + c] - clean[idx + c]);
              absErrSum += err;
              if (err > maxErr) maxErr = err;
              count++;
            }
          }
        }
      }

      const mae = absErrSum / count;
      expect(count).toBeGreaterThan(1500);
      expect(mae).toBeLessThan(2.0);
      expect(maxErr).toBeLessThan(5);
    });

    it("transfers donor high-frequency texture while matching target illumination 100%", () => {
      const w = 161;
      const h = 161;
      const buf = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          if (x < 80) {
            // Target side: warm mid-dark 90
            buf[i] = 90;
            buf[i + 1] = 85;
            buf[i + 2] = 80;
          } else {
            // Donor side: bright 190 + crisp +/-16 fine skin/fabric texture (4px period)
            const grain = Math.round(16 * Math.cos((x * Math.PI) / 2) * Math.cos((y * Math.PI) / 2));
            buf[i] = 190 + grain;
            buf[i + 1] = 195 + grain;
            buf[i + 2] = 210 + grain;
          }
          buf[i + 3] = 255;
        }
      }

      const spot = clampSpotRemoval({
        id: "heal-tex",
        mode: "heal",
        targetX: 0.25,
        targetY: 0.5,
        sourceX: 0.75,
        sourceY: 0.5,
        radius: 14 / h,
        feather: 0,
        opacity: 100,
      });

      const healed = applySpotsToImageBuffer(buf, w, h, [spot]);
      const cx = Math.round(0.25 * (w - 1));
      const cy = Math.round(0.5 * (h - 1));
      const p0 = healed[(cy * w + cx) * 4];
      const p2 = healed[(cy * w + cx + 2) * 4];
      // Mean matches target 90 (within 2.5 LSB), while donor texture peak-to-trough (> 24 LSB) transfers cleanly
      expect(Math.abs((p0 + p2) * 0.5 - 90)).toBeLessThan(2.5);
      expect(Math.abs(p0 - p2)).toBeGreaterThan(24);
    });

    it("verifies colorPass.frag.ts uses 16-tap Poisson kernel with FULL 1.00 match, skips prebaked spots & preserves cross-tile uniforms", () => {
      const frag = buildColorPassFragmentShaderSource(true);
      expect(frag).toContain("rimDirs16[16]");
      expect(frag).toContain("radius * 1.04");
      expect(frag).toContain("0.96");
      expect(frag).toContain("oneMinusR2 / max(1e-4, dot(diff, diff))");
      expect(frag).not.toContain("* 0.80");
      expect(frag).toContain("if (sMode < 0 || sMode >= 5)");
      // Cross-tile compatibility preserved 100%
      expect(frag).toContain("uniform vec4 u_p1TileRect;");
      expect(frag).toContain("uniform vec4 u_fullCropRect;");
      expect(frag).toContain("uniform vec4 u_srcRect;");
      expect(frag).toContain("vec2 toSourceTexUv(vec2 fullSrcUv)");
    });
  });

  describe("2. Content-Aware Remove Multi-Scale PatchMatch + Harmonic Correction (Zero Dark Smudge)", () => {
    it("removes a dark [20,20,25] blemish on a diagonal gradient with MAE < 2.5 LSB and |interiorBias| < 2.0 LSB", () => {
      const w = 256;
      const h = 256;
      const clean = buildDiagonalGradientRgba(w, h);
      const blemished = new Uint8ClampedArray(clean);

      const tx = 0.45;
      const ty = 0.45;
      const cx = Math.round(tx * (w - 1));
      const cy = Math.round(ty * (h - 1));
      const blemishR = 11;

      for (let y = cy - blemishR; y <= cy + blemishR; y++) {
        for (let x = cx - blemishR; x <= cx + blemishR; x++) {
          if ((x - cx) ** 2 + (y - cy) ** 2 <= blemishR * blemishR) {
            const idx = (y * w + x) * 4;
            blemished[idx] = 20;
            blemished[idx + 1] = 20;
            blemished[idx + 2] = 25;
          }
        }
      }

      const spot = clampSpotRemoval({
        id: "rm-grad",
        mode: "remove",
        targetX: tx,
        targetY: ty,
        radius: 16 / h,
        feather: 20,
        opacity: 100,
        seed: 2026082,
      });

      const out1 = new Uint8ClampedArray(blemished);
      const out2 = new Uint8ClampedArray(blemished);
      const t0 = performance.now();
      applyContentAwareFillRgba(out1, w, h, spot);
      const elapsedMs = performance.now() - t0;
      applyContentAwareFillRgba(out2, w, h, spot);

      // Strictly deterministic (bit-for-bit across runs) and fast
      let diffBytes = 0;
      for (let i = 0; i < out1.length; i++) {
        if (out1[i] !== out2[i]) diffBytes++;
      }
      expect(diffBytes).toBe(0);
      expect(elapsedMs).toBeLessThan(150);

      let absErrSum = 0;
      let signedBiasSum = 0;
      let count = 0;
      for (let y = cy - 14; y <= cy + 14; y++) {
        for (let x = cx - 14; x <= cx + 14; x++) {
          if ((x - cx) ** 2 + (y - cy) ** 2 <= 13 * 13) {
            const idx = (y * w + x) * 4;
            for (let c = 0; c < 3; c++) {
              const diff = out1[idx + c] - clean[idx + c];
              absErrSum += Math.abs(diff);
              signedBiasSum += diff;
              count++;
            }
          }
        }
      }

      const mae = absErrSum / count;
      const interiorBias = signedBiasSum / count;
      expect(count).toBeGreaterThan(1200);
      expect(mae).toBeLessThan(2.5);
      expect(Math.abs(interiorBias)).toBeLessThan(2.0);
    });
  });

  describe("3. Freeform Polyline Brushstrokes (`spot.points.length >= 2`) for Heal & Clone", () => {
    it("heals a diagonal dark power-line stroke seamlessly across a brightness+color gradient via both spotHealMath and local-ROI webglRetouchCache", () => {
      const w = 240;
      const h = 240;
      const clean = buildDiagonalGradientRgba(w, h);
      const wired = new Uint8ClampedArray(clean);

      // Paint a dark [18, 20, 24] diagonal power-line from (0.22, 0.30) -> (0.48, 0.42) -> (0.62, 0.56)
      const pts: Array<[number, number]> = [
        [0.22, 0.30],
        [0.48, 0.42],
        [0.62, 0.56],
      ];
      for (let y = 0; y < h; y++) {
        const v = y / (h - 1);
        for (let x = 0; x < w; x++) {
          const u = x / (w - 1);
          let bestD = Infinity;
          for (let s = 0; s < pts.length - 1; s++) {
            const [ax, ay] = pts[s];
            const [bx, by] = pts[s + 1];
            const abx = bx - ax;
            const aby = by - ay;
            const t = Math.max(0, Math.min(1, ((u - ax) * abx + (v - ay) * aby) / (abx * abx + aby * aby)));
            const d = Math.hypot(u - (ax + abx * t), v - (ay + aby * t));
            if (d < bestD) bestD = d;
          }
          if (bestD <= 4.5 / h) {
            const idx = (y * w + x) * 4;
            wired[idx] = 18;
            wired[idx + 1] = 20;
            wired[idx + 2] = 24;
          }
        }
      }

      const healStroke = clampSpotRemoval({
        id: "heal-wire",
        mode: "heal",
        targetX: 0.48,
        targetY: 0.42,
        sourceX: 0.38,
        sourceY: 0.68, // far brighter/cooler shifted donor region
        radius: 9 / h,
        feather: 20,
        opacity: 100,
        points: pts,
      });

      expect(isPrebakedRetouchSpot(healStroke)).toBe(true);
      expect(
        isPrebakedRetouchSpot(
          clampSpotRemoval({ id: "circ", mode: "heal", targetX: 0.5, targetY: 0.5, radius: 0.03 })
        )
      ).toBe(false);

      // 1. Direct TS buffer path
      const healedDirect = applySpotsToImageBuffer(wired, w, h, [healStroke]);
      // 2. Local-ROI cache path (used by WebGL2 prebake)
      const healedRoi = new Uint8ClampedArray(wired);
      const { clusters } = applyLocalRoiRemoveSpotsToRgba(healedRoi, w, h, [healStroke]);
      expect(clusters).toHaveLength(1);

      for (const result of [healedDirect, healedRoi]) {
        let absErr = 0;
        let count = 0;
        // Sample along start, midpoint, bend, and end of the entire stroke
        const probes: Array<[number, number]> = [
          [0.24, 0.31],
          [0.35, 0.36],
          [0.48, 0.42],
          [0.55, 0.49],
          [0.60, 0.54],
        ];
        for (const [pu, pv] of probes) {
          const px = Math.round(pu * (w - 1));
          const py = Math.round(pv * (h - 1));
          const idx = (py * w + px) * 4;
          for (let c = 0; c < 3; c++) {
            absErr += Math.abs(result[idx + c] - clean[idx + c]);
            count++;
          }
        }
        expect(absErr / count).toBeLessThan(2.5);

        // Distant exterior pixel stays 100% untouched
        const farIdx = (10 * w + 220) * 4;
        expect(result[farIdx]).toBe(clean[farIdx]);
        expect(result[farIdx + 1]).toBe(clean[farIdx + 1]);
        expect(result[farIdx + 2]).toBe(clean[farIdx + 2]);
      }
    });

    it("clones shifted donor pixels cleanly across a multi-point freeform stroke and caps 54 MP ROIs within MAX_RETOUCH_ROI_PIXELS", () => {
      const w = 160;
      const h = 160;
      const buf = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          // Top half dark slate (40, 50, 60), bottom half vivid coral (230, 95, 70)
          if (y < h / 2) {
            buf[i] = 40; buf[i + 1] = 50; buf[i + 2] = 60;
          } else {
            buf[i] = 230; buf[i + 1] = 95; buf[i + 2] = 70;
          }
          buf[i + 3] = 255;
        }
      }

      const cloneStroke = clampSpotRemoval({
        id: "clone-poly",
        mode: "clone",
        targetX: 0.3,
        targetY: 0.25,
        sourceX: 0.3,
        sourceY: 0.75, // shift +0.50 in V -> pulls coral from bottom half into top half
        radius: 8 / h,
        feather: 0,
        opacity: 100,
        points: [
          [0.2, 0.25],
          [0.5, 0.25],
          [0.8, 0.25],
        ],
      });

      const out = new Uint8ClampedArray(buf);
      applyFreeformSpotBrushRgba(out, w, h, cloneStroke);

      // Every point along the horizontal capsule stroke now holds coral (230, 95, 70)
      for (const u of [0.22, 0.5, 0.78]) {
        const idx = (Math.round(0.25 * (h - 1)) * w + Math.round(u * (w - 1))) * 4;
        expect(out[idx]).toBe(230);
        expect(out[idx + 1]).toBe(95);
        expect(out[idx + 2]).toBe(70);
      }

      // 54 MP giant freeform heal stroke stays strictly capped within MAX_RETOUCH_ROI_PIXELS
      const roi54 = computeRemoveSpotRoiPx(9000, 6000, cloneStroke);
      expect(roi54).not.toBeNull();
      expect(roi54!.workW * roi54!.workH).toBeLessThanOrEqual(MAX_RETOUCH_ROI_PIXELS);
    });
  });

  describe("4. Single-Pass 16-Tap Catmull-Rom Bicubic Stage A Resampling (MTF Retention & Identity)", () => {
    function buildTwoPxBarChart(w: number, h: number): Uint8ClampedArray {
      const buf = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const v = ((x >> 1) & 1) === 1 ? 235 : 20;
          buf[i] = v;
          buf[i + 1] = v;
          buf[i + 2] = v;
          buf[i + 3] = 255;
        }
      }
      return buf;
    }

    function measureInteriorRmsContrast(rgba: Uint8ClampedArray, w: number, h: number): number {
      const x0 = Math.floor(w * 0.25);
      const x1 = Math.floor(w * 0.75);
      const y0 = Math.floor(h * 0.25);
      const y1 = Math.floor(h * 0.75);
      let sum = 0;
      let sumSq = 0;
      let n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const v = rgba[(y * w + x) * 4];
          sum += v;
          sumSq += v * v;
          n++;
        }
      }
      const mean = sum / n;
      return Math.sqrt(Math.max(0, sumSq / n - mean * mean));
    }

    it("retains >= 88% MTF on a 2px bar chart under Straighten +3.5 deg with zero unwarped identity drift", () => {
      const w = 256;
      const h = 256;
      const src = buildTwoPxBarChart(w, h);
      const baseRms = measureInteriorRmsContrast(src, w, h);

      // 1. Unwarped DEFAULT_EDIT_SETTINGS must be 100% bit-for-bit identity (MaxDiff === 0)
      const idDst = new Uint8ClampedArray(src.length);
      applyFullPipelineToRgba(src, w, h, idDst, w, h, DEFAULT_EDIT_SETTINGS, { applyCrop: false });
      let maxIdDiff = 0;
      for (let i = 0; i < src.length; i++) {
        const d = Math.abs(idDst[i] - src[i]);
        if (d > maxIdDiff) maxIdDiff = d;
      }
      expect(maxIdDiff).toBe(0);

      // 2. Straighten +3.5 deg retains >= 88% MTF (vs ~81.6% bilinear collapse)
      const strEdits: EditSettings = { ...DEFAULT_EDIT_SETTINGS, straighten: 3.5 };
      const strDst = new Uint8ClampedArray(src.length);
      applyFullPipelineToRgba(src, w, h, strDst, w, h, strEdits, { applyCrop: false });
      const strMtf = measureInteriorRmsContrast(strDst, w, h) / baseRms;
      expect(strMtf).toBeGreaterThanOrEqual(0.88);

      // 3. PerspectiveV +20 also retains crisp >= 88% MTF
      const perspEdits: EditSettings = { ...DEFAULT_EDIT_SETTINGS, perspectiveVertical: 20 };
      const perspDst = new Uint8ClampedArray(src.length);
      applyFullPipelineToRgba(src, w, h, perspDst, w, h, perspEdits, { applyCrop: false });
      const perspMtf = measureInteriorRmsContrast(perspDst, w, h) / baseRms;
      expect(perspMtf).toBeGreaterThanOrEqual(0.88);
    });

    it("clamps Catmull-Rom cubic overshoot strictly within +/- 0.04 of immediate 2x2 neighbors and verifies GLSL helpers", () => {
      // Sharp black-to-white step edge (0 on left, 255 on right)
      const w = 16;
      const h = 16;
      const step = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const v = x < 8 ? 50 : 200;
          step[i] = v; step[i + 1] = v; step[i + 2] = v; step[i + 3] = 255;
        }
      }

      // Sample right before the step edge (where unconstrained cubic would ring below 50/255)
      const [rBefore] = sampleCatmullRomRgba(step, w, h, 6.5 / (w - 1), 0.5);
      expect(rBefore).toBeGreaterThanOrEqual(50 / 255 - 0.0401);
      expect(rBefore).toBeLessThanOrEqual(50 / 255 + 0.0401);

      // Sample right after the step edge (where unconstrained cubic would ring above 200/255)
      const [rAfter] = sampleCatmullRomRgba(step, w, h, 8.5 / (w - 1), 0.5);
      expect(rAfter).toBeLessThanOrEqual(200 / 255 + 0.0401);
      expect(rAfter).toBeGreaterThanOrEqual(200 / 255 - 0.0401);

      // Verify GLSL Pass 1 shader includes Catmull-Rom bicubic helpers & anti-ringing clamp
      const frag = buildColorPassFragmentShaderSource(false);
      expect(frag).toContain("vec4 catmullRomWeights(float t)");
      expect(frag).toContain("bool hasContinuousWarp()");
      expect(frag).toContain("vec3 sampleImageCatmullRom(vec2 texUv)");
      expect(frag).toContain("textureSize(u_image, 0)");
      expect(frag).toContain("min2x2 - 0.04");
      expect(frag).toContain("max2x2 + 0.04");
    });
  });

  describe("5. WebglRetouchCache Geometry/Lens Alignment & Zero Background Blur on Downscaled >4 MP ROIs", () => {
    it("aligns mapSpotToSourceUvSpace & prebaked retouch spots within < 1px under Crop + 90deg Rotation + FlipH + Straighten +5deg", () => {
      const srcW = 400;
      const srcH = 300;
      const geomEdits: EditSettings = {
        ...DEFAULT_EDIT_SETTINGS,
        cropX: 0.2,
        cropY: 0.1,
        cropW: 0.5,
        cropH: 0.5,
        rotation: 90,
        flipH: true,
        straighten: 5,
      };
      const { width: outW, height: outH, rotWidth, rotHeight } = getOutputDimensions(
        srcW,
        srcH,
        geomEdits,
        true
      );

      // Post-crop remove spot & freeform polyline painted by user at post-crop (0.45, 0.55)
      const postCropSpot = clampSpotRemoval({
        id: "rm-geom",
        mode: "remove",
        targetX: 0.45,
        targetY: 0.55,
        sourceX: 0.65,
        sourceY: 0.55,
        radius: 0.08,
        feather: 15,
        opacity: 100,
        seed: 90125,
      });

      // 1. Identity edits must be exact zero-cost pass-through
      expect(mapSpotToSourceUvSpace(postCropSpot, DEFAULT_EDIT_SETTINGS, srcW, srcH)).toBe(
        postCropSpot
      );

      // 2. Cache key must invalidate when geometry or lens distortion changes
      const keyId = buildRetouchSpotKey(1, srcW, srcH, DEFAULT_EDIT_SETTINGS, [postCropSpot]);
      const keyGeom = buildRetouchSpotKey(1, srcW, srcH, geomEdits, [postCropSpot]);
      const keyLens = buildRetouchSpotKey(
        1,
        srcW,
        srcH,
        { ...geomEdits, lensDistortion: -35 },
        [postCropSpot]
      );
      expect(keyGeom).not.toBe(keyId);
      expect(keyLens).not.toBe(keyGeom);

      // 3. Verify mapped source coordinate matches exact inverse Stage A transform & radius scaling
      const mapped = mapSpotToSourceUvSpace(postCropSpot, geomEdits, srcW, srcH);
      const [expSrcU, expSrcV] = mapOutputUvToSourceUv(
        postCropSpot.targetX,
        postCropSpot.targetY,
        srcW,
        srcH,
        geomEdits,
        true
      );
      expect(Math.abs(mapped.targetX - expSrcU) * srcW).toBeLessThan(0.01);
      expect(Math.abs(mapped.targetY - expSrcV) * srcH).toBeLessThan(0.01);

      // Verify radius scaling under 90deg rotation + 0.5 crop + straightenScale:
      // In post-crop space, radius = 0.08 * outH px. Under straightenScale zoom, 1 output px maps to
      // (1 / straightenScale) source px -> expected source radius = (0.08 * outH / straightenScale) / srcH.
      const strScale = getStraightenScale(geomEdits.straighten, rotWidth, rotHeight);
      const expectedSrcRadiusPx = (postCropSpot.radius * outH) / strScale;
      expect(Math.abs(mapped.radius * srcH - expectedSrcRadiusPx)).toBeLessThan(0.5);

      // 4. Forward-project mapped source point back to post-crop output space via grid search:
      // confirm mapped source pixel lands within < 1px of painted post-crop (0.45, 0.55)!
      let bestDistPx = Infinity;
      let bestOutX = -1;
      let bestOutY = -1;
      for (let oy = 0; oy < outH; oy++) {
        const vOut = outH > 1 ? oy / (outH - 1) : 0.5;
        for (let ox = 0; ox < outW; ox++) {
          const uOut = outW > 1 ? ox / (outW - 1) : 0.5;
          const [su, sv] = mapOutputUvToSourceUv(uOut, vOut, srcW, srcH, geomEdits, true);
          const d = Math.hypot((su - mapped.targetX) * srcW, (sv - mapped.targetY) * srcH);
          if (d < bestDistPx) {
            bestDistPx = d;
            bestOutX = ox;
            bestOutY = oy;
          }
        }
      }
      const paintedOutX = postCropSpot.targetX * (outW - 1);
      const paintedOutY = postCropSpot.targetY * (outH - 1);
      expect(Math.hypot(bestOutX - paintedOutX, bestOutY - paintedOutY)).toBeLessThan(1.0);

      // 5. End-to-end visual verification: place a dark blemish in raw source at the mapped target,
      // prebake in source space with geomEdits, then render through full Stage A geometry pipeline!
      const cleanSrc = new Uint8ClampedArray(srcW * srcH * 4);
      for (let i = 0; i < srcW * srcH; i++) {
        cleanSrc[i * 4] = 175;
        cleanSrc[i * 4 + 1] = 190;
        cleanSrc[i * 4 + 2] = 215;
        cleanSrc[i * 4 + 3] = 255;
      }
      const blemishedSrc = new Uint8ClampedArray(cleanSrc);
      const srcCx = Math.round(mapped.targetX * (srcW - 1));
      const srcCy = Math.round(mapped.targetY * (srcH - 1));
      const blemishR = Math.max(3, Math.floor(mapped.radius * srcH * 0.6));
      for (let y = srcCy - blemishR; y <= srcCy + blemishR; y++) {
        for (let x = srcCx - blemishR; x <= srcCx + blemishR; x++) {
          if (x >= 0 && x < srcW && y >= 0 && y < srcH && (x - srcCx) ** 2 + (y - srcCy) ** 2 <= blemishR * blemishR) {
            const idx = (y * srcW + x) * 4;
            blemishedSrc[idx] = 15;
            blemishedSrc[idx + 1] = 15;
            blemishedSrc[idx + 2] = 20;
          }
        }
      }

      // Bake post-crop spot into source space via geometry-aligned local ROI
      applyLocalRoiRemoveSpotsToRgba(blemishedSrc, srcW, srcH, [postCropSpot], geomEdits);

      // Render through Stage A geometry (Crop + Rot90 + FlipH + Straighten +5deg)
      const renderedOut = new Uint8ClampedArray(outW * outH * 4);
      applyFullPipelineToRgba(blemishedSrc, srcW, srcH, renderedOut, outW, outH, geomEdits, {
        applyCrop: true,
      });

      // The painted post-crop coordinate (0.45, 0.55) MUST now be clean sky (~175, 190, 215), NOT dark 15!
      const outIdx = (Math.round(paintedOutY) * outW + Math.round(paintedOutX)) * 4;
      expect(Math.abs(renderedOut[outIdx] - 175)).toBeLessThan(4);
      expect(Math.abs(renderedOut[outIdx + 1] - 190)).toBeLessThan(4);
      expect(Math.abs(renderedOut[outIdx + 2] - 215)).toBeLessThan(4);
    });

    it("leaves 100% of unmasked background pixels bit-for-bit identical (MaxDiff === 0) when a >4 MP ROI is downscaled", () => {
      const w = 256;
      const h = 256;
      // Razor-sharp 1px alternating high-contrast checkerboard: ANY downscale overwrite blurs by > 60 LSB!
      const clean = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const v = ((x + y) & 1) === 0 ? 30 : 225;
          clean[i] = v;
          clean[i + 1] = v;
          clean[i + 2] = v;
          clean[i + 3] = 255;
        }
      }
      const buf = new Uint8ClampedArray(clean);

      // Freeform clone brushstroke from (0.20, 0.50) -> (0.80, 0.50) with tight 10px radius
      const stroke = clampSpotRemoval({
        id: "huge-downscaled-clone",
        mode: "clone",
        targetX: 0.5,
        targetY: 0.5,
        sourceX: 0.5,
        sourceY: 0.2,
        radius: 10 / h,
        feather: 20,
        opacity: 100,
        points: [
          [0.2, 0.5],
          [0.8, 0.5],
        ],
      });

      // Force downscaled ROI path (maxPixels = 16_384 < rw*rh ~= 40_000 -> downscales workW < rw, workH < rh)
      const { clusters } = applyLocalRoiRemoveSpotsToRgba(buf, w, h, [stroke], undefined, 16_384);
      expect(clusters).toHaveLength(1);
      const { roi } = clusters[0];
      expect(roi.workW).toBeLessThan(roi.rw);
      expect(roi.workH).toBeLessThan(roi.rh);

      // Verify EVERY unmasked background pixel INSIDE the ROI bounding box (outside stroke radius)
      // has MaxDiff === 0 (zero downscale blur bleed)!
      let maxBgDiff = 0;
      let checkedBgPixels = 0;
      const strokeY = 0.5 * h;
      const rPx = stroke.radius * h;
      for (let y = roi.ry0; y < roi.ry0 + roi.rh; y++) {
        for (let x = roi.rx0; x < roi.rx0 + roi.rw; x++) {
          // Strictly outside the horizontal capsule stroke (y distance > rPx + 0.5)
          if (Math.abs(y + 0.5 - strokeY) <= rPx + 0.5) continue;
          const idx = (y * w + x) * 4;
          for (let c = 0; c < 3; c++) {
            const d = Math.abs(buf[idx + c] - clean[idx + c]);
            if (d > maxBgDiff) maxBgDiff = d;
          }
          checkedBgPixels++;
        }
      }
      expect(checkedBgPixels).toBeGreaterThan(20_000);
      expect(maxBgDiff).toBe(0);

      // Also verify Canvas2D alpha-masking helper zeroes alpha on 100% of exterior pixels
      const workRgba = new Uint8ClampedArray(64 * 64 * 4).fill(255);
      const localSpot = clampSpotRemoval({
        id: "mask-check",
        mode: "remove",
        targetX: 0.5,
        targetY: 0.5,
        radius: 0.15,
        feather: 25,
        opacity: 100,
      });
      applyDownscaledRoiMaskAlpha(workRgba, 64, 64, [localSpot]);
      // Corner pixel far outside circle has alpha === 0; center pixel has alpha === 255
      expect(workRgba[3]).toBe(0);
      expect(workRgba[(32 * 64 + 32) * 4 + 3]).toBe(255);
    });
  });
});
