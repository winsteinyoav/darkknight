import { beforeEach, describe, expect, it } from "vitest";
import { createDefaultEditSettings, PhotoRecord } from "../../types/darkknight";
import { computeDeepAutoEnhance } from "../../engine/sceneAutoEnhance";
import { applyFullPipelineToRgba } from "../../engine/colorPipeline";
import {
  INBOX_AUTO_LOOKS,
  InboxAutoLook,
  getAppliedAutoLook,
  getPreferredAutoLook,
  isPhotoEligibleForLookReapply,
  recordAppliedAutoLook,
  resetTriageAutoEnhanceStateForTests,
  setPreferredAutoLook,
  shapeInboxLookEdits,
} from "../triageAutoEnhance";

function makeRealisticWellExposedCameraPhoto(w = 64, h = 48): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = x / (w - 1);
      const v = y / (h - 1);
      let r: number;
      let g: number;
      let b: number;
      if (v < 0.35) {
        // Soft daylight sky gradient
        r = 125 + u * 45;
        g = 158 + u * 35;
        b = 205 + u * 25;
      } else if (v < 0.7) {
        // Midtone architectural & sunlit foliage scene
        r = 75 + u * 115;
        g = 90 + (1 - u) * 85;
        b = 68 + v * 55;
      } else {
        // Shadowed stone foreground
        r = 28 + u * 60;
        g = 30 + u * 55;
        b = 34 + u * 50;
      }
      const o = (y * w + x) << 2;
      buf[o] = Math.max(0, Math.min(255, Math.round(r)));
      buf[o + 1] = Math.max(0, Math.min(255, Math.round(g)));
      buf[o + 2] = Math.max(0, Math.min(255, Math.round(b)));
      buf[o + 3] = 255;
    }
  }
  return buf;
}

function meanRgbDelta(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  let sum = 0;
  const px = a.length >> 2;
  for (let i = 0; i < a.length; i += 4) {
    sum +=
      (Math.abs(a[i] - b[i]) +
        Math.abs(a[i + 1] - b[i + 1]) +
        Math.abs(a[i + 2] - b[i + 2])) /
      3;
  }
  return sum / Math.max(1, px);
}

function makePhoto(id: string, edits = createDefaultEditSettings()): PhotoRecord {
  return {
    id,
    filePath: `/shoot/${id}.cr3`,
    fileName: `${id}.CR3`,
    folderPath: "/shoot",
    fileSize: 20_000_000,
    width: 6000,
    height: 4000,
    format: "cr3",
    capturedAt: "2026-12-05T10:00:00Z",
    importedAt: "2026-12-05T10:00:00Z",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    exif: {
      cameraMake: "Canon",
      cameraModel: "EOS R50",
      lens: null,
      focalLength: 24,
      aperture: 4.5,
      shutterSpeed: "1/250",
      iso: 200,
    },
    edits,
  };
}

