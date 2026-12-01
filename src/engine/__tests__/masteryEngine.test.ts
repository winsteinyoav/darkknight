import { describe, expect, it } from "vitest";
import {
  DEFAULT_IDENTITY_CURVE,
  EditSettings,
  SpotRemoval,
  applyClipboardToEdits,
  areEditsEqual,
  buildClipboardEdits,
  createDefaultEditSettings,
  hasEdits,
  isIdentityCurve,
  normalizeEditSettings,
  sanitizeCurvePoints,
} from "../../types/darkknight";
import {
  applyCameraCalibrationToRgb,
  applyEditSettingsToRgb,
  applyFullPipelineToRgba,
  buildPointCurveLutFloat,
  buildPointCurveLutRgba8,
  computeCalibrationMatrixColMajor,
  computeCalibrationMatrixRowMajor,
  evaluateMonotonicSpline,
  parseDkPresetFile,
  scalePresetEdits,
  serializeDkPresetFile,
} from "../colorPipeline";

describe("Sprint 7 Mastery Engine — Schema, Curves, Calibration, Spots & Presets", () => {
  describe("Backward-Compatible Schema & Clipboard", () => {
    it("upgrades legacy Sprint 1–6 partial edits with identity curves, empty spots, and zero calibration", () => {
      const legacy = normalizeEditSettings({
        exposure: 0.75,
        contrast: 15,
      } as Partial<EditSettings>);

      expect(isIdentityCurve(legacy.pointCurveRgb)).toBe(true);
      expect(isIdentityCurve(legacy.pointCurveRed)).toBe(true);
      expect(isIdentityCurve(legacy.pointCurveGreen)).toBe(true);
      expect(isIdentityCurve(legacy.pointCurveBlue)).toBe(true);
      expect(legacy.pointCurveRgb).toEqual(DEFAULT_IDENTITY_CURVE);
      expect(legacy.spots).toEqual([]);
      expect(legacy.calShadowTint).toBe(0);
      expect(legacy.calBlueHue).toBe(0);
      expect(legacy.calBlueSat).toBe(0);
    });

    it("detects Sprint 7 edits in hasEdits() and areEditsEqual()", () => {
      const base = createDefaultEditSettings();
      expect(hasEdits(base)).toBe(false);

      const withCurve = normalizeEditSettings({
        ...base,
        pointCurveRgb: [
          { x: 0, y: 0.15 },
          { x: 1, y: 1 },
        ],
      });
      expect(hasEdits(withCurve)).toBe(true);
      expect(areEditsEqual(base, withCurve)).toBe(false);

      const withCal = normalizeEditSettings({ ...base, calBlueHue: -40 });
      expect(hasEdits(withCal)).toBe(true);
      expect(areEditsEqual(base, withCal)).toBe(false);

      const withSpot = normalizeEditSettings({
        ...base,
        spots: [
          {
            id: "spot-1",
            mode: "heal",
            targetX: 0.4,
            targetY: 0.5,
            sourceX: 0.47,
            sourceY: 0.47,
            radius: 0.03,
            feather: 50,
            opacity: 100,
          },
        ],
      });
      expect(hasEdits(withSpot)).toBe(true);
      expect(areEditsEqual(base, withSpot)).toBe(false);
    });

    it("copies and pastes toneCurve point curves, calibration, and spots with fresh spot UUIDs", () => {
      const src = normalizeEditSettings({
        ...createDefaultEditSettings(),
        pointCurveBlue: [
          { x: 0, y: 0.2 },
          { x: 1, y: 1 },
        ],
        calRedHue: 25,
        calBlueSat: 60,
        spots: [
          {
            id: "orig-spot-uuid",
            mode: "clone",
            targetX: 0.3,
            targetY: 0.3,
            sourceX: 0.6,
            sourceY: 0.6,
            radius: 0.04,
            feather: 30,
            opacity: 90,
          },
        ],
      });

      const copied = buildClipboardEdits(
        src,
        [],
        ["toneCurve", "calibration", "spots"]
      );
      const pasted = applyClipboardToEdits(createDefaultEditSettings(), {
        sourcePhotoId: "p1",
        sourcePhotoName: "a.jpg",
        selectedKeys: [],
        selectedGroups: ["toneCurve", "calibration", "spots"],
        edits: copied,
      });

      expect(pasted.pointCurveBlue[0].y).toBeCloseTo(0.2, 4);
      expect(pasted.calRedHue).toBe(25);
      expect(pasted.calBlueSat).toBe(60);
      expect(pasted.spots).toHaveLength(1);
      expect(pasted.spots[0].id).not.toBe("orig-spot-uuid");
      expect(pasted.spots[0].mode).toBe("clone");
    });
  });

  describe("Fritsch–Carlson Monotonic Cubic Hermite Spline & 256-Entry LUT", () => {
    it("is strictly monotonic with zero overshoot on steep S-curves", () => {
      const steepPts = sanitizeCurvePoints([
        { x: 0, y: 0 },
        { x: 0.3, y: 0.05 },
        { x: 0.35, y: 0.9 },
        { x: 1, y: 1 },
      ]);

      let prev = -1;
      for (let i = 0; i <= 255; i++) {
        const y = evaluateMonotonicSpline(steepPts, i / 255);
        expect(y).toBeGreaterThanOrEqual(prev - 1e-6);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(y).toBeLessThanOrEqual(1);
        prev = y;
      }
    });

    it("lifts matte blacks from 0 to ~51/255 in both 256-LUT and full RGBA pipeline", () => {
      const liftedRgb = [
        { x: 0, y: 0.2 },
        { x: 1, y: 1 },
      ];
      const lut8 = buildPointCurveLutRgba8(
        liftedRgb,
        DEFAULT_IDENTITY_CURVE,
        DEFAULT_IDENTITY_CURVE,
        DEFAULT_IDENTITY_CURVE
      );
      expect(lut8.length).toBe(256 * 4);
      expect(lut8[0]).toBe(51);
      expect(lut8[1]).toBe(51);
      expect(lut8[2]).toBe(51);
      expect(lut8[3]).toBe(255);

      const src = new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255]);
      const dst = new Uint8ClampedArray(8);
      applyFullPipelineToRgba(
        src,
        2,
        1,
        dst,
        2,
        1,
        normalizeEditSettings({
          ...createDefaultEditSettings(),
          pointCurveRgb: liftedRgb,
        })
      );
      expect(dst[0]).toBeGreaterThanOrEqual(50);
      expect(dst[0]).toBeLessThanOrEqual(52);
      expect(dst[4]).toBe(255);
    });

    it("composes RGB master curve followed by per-channel Red/Green/Blue curves", () => {
      const lutF = buildPointCurveLutFloat(
        DEFAULT_IDENTITY_CURVE,
        DEFAULT_IDENTITY_CURVE,
        DEFAULT_IDENTITY_CURVE,
        [
          { x: 0, y: 0.3 },
          { x: 1, y: 1 },
        ]
      );
      // Black input (index 0): R=0, G=0, B=0.3
      expect(lutF[0]).toBeCloseTo(0, 4);
      expect(lutF[1]).toBeCloseTo(0, 4);
      expect(lutF[2]).toBeCloseTo(0.3, 4);
    });
  });

  describe("White-Preserving Camera Color Calibration", () => {
    it("keeps pure white (1,1,1) and mid-gray (0.5,0.5,0.5) neutral while shifting blue toward cyan", () => {
      const edits = normalizeEditSettings({
        ...createDefaultEditSettings(),
        calBlueHue: -100,
        calBlueSat: 80,
      });

      const [wr, wg, wb] = applyCameraCalibrationToRgb(1, 1, 1, edits);
      expect(wr).toBeCloseTo(1, 4);
      expect(wg).toBeCloseTo(1, 4);
      expect(wb).toBeCloseTo(1, 4);

      const [gr, gg, gb] = applyCameraCalibrationToRgb(0.5, 0.5, 0.5, edits);
      expect(Math.abs(gr - gg)).toBeLessThan(1e-4);
      expect(Math.abs(gg - gb)).toBeLessThan(1e-4);
      expect(gr).toBeCloseTo(0.5, 4);

      const [br, bg, bb] = applyCameraCalibrationToRgb(0, 0, 1, edits);
      expect(bg).toBeGreaterThan(0.15); // Blue shifted visibly toward cyan
      expect(bb).toBeGreaterThan(0.9);
      expect(br).toBeLessThan(0.05);
    });

    it("preserves pure white even with Shadow Tint +100 and produces exact WebGL col-major transpose", () => {
      const edits = normalizeEditSettings({
        ...createDefaultEditSettings(),
        calShadowTint: 100,
        calRedHue: 60,
        calGreenHue: -50,
        calBlueHue: -80,
        calRedSat: 40,
      });

      const [wr, wg, wb] = applyEditSettingsToRgb(1, 1, 1, edits);
      expect(wr).toBeCloseTo(1, 4);
      expect(wg).toBeCloseTo(1, 4);
      expect(wb).toBeCloseTo(1, 4);

      // Dark shadows get magenta tint (R and B > G)
      const [sr, sg, sb] = applyCameraCalibrationToRgb(0.1, 0.1, 0.1, {
        ...createDefaultEditSettings(),
        calShadowTint: 100,
      });
      expect(sr).toBeGreaterThan(sg);
      expect(sb).toBeGreaterThan(sg);

      const rm = computeCalibrationMatrixRowMajor(edits);
      const cm = computeCalibrationMatrixColMajor(edits);
      expect(cm[0]).toBeCloseTo(rm[0], 6);
      expect(cm[1]).toBeCloseTo(rm[3], 6);
      expect(cm[2]).toBeCloseTo(rm[6], 6);
      expect(cm[3]).toBeCloseTo(rm[1], 6);
      expect(cm[4]).toBeCloseTo(rm[4], 6);
      expect(cm[5]).toBeCloseTo(rm[7], 6);
      expect(cm[6]).toBeCloseTo(rm[2], 6);
      expect(cm[7]).toBeCloseTo(rm[5], 6);
      expect(cm[8]).toBeCloseTo(rm[8], 6);
    });
  });

  describe("Spot Removal — Clone & Heal Pixel Transfer", () => {
    function makeSplitImage(w: number, h: number): Uint8ClampedArray {
      const buf = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          // Left half bright red (220, 40, 40), right half bright blue (30, 60, 220)
          if (x < w / 2) {
            buf[i] = 220;
            buf[i + 1] = 40;
            buf[i + 2] = 40;
          } else {
            buf[i] = 30;
            buf[i + 1] = 60;
            buf[i + 2] = 220;
          }
          buf[i + 3] = 255;
        }
      }
      return buf;
    }

    it("copies source pixels directly into target radius in clone mode while leaving distant pixels unchanged", () => {
      const w = 100, h = 100;
      const src = makeSplitImage(w, h);
      const dst = new Uint8ClampedArray(w * h * 4);

      const cloneSpot: SpotRemoval = {
        id: "spot-clone-1",
        mode: "clone",
        targetX: 0.25,
        targetY: 0.5,
        sourceX: 0.75,
        sourceY: 0.5,
        radius: 0.1,
        feather: 0,
        opacity: 100,
      };

      applyFullPipelineToRgba(
        src,
        w,
        h,
        dst,
        w,
        h,
        normalizeEditSettings({
          ...createDefaultEditSettings(),
          spots: [cloneSpot],
        })
      );

      // Center of target (25, 50) should now be blue from right half
      const tgtIdx = (50 * w + 25) * 4;
      expect(dst[tgtIdx]).toBeLessThan(50);
      expect(dst[tgtIdx + 2]).toBeGreaterThan(200);

      // Distant pixel (5, 5) on left half must stay untouched red
      const farIdx = (5 * w + 5) * 4;
      expect(dst[farIdx]).toBe(220);
      expect(dst[farIdx + 1]).toBe(40);
      expect(dst[farIdx + 2]).toBe(40);
    });

    it("matches target ring brightness & color cast in heal mode", () => {
      const w = 100, h = 100;
      const src = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          // Left half dark gray (60), right half bright gray (180), dark blemish dot at (25, 50)
          const isBlemish = Math.hypot(x - 25, y - 50) <= 3;
          const v = isBlemish ? 10 : x < 50 ? 60 : 180;
          src[i] = v;
          src[i + 1] = v;
          src[i + 2] = v;
          src[i + 3] = 255;
        }
      }
      const dst = new Uint8ClampedArray(w * h * 4);

      applyFullPipelineToRgba(
        src,
        w,
        h,
        dst,
        w,
        h,
        normalizeEditSettings({
          ...createDefaultEditSettings(),
          spots: [
            {
              id: "spot-heal-1",
              mode: "heal",
              targetX: 0.25,
              targetY: 0.5,
              sourceX: 0.75,
              sourceY: 0.5,
              radius: 0.08,
              feather: 20,
              opacity: 100,
            },
          ],
        })
      );

      // Healed pixel at (25, 50): source (180) + 0.80 * (tgtMean 60 - srcMean 180) = 180 - 96 = 84
      // (Far closer to target surrounding 60 than raw clone 180, and blemish 10 is gone!)
      const idx = (50 * w + 25) * 4;
      expect(dst[idx]).toBeGreaterThan(75);
      expect(dst[idx]).toBeLessThan(105);
    });

    it("ARCH-044: 8-point directional Spot Heal reduces rim-boundary MSE on an angled linear gradient by >= 40% vs 4-tap constant offset", () => {
      const w = 121;
      const h = 121;
      const src = new Uint8ClampedArray(w * h * 4);
      const cleanGrad = (x: number, y: number): number => {
        const u = x / (w - 1);
        const v = y / (h - 1);
        // Angled linear sky/skin illumination gradient on target side, flat patch on source side
        if (u < 0.42) return 0.45;
        return Math.min(1, Math.max(0, 0.22 + 0.58 * (0.72 * u + 0.69 * v)));
      };

      const targetX = 0.72;
      const targetY = 0.52;
      const sourceX = 0.22;
      const sourceY = 0.52;
      const radius = 0.14;

      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const v = Math.round(cleanGrad(x, y) * 255);
          src[i] = v;
          src[i + 1] = v;
          src[i + 2] = v;
          src[i + 3] = 255;
        }
      }

      const dst8pt = new Uint8ClampedArray(src.length);
      applyFullPipelineToRgba(
        src,
        w,
        h,
        dst8pt,
        w,
        h,
        normalizeEditSettings({
          ...createDefaultEditSettings(),
          spots: [
            {
              id: "spot-heal-8pt",
              mode: "heal",
              targetX,
              targetY,
              sourceX,
              sourceY,
              radius,
              feather: 0,
              opacity: 100,
            },
          ],
        }),
        { applyCrop: false }
      );

      // Compute baseline 4-tap constant offset (legacy 0.75 * (tgtMean - srcMean))
      const sampleClean = (u: number, v: number) =>
        cleanGrad(Math.round(u * (w - 1)), Math.round(v * (h - 1)));
      const tgtMean4 =
        0.25 *
        (sampleClean(targetX + radius, targetY) +
          sampleClean(targetX - radius, targetY) +
          sampleClean(targetX, targetY + radius) +
          sampleClean(targetX, targetY - radius));
      const srcMean4 =
        0.25 *
        (sampleClean(sourceX + radius, sourceY) +
          sampleClean(sourceX - radius, sourceY) +
          sampleClean(sourceX, sourceY + radius) +
          sampleClean(sourceX, sourceY - radius));
      const constShift4 = (tgtMean4 - srcMean4) * 0.75;

      // Measure rim-boundary MSE over the outer annular ring (0.70*R .. 0.96*R)
      let mse8pt = 0;
      let mse4tap = 0;
      let rimCount = 0;
      for (let y = 0; y < h; y++) {
        const v = y / (h - 1);
        for (let x = 0; x < w; x++) {
          const u = x / (w - 1);
          const dist = Math.hypot(u - targetX, v - targetY);
          if (dist < radius * 0.7 || dist > radius * 0.96) continue;
          const expected = cleanGrad(x, y);
          const healed8 = dst8pt[(y * w + x) * 4] / 255;
          const healed4 = Math.min(1, Math.max(0, 0.45 + constShift4));
          const e8 = healed8 - expected;
          const e4 = healed4 - expected;
          mse8pt += e8 * e8;
          mse4tap += e4 * e4;
          rimCount += 1;
        }
      }

      expect(rimCount).toBeGreaterThan(50);
      const reductionRatio = 1.0 - mse8pt / mse4tap;
      expect(reductionRatio).toBeGreaterThanOrEqual(0.4);
    });
  });

  describe("Preset Strength (0% / 100% / 150%) & .dkpreset JSON Import/Export", () => {
    it("scales preset edits proportionally at 0%, 100%, and 150% with clamping", () => {
      const presetEdits = normalizeEditSettings({
        ...createDefaultEditSettings(),
        temperature: 24,
        exposure: 0.4,
        contrast: 80,
        vibrance: 20,
        calBlueHue: -40,
        pointCurveRgb: [
          { x: 0, y: 0.1 },
          { x: 1, y: 1 },
        ],
      });

      const at0 = scalePresetEdits(presetEdits, 0);
      expect(hasEdits(at0)).toBe(false);
      expect(at0.temperature).toBe(0);
      expect(at0.exposure).toBe(0);
      expect(isIdentityCurve(at0.pointCurveRgb)).toBe(true);

      const at100 = scalePresetEdits(presetEdits, 100);
      expect(areEditsEqual(at100, presetEdits)).toBe(true);

      const at150 = scalePresetEdits(presetEdits, 150);
      expect(at150.temperature).toBe(36);
      expect(at150.exposure).toBeCloseTo(0.6, 2);
      expect(at150.contrast).toBe(100); // 80 * 1.5 = 120 -> clamped to 100
      expect(at150.vibrance).toBe(30);
      expect(at150.calBlueHue).toBe(-60);
      expect(at150.pointCurveRgb[0].y).toBeCloseTo(0.15, 4);
    });

    it("serializes and validates .dkpreset JSON files cleanly", () => {
      const presetEdits = normalizeEditSettings({
        ...createDefaultEditSettings(),
        temperature: 20,
        shadows: 30,
        calBlueSat: 45,
      });
      const fileObj = serializeDkPresetFile({
        name: "Golden Cinema",
        category: "Color",
        edits: presetEdits,
      });
      expect(fileObj.format).toBe("darkknight-preset");
      expect(fileObj.version).toBe(1);

      const parsed = parseDkPresetFile(JSON.stringify(fileObj));
      expect(parsed.name).toBe("Golden Cinema");
      expect(parsed.category).toBe("Color");
      expect(parsed.edits.temperature).toBe(20);
      expect(parsed.edits.calBlueSat).toBe(45);

      expect(() => parseDkPresetFile("{bad json")).toThrow();
      expect(() =>
        parseDkPresetFile(JSON.stringify({ format: "wrong", version: 1, name: "X", edits: {} }))
      ).toThrow();
      expect(() =>
        parseDkPresetFile(JSON.stringify({ format: "darkknight-preset", version: 2, name: "X", edits: {} }))
      ).toThrow();
      expect(() =>
        parseDkPresetFile(JSON.stringify({ format: "darkknight-preset", version: 1, name: "", edits: {} }))
      ).toThrow();
    });
  });
});
