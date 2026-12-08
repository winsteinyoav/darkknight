import { describe, expect, it } from "vitest";
import { DEFAULT_EDIT_SETTINGS, EditSettings, SpotRemoval } from "../../types/darkknight";
import { clampSpotRemoval } from "../../types/editsCurveSpot";
import { getOutputDimensions } from "../colorPipeline";
import { buildColorPassFragmentShaderSource } from "../shaders/colorPass.frag";
import {
  canSliceSourceTextureForTile,
  computePass1TileCropRemap,
  computeTileHaloPx,
  computeTileSourceSubRect,
  doesSpotIntersectTile,
  getDefringeSourcePadPx,
  isPureAffineTilePass1,
  mapFullSourceUvToSliceUv,
  mapPostCropUvToShaderSourceSamples,
} from "../webglRenderer";
import {
  MAX_RETOUCH_ROI_PIXELS,
  applyLocalRoiRemoveSpotsToRgba,
  computeRemoveSpotRoiPx,
  mergeOverlappingRemoveSpotRois,
  remapSpotToRoi,
} from "../webglRetouchCache";

const MAX_TEX_8192 = 8192;

function verifyAllTilesFitAndContainEverySample(
  srcW: number,
  srcH: number,
  edits: EditSettings,
  tileW = 2048,
  tileH = 256,
  verifyGrid = 24
): { tileCount: number; maxSubW: number; maxSubH: number } {
  expect(canSliceSourceTextureForTile(edits)).toBe(true);
  const { width: fullOutW, height: fullOutH } = getOutputDimensions(srcW, srcH, edits, true);
  const halo = computeTileHaloPx(edits, fullOutW, fullOutH);
  const defringePad = getDefringeSourcePadPx(srcW, srcH, edits);
  const defringeDu = defringePad / srcW;
  const defringeDv = defringePad / srcH;

  let tileCount = 0;
  let maxSubW = 0;
  let maxSubH = 0;

  // Sample a representative full-frame sweep of tiles (every column x top/quarter/mid/3q/bottom bands)
  const bandYs = new Set<number>([
    0,
    Math.floor(fullOutH * 0.25 / tileH) * tileH,
    Math.floor(fullOutH * 0.5 / tileH) * tileH,
    Math.floor(fullOutH * 0.75 / tileH) * tileH,
    Math.max(0, Math.floor((fullOutH - 1) / tileH) * tileH),
  ]);

  for (const ty of bandYs) {
    if (ty >= fullOutH) continue;
    const th = Math.min(tileH, fullOutH - ty);
    for (let tx = 0; tx < fullOutW; tx += tileW) {
      const tw = Math.min(tileW, fullOutW - tx);
      const p1X = Math.max(0, tx - halo);
      const p1Y = Math.max(0, ty - halo);
      const p1W = Math.min(fullOutW, tx + tw + halo) - p1X;
      const p1H = Math.min(fullOutH, ty + th + halo) - p1Y;

      const sub = computeTileSourceSubRect(
        srcW,
        srcH,
        fullOutW,
        fullOutH,
        p1X,
        p1Y,
        p1W,
        p1H,
        edits
      );
      tileCount += 1;
      maxSubW = Math.max(maxSubW, sub.sw);
      maxSubH = Math.max(maxSubH, sub.sh);

      // Every tile sub-rect MUST fit strictly within 8192x8192 so 1:1 54 MP NEVER downscales!
      expect(sub.sw).toBeLessThanOrEqual(MAX_TEX_8192);
      expect(sub.sh).toBeLessThanOrEqual(MAX_TEX_8192);
      expect(sub.sx).toBeGreaterThanOrEqual(0);
      expect(sub.sy).toBeGreaterThanOrEqual(0);
      expect(sub.sx + sub.sw).toBeLessThanOrEqual(srcW);
      expect(sub.sy + sub.sh).toBeLessThanOrEqual(srcH);

      // Verify EVERY shader sample point across a dense grid inside the tile lies strictly
      // inside [0, 1]^2 of the sliced source texture (zero clamping!).
      let minSliceU = Infinity;
      let maxSliceU = -Infinity;
      let minSliceV = Infinity;
      let maxSliceV = -Infinity;
      for (let gy = 0; gy <= verifyGrid; gy++) {
        const pcV = (p1Y + (p1H * gy) / verifyGrid) / fullOutH;
        for (let gx = 0; gx <= verifyGrid; gx++) {
          const pcU = (p1X + (p1W * gx) / verifyGrid) / fullOutW;
          const samples = mapPostCropUvToShaderSourceSamples(pcU, pcV, srcW, srcH, edits);
          for (let sIdx = 0; sIdx < samples.length; sIdx++) {
            const [su, sv] = samples[sIdx];
            const [sliceU, sliceV] = mapFullSourceUvToSliceUv(su, sv, sub);
            if (sliceU < minSliceU) minSliceU = sliceU;
            if (sliceU > maxSliceU) maxSliceU = sliceU;
            if (sliceV < minSliceV) minSliceV = sliceV;
            if (sliceV > maxSliceV) maxSliceV = sliceV;

            if (defringePad > 0) {
              const taps: Array<[number, number]> = [
                [Math.min(1, su + defringeDu), sv],
                [Math.max(0, su - defringeDu), sv],
                [su, Math.min(1, sv + defringeDv)],
                [su, Math.max(0, sv - defringeDv)],
              ];
              for (let tIdx = 0; tIdx < taps.length; tIdx++) {
                const [tu, tv] = taps[tIdx];
                const [tuSlice, tvSlice] = mapFullSourceUvToSliceUv(tu, tv, sub);
                if (tuSlice < minSliceU) minSliceU = tuSlice;
                if (tuSlice > maxSliceU) maxSliceU = tuSlice;
                if (tvSlice < minSliceV) minSliceV = tvSlice;
                if (tvSlice > maxSliceV) maxSliceV = tvSlice;
              }
            }
          }
        }
      }
      expect(minSliceU).toBeGreaterThanOrEqual(-1e-6);
      expect(maxSliceU).toBeLessThanOrEqual(1 + 1e-6);
      expect(minSliceV).toBeGreaterThanOrEqual(-1e-6);
      expect(maxSliceV).toBeLessThanOrEqual(1 + 1e-6);
    }
  }

  return { tileCount, maxSubW, maxSubH };
}