describe("v0.74.0 — Auto-Polish Look Visibility, Distinctness & Pipeline Look Re-Apply", () => {
  beforeEach(() => {
    resetTriageAutoEnhanceStateForTests();
  });

  it("produces 5 unmistakably distinct, visible Auto-Polish renders even on well-exposed photos", () => {
    const W = 64;
    const H = 48;
    const src = makeRealisticWellExposedCameraPhoto(W, H);
    const rendered = new Map<InboxAutoLook, Uint8ClampedArray>();
    const editsByLook = new Map<InboxAutoLook, ReturnType<typeof createDefaultEditSettings>>();

    for (const { key } of INBOX_AUTO_LOOKS) {
      const baseStyle = key === "bw" ? "balanced" : key;
      const deep = computeDeepAutoEnhance(src, W, H, createDefaultEditSettings(), baseStyle);
      const shaped = shapeInboxLookEdits(deep, key, src, W, H);
      editsByLook.set(key, shaped);
      const dst = new Uint8ClampedArray(W * H * 4);
      applyFullPipelineToRgba(src, W, H, dst, W, H, shaped);
      rendered.set(key, dst);
    }

    // 1. Balanced must be clearly visible vs raw original (not ~1 LSB invisible!)
    const balDelta = meanRgbDelta(src, rendered.get("balanced")!);
    expect(balDelta).toBeGreaterThanOrEqual(4.0);

    // 2. Vivid must visibly pop above Balanced & Original
    const vivDeltaFromOrig = meanRgbDelta(src, rendered.get("vivid")!);
    const vivDeltaFromBal = meanRgbDelta(rendered.get("balanced")!, rendered.get("vivid")!);
    expect(vivDeltaFromOrig).toBeGreaterThan(balDelta);
    expect(vivDeltaFromBal).toBeGreaterThanOrEqual(3.0);
    expect(editsByLook.get("vivid")!.contrast).toBeGreaterThan(editsByLook.get("balanced")!.contrast);
    expect(editsByLook.get("vivid")!.saturation).toBeGreaterThan(0);

    // 3. Filmic must apply authentic cinema grading (split toning + highlight rolloff + matte toe)
    const filmicEdits = editsByLook.get("filmic")!;
    expect(filmicEdits.splitShadowSat).toBeGreaterThanOrEqual(12);
    expect(filmicEdits.splitHighlightSat).toBeGreaterThanOrEqual(12);
    expect(filmicEdits.curveShadows).toBeGreaterThanOrEqual(10);
    expect(filmicEdits.curveHighlights).toBeLessThanOrEqual(-10);
    expect(meanRgbDelta(rendered.get("balanced")!, rendered.get("filmic")!)).toBeGreaterThanOrEqual(4.0);

    // 4. B&W must be pure monochrome with deep obsidian blacks & crisp contrast (not filmic lifted blacks!)
    const bwEdits = editsByLook.get("bw")!;
    expect(bwEdits.bwEnabled).toBe(true);
    expect(bwEdits.blacks).toBeLessThan(0);
    expect(bwEdits.contrast).toBeGreaterThanOrEqual(20);
    const bwDst = rendered.get("bw")!;
    for (let i = 0; i < bwDst.length; i += 4) {
      expect(Math.abs(bwDst[i] - bwDst[i + 1])).toBeLessThanOrEqual(1);
      expect(Math.abs(bwDst[i + 1] - bwDst[i + 2])).toBeLessThanOrEqual(1);
    }

    // 5. All 5 looks must have pairwise distinct rendered pixels
    for (let i = 0; i < INBOX_AUTO_LOOKS.length; i++) {
      for (let j = i + 1; j < INBOX_AUTO_LOOKS.length; j++) {
        const a = INBOX_AUTO_LOOKS[i].key;
        const b = INBOX_AUTO_LOOKS[j].key;
        expect(
          meanRgbDelta(rendered.get(a)!, rendered.get(b)!),
          `${a} vs ${b} should be visually distinct`
        ).toBeGreaterThanOrEqual(2.0);
      }
    }
  });

  it("tracks per-photo applied look honestly and protects manual Develop edits from Pipeline look switching", () => {
    const p1 = makePhoto("p1");
    const balEdits = { ...createDefaultEditSettings(), contrast: 14, vibrance: 14, curveLights: 10 };
    const p1Auto = { ...p1, edits: balEdits };
    recordAppliedAutoLook("p1", "balanced", balEdits);

    // Switching preferred look in Pipeline does NOT lie about what's currently on p1!
    setPreferredAutoLook("vivid");
    expect(getPreferredAutoLook()).toBe("vivid");
    expect(getAppliedAutoLook(p1Auto)).toBe("balanced");

    // p1 IS eligible to be re-polished to Vivid because its edits still match the recorded auto pass
    expect(isPhotoEligibleForLookReapply(p1Auto, "vivid")).toBe(true);
    expect(isPhotoEligibleForLookReapply(p1Auto, "balanced")).toBe(false);

    // If the user manually tweaks exposure in Develop, p1 is NO LONGER eligible for auto overwrite
    const p1Manual = { ...p1, edits: { ...balEdits, exposure: 0.85 } };
    expect(getAppliedAutoLook(p1Manual)).toBeNull();
    expect(isPhotoEligibleForLookReapply(p1Manual, "vivid")).toBe(false);

    // Approved/skipped photos are never touched by Pipeline look changes
    const p1Picked = { ...p1Auto, flag: "pick" as const };
    expect(isPhotoEligibleForLookReapply(p1Picked, "vivid")).toBe(false);
  });
});