describe("Sprint Q5 (v0.80.3): Non-Affine 54 MP Source Slicing, Cross-Tile Spots & Local-ROI PatchMatch", () => {
  describe("1. Non-Affine 54 MP (9000x6000) Inverse-Mapped Source Sub-Rect Slicing", () => {
    it("slices 9000x6000 into 2048x256 tiles at 1:1 (< 8192px) for straighten +/-4.5 deg and +/-15 deg", () => {
      for (const straighten of [-15, -4.5, 4.5, 15]) {
        const edits: EditSettings = {
          ...DEFAULT_EDIT_SETTINGS,
          straighten,
          clarity: 25, // forces spatial halo
        };
        expect(isPureAffineTilePass1(edits)).toBe(false);
        const res = verifyAllTilesFitAndContainEverySample(9000, 6000, edits);
        expect(res.tileCount).toBeGreaterThan(10);
        // Even +/-15 deg on 2048x256 + halo stays well below 4096px!
        expect(res.maxSubW).toBeLessThan(3500);
        expect(res.maxSubH).toBeLessThan(2000);
      }
    });

    it("slices 9000x6000 at 1:1 (< 8192px) for perspective H/V keystone homographies", () => {
      const cases: Array<Partial<EditSettings>> = [
        { perspectiveVertical: 55, perspectiveHorizontal: 0 },
        { perspectiveVertical: -60, perspectiveHorizontal: 45 },
        { perspectiveVertical: 40, perspectiveHorizontal: -50, straighten: 3.5 },
      ];
      for (const patch of cases) {
        const edits: EditSettings = { ...DEFAULT_EDIT_SETTINGS, ...patch };
        const res = verifyAllTilesFitAndContainEverySample(9000, 6000, edits);
        expect(res.maxSubW).toBeLessThan(4096);
        expect(res.maxSubH).toBeLessThan(2500);
      }
    });

    it("slices 9000x6000 at 1:1 (< 8192px) for Brown-Conrady lens distortion (k1+k2), CA, and v2 edge-gated defringe", () => {
      const cases: Array<Partial<EditSettings>> = [
        { lensDistortion: -65, lensDistortionK2: 0, lensConstrainCrop: true },
        { lensDistortion: 75, lensDistortionK2: -35, lensConstrainCrop: true },
        {
          lensDistortion: -45,
          lensDistortionK2: 50,
          lensConstrainCrop: false,
          lensChromaticAberration: 90,
          lensDefringe: 80,
          lensVignette: 40,
        },
      ];
      for (const patch of cases) {
        const edits: EditSettings = { ...DEFAULT_EDIT_SETTINGS, ...patch };
        const res = verifyAllTilesFitAndContainEverySample(9000, 6000, edits);
        expect(res.maxSubW).toBeLessThan(4096);
        expect(res.maxSubH).toBeLessThan(2500);
      }
    });

    it("slices 9000x6000 at 1:1 across crop + rotate90/270 + flipH/V combined with straighten, perspective & lens distortion", () => {
      const combos: Array<Partial<EditSettings>> = [
        {
          rotation: 90,
          flipH: false,
          flipV: false,
          cropX: 0.1,
          cropY: 0.12,
          cropW: 0.78,
          cropH: 0.76,
          straighten: 6.5,
          perspectiveVertical: -25,
          lensDistortion: -35,
        },
        {
          rotation: 90,
          flipH: true,
          flipV: true,
          cropX: 0.08,
          cropY: 0.05,
          cropW: 0.82,
          cropH: 0.85,
          straighten: -8.0,
          perspectiveHorizontal: 30,
          lensDistortion: 45,
          lensChromaticAberration: -60,
        },
        {
          rotation: 270,
          flipH: true,
          flipV: false,
          cropX: 0.15,
          cropY: 0.1,
          cropW: 0.7,
          cropH: 0.8,
          straighten: 12.0,
          lensDistortion: -50,
          lensDefringe: 60,
        },
      ];
      for (const patch of combos) {
        const edits: EditSettings = { ...DEFAULT_EDIT_SETTINGS, ...patch };
        const res = verifyAllTilesFitAndContainEverySample(9000, 6000, edits);
        expect(res.maxSubW).toBeLessThan(MAX_TEX_8192);
        expect(res.maxSubH).toBeLessThan(MAX_TEX_8192);
      }
    });

    it("preserves exact zero half-pixel texel center alignment between full source and sliced texture", () => {
      const srcW = 9000;
      const srcH = 6000;
      const edits: EditSettings = { ...DEFAULT_EDIT_SETTINGS, straighten: 4.5 };
      const sub = computeTileSourceSubRect(srcW, srcH, srcW, srcH, 2048, 256, 2048, 256, edits);

      // Pick an interior integer source pixel (px, py) strictly inside the slice
      const px = sub.sx + Math.floor(sub.sw / 2);
      const py = sub.sy + Math.floor(sub.sh / 2);
      const fullTexelCenterU = (px + 0.5) / srcW;
      const fullTexelCenterV = (py + 0.5) / srcH;

      const [sliceU, sliceV] = mapFullSourceUvToSliceUv(fullTexelCenterU, fullTexelCenterV, sub);
      const expectedSliceCenterU = (px - sub.sx + 0.5) / sub.sw;
      const expectedSliceCenterV = (py - sub.sy + 0.5) / sub.sh;

      expect(sliceU).toBeCloseTo(expectedSliceCenterU, 10);
      expect(sliceV).toBeCloseTo(expectedSliceCenterV, 10);
    });
  });

  describe("2. Cross-Tile Heal & Clone Spot Bounding-Box Expansion & Zero Clamping", () => {
    it("expands tile y=256..512 source sub-rect to include cross-tile Heal & Clone source at y=180 +/- radius", () => {
      const srcW = 9000;
      const srcH = 6000;
      const fullOutW = 9000;
      const fullOutH = 6000;
      const radiusPx = 48; // 48px radius => 0.008 normalized
      const radiusNorm = radiusPx / fullOutH;

      const crossTileHeal: SpotRemoval = clampSpotRemoval({
        id: "heal-boundary",
        mode: "heal",
        targetX: 1024 / fullOutW,
        targetY: 256 / fullOutH, // sits right on tile A / tile B boundary!
        sourceX: 1024 / fullOutW,
        sourceY: 180 / fullOutH, // lives inside tile A (y < 256)!
        radius: radiusNorm,
        feather: 35,
        opacity: 100,
      });

      const crossTileClone: SpotRemoval = clampSpotRemoval({
        id: "clone-boundary",
        mode: "clone",
        targetX: 1500 / fullOutW,
        targetY: 270 / fullOutH, // inside tile B (y = 256..512)
        sourceX: 1500 / fullOutW,
        sourceY: 180 / fullOutH, // inside tile A (y < 256)
        radius: radiusNorm,
        feather: 25,
        opacity: 100,
      });

      const edits: EditSettings = {
        ...DEFAULT_EDIT_SETTINGS,
        spots: [crossTileHeal, crossTileClone],
      };

      expect(canSliceSourceTextureForTile(edits)).toBe(true);

      // Tile B: x=0..2048, y=256..512 (zero spatial halo)
      const subTileB = computeTileSourceSubRect(
        srcW,
        srcH,
        fullOutW,
        fullOutH,
        0,
        256,
        2048,
        256,
        edits
      );

      // Without expansion, subTileB.sy would be ~250 and clamp y=180 to y=250 (smearing!).
      // With expansion, subTileB.sy MUST cover y = 180 - 1.05 * 48 = 129.6 (<= 129)!
      expect(subTileB.sy).toBeLessThanOrEqual(Math.floor(180 - radiusPx * 1.05));
      expect(subTileB.sy + subTileB.sh).toBeGreaterThanOrEqual(512);
      expect(subTileB.sw).toBeLessThanOrEqual(MAX_TEX_8192);
      expect(subTileB.sh).toBeLessThanOrEqual(MAX_TEX_8192);

      // Verify EVERY source patch pixel and EVERY 8-direction Heal rim tap maps strictly inside [0, 1]^2!
      const aspect = fullOutW / fullOutH;
      const rx = radiusNorm / aspect;
      const ry = radiusNorm;
      const dirs = [
        [1, 0],
        [Math.SQRT1_2, Math.SQRT1_2],
        [0, 1],
        [-Math.SQRT1_2, Math.SQRT1_2],
        [-1, 0],
        [-Math.SQRT1_2, -Math.SQRT1_2],
        [0, -1],
        [Math.SQRT1_2, -Math.SQRT1_2],
      ];

      for (const spot of [crossTileHeal, crossTileClone]) {
        const rimScale = spot.mode === "heal" ? 1.05 : 1.0;
        for (const [dx, dy] of dirs) {
          // Source rim point
          const srcRimU = spot.sourceX + dx * rx * rimScale;
          const srcRimV = spot.sourceY + dy * ry * rimScale;
          const [su, sv] = mapFullSourceUvToSliceUv(srcRimU, srcRimV, subTileB);
          expect(su).toBeGreaterThan(0);
          expect(su).toBeLessThan(1);
          expect(sv).toBeGreaterThan(0);
          expect(sv).toBeLessThan(1);

          if (spot.mode === "heal") {
            // Heal ALSO samples 8 rim points around TARGET (which extends above y=256!)
            const tgtRimU = spot.targetX + dx * rx * 1.05;
            const tgtRimV = spot.targetY + dy * ry * 1.05;
            const [tu, tv] = mapFullSourceUvToSliceUv(tgtRimU, tgtRimV, subTileB);
            expect(tu).toBeGreaterThan(0);
            expect(tu).toBeLessThan(1);
            expect(tv).toBeGreaterThan(0);
            expect(tv).toBeLessThan(1);
          }
        }
      }

      // A distant tile (y = 3072..3328) MUST NOT intersect these spots or bloat its source sub-rect!
      expect(doesSpotIntersectTile(crossTileHeal, 0, 3072 / fullOutH, 2048 / fullOutW, 256 / fullOutH, aspect)).toBe(false);
      expect(doesSpotIntersectTile(crossTileClone, 0, 3072 / fullOutH, 2048 / fullOutW, 256 / fullOutH, aspect)).toBe(false);
      const subDistant = computeTileSourceSubRect(
        srcW,
        srcH,
        fullOutW,
        fullOutH,
        0,
        3072,
        2048,
        256,
        edits
      );
      expect(subDistant.sy).toBeGreaterThan(3000);
      expect(subDistant.sh).toBeLessThan(300);
    });

    it("computePass1TileCropRemap produces exact full-image postCropUv and full outputAspect in colorPass.frag.ts", () => {
      const fullOutW = 9000;
      const fullOutH = 6000;
      const p1X = 2048;
      const p1Y = 256;
      const p1W = 2048;
      const p1H = 256;
      const p1NormX = p1X / fullOutW;
      const p1NormY = p1Y / fullOutH;
      const p1NormW = p1W / fullOutW;
      const p1NormH = p1H / fullOutH;

      const remap = computePass1TileCropRemap(p1NormX, p1NormY, p1NormW, p1NormH);

      // Replicate colorPass.frag.ts lines 124-126 (with u_applyCrop == 0):
      // postCropUv = (v_texCoord - u_cropRect.xy) / max(u_cropRect.zw, vec2(0.0001))
      for (const [vx, vy] of [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
        [0.37, 0.61],
      ]) {
        const pcU = (vx - remap.cropX) / Math.max(remap.cropW, 0.0001);
        const pcV = (vy - remap.cropY) / Math.max(remap.cropH, 0.0001);
        expect(pcU).toBeCloseTo(p1NormX + vx * p1NormW, 7);
        expect(pcV).toBeCloseTo(p1NormY + vy * p1NormH, 7);
      }

      // Replicate webglUniformBinders.ts lines 238-241 (with applyCrop == false):
      // postCropAspect = (p1W * remap.cropW) / (p1H * remap.cropH)
      const shaderAspect = (p1W * Math.max(remap.cropW, 1e-4)) / Math.max(p1H * Math.max(remap.cropH, 1e-4), 1);
      expect(shaderAspect).toBeCloseTo(fullOutW / fullOutH, 7);

      // Verify Pass 1 spot shader contains unified tile + sliced-source uniforms & helper
      const spotFrag = buildColorPassFragmentShaderSource(true);
      expect(spotFrag).toContain("uniform vec4 u_p1TileRect;");
      expect(spotFrag).toContain("uniform vec4 u_fullCropRect;");
      expect(spotFrag).toContain("uniform vec4 u_srcRect;");
      expect(spotFrag).toContain("uniform vec2 u_srcFullSize;");
      expect(spotFrag).toContain("vec2 toSourceTexUv(vec2 fullSrcUv)");
      expect(spotFrag).toContain("texture(u_image, toSourceTexUv(");
    });
  });

  describe("3. Local-ROI PatchMatch Memory Bound & Pixel Correctness (webglRetouchCache.ts)", () => {
    it("bounds a 2% radius remove spot on a 54 MP (9000x6000) photo to a tiny local ROI (< 2 MP vs 54 MP)", () => {
      const spot = clampSpotRemoval({
        id: "rm-54mp",
        mode: "remove",
        targetX: 0.5,
        targetY: 0.5,
        radius: 0.02, // 120px radius on 9000x6000
        feather: 25,
        opacity: 100,
        seed: 42,
      });

      const roi = computeRemoveSpotRoiPx(9000, 6000, spot);
      expect(roi).not.toBeNull();
      expect(roi!.rw).toBeLessThanOrEqual(1200);
      expect(roi!.rh).toBeLessThanOrEqual(1200);
      // < 1.5 MP (<= 6 MB) instead of 54 MP (216 MB) — >35x memory reduction!
      expect(roi!.rw * roi!.rh).toBeLessThan(1_500_000);
      // Normal local spot runs at full 1:1 native pixel resolution
      expect(roi!.workW).toBe(roi!.rw);
      expect(roi!.workH).toBe(roi!.rh);

      // Verify remapSpotToRoi preserves exact pixel center and exact pixel radius
      const remapped = remapSpotToRoi(spot, 9000, 6000, roi!);
      expect(roi!.rx0 + remapped.targetX * roi!.rw).toBeCloseTo(spot.targetX * 9000, 5);
      expect(roi!.ry0 + remapped.targetY * roi!.rh).toBeCloseTo(spot.targetY * 6000, 5);
      expect(remapped.radius * roi!.rh).toBeCloseTo(spot.radius * 6000, 5);
    });

    it("caps giant full-frame freehand remove brushstrokes strictly within MAX_RETOUCH_ROI_PIXELS (<= 16 MB)", () => {
      const giantBrush = clampSpotRemoval({
        id: "rm-giant",
        mode: "remove",
        targetX: 0.5,
        targetY: 0.5,
        radius: 0.08,
        feather: 20,
        opacity: 100,
        points: [
          [0.15, 0.2],
          [0.5, 0.5],
          [0.85, 0.8],
        ],
      });

      const roi = computeRemoveSpotRoiPx(9000, 6000, giantBrush);
      expect(roi).not.toBeNull();
      expect(roi!.workW * roi!.workH).toBeLessThanOrEqual(MAX_RETOUCH_ROI_PIXELS);
      expect(roi!.workW).toBeGreaterThanOrEqual(64);
      expect(roi!.workH).toBeGreaterThanOrEqual(64);
    });

    it("merges overlapping remove ROIs into one cluster while keeping distant spots independent", () => {
      const s1 = clampSpotRemoval({ id: "a", mode: "remove", targetX: 0.2, targetY: 0.2, radius: 0.015 });
      const s2 = clampSpotRemoval({ id: "b", mode: "remove", targetX: 0.21, targetY: 0.21, radius: 0.015 });
      const s3 = clampSpotRemoval({ id: "c", mode: "remove", targetX: 0.85, targetY: 0.8, radius: 0.015 });

      const clusters = mergeOverlappingRemoveSpotRois(9000, 6000, [s1, s2, s3]);
      expect(clusters).toHaveLength(2);
      expect(clusters[0].spots.map((s) => s.id)).toEqual(["a", "b"]);
      expect(clusters[1].spots.map((s) => s.id)).toEqual(["c"]);
      const totalPixels = clusters.reduce((acc, c) => acc + c.roi.workW * c.roi.workH, 0);
      expect(totalPixels).toBeLessThan(2_000_000); // < 8 MB total on 54 MP image!
    });

    it("removes circular and polyline blemishes cleanly via local-ROI PatchMatch while leaving exterior pixels untouched", () => {
      const w = 512;
      const h = 512;
      const rgba = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          rgba[i] = 180 + ((x + y) % 6);
          rgba[i + 1] = 198 + ((x * 2) % 5);
          rgba[i + 2] = 224;
          rgba[i + 3] = 255;
        }
      }
      const cleanBaseline = new Uint8ClampedArray(rgba);

      // Paint a dark circular blemish at (128, 128) (radius 8px)
      for (let y = 120; y <= 136; y++) {
        for (let x = 120; x <= 136; x++) {
          if ((x - 128) ** 2 + (y - 128) ** 2 <= 64) {
            const i = (y * w + x) * 4;
            rgba[i] = 10;
            rgba[i + 1] = 12;
            rgba[i + 2] = 15;
          }
        }
      }
      // Paint a dark polyline blemish from (360, 360) to (390, 370)
      for (let y = 354; y <= 376; y++) {
        for (let x = 354; x <= 396; x++) {
          const t = Math.max(0, Math.min(1, ((x - 360) * 30 + (y - 360) * 10) / (30 * 30 + 10 * 10)));
          const px = 360 + 30 * t;
          const py = 360 + 10 * t;
          if ((x - px) ** 2 + (y - py) ** 2 <= 25) {
            const i = (y * w + x) * 4;
            rgba[i] = 14;
            rgba[i + 1] = 10;
            rgba[i + 2] = 18;
          }
        }
      }

      const circleSpot = clampSpotRemoval({
        id: "rm-circle",
        mode: "remove",
        targetX: 128 / w,
        targetY: 128 / h,
        radius: 12 / h,
        feather: 20,
        opacity: 100,
        seed: 777,
      });
      const polySpot = clampSpotRemoval({
        id: "rm-poly",
        mode: "remove",
        targetX: 375 / w,
        targetY: 365 / h,
        radius: 10 / h,
        feather: 20,
        opacity: 100,
        seed: 888,
        points: [
          [360 / w, 360 / h],
          [390 / w, 370 / h],
        ],
      });

      const { clusters, peakRoiPixels } = applyLocalRoiRemoveSpotsToRgba(rgba, w, h, [
        circleSpot,
        polySpot,
      ]);
      expect(clusters).toHaveLength(2);
      expect(peakRoiPixels).toBeLessThan(w * h * 0.45); // strictly local ROI, never full image!

      // Both blemishes are replaced cleanly with the warm sky background
      const cIdx = (128 * w + 128) * 4;
      expect(rgba[cIdx]).toBeGreaterThan(155);
      expect(rgba[cIdx + 1]).toBeGreaterThan(175);
      expect(rgba[cIdx + 2]).toBeGreaterThan(205);

      const pIdx = (365 * w + 375) * 4;
      expect(rgba[pIdx]).toBeGreaterThan(155);
      expect(rgba[pIdx + 1]).toBeGreaterThan(175);
      expect(rgba[pIdx + 2]).toBeGreaterThan(205);

      // Exterior pixel far outside both spots is 100% bit-for-bit untouched
      const extIdx = (40 * w + 450) * 4;
      expect(rgba[extIdx]).toBe(cleanBaseline[extIdx]);
      expect(rgba[extIdx + 1]).toBe(cleanBaseline[extIdx + 1]);
      expect(rgba[extIdx + 2]).toBe(cleanBaseline[extIdx + 2]);
    });
  });
});
