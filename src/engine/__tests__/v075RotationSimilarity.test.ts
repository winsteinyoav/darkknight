import { describe, expect, it } from "vitest";
import {
  clusterPhotoDuplicates,
  computeDHash64,
  computeRotationFingerprint,
  hammingDistance64,
  rotationFingerprintDistance,
  type PerceptualHashEntry,
} from "../perceptualHash";

function renderSyntheticSceneRgba(
  w: number,
  h: number,
  seed: number,
  deg: number,
  panX = 0,
  panY = 0,
  tint: readonly [number, number, number] = [1.0, 0.96, 0.92]
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(w * h * 4);
  const cx = (w - 1) * 0.5;
  const cy = (h - 1) * 0.5;
  const rad = (deg * Math.PI) / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx + panX;
      const dy = y - cy + panY;
      const sx = (dx * cosA - dy * sinA) / (w * 0.5);
      const sy = (dx * sinA + dy * cosA) / (h * 0.5);

      const horizon = 0.12 * Math.sin(sx * 2.1 + seed * 1.3) + 0.05 * Math.cos(seed);
      const isSky = sy < horizon;
      const base = isSky ? 185 - (sy + 1) * 35 : 70 + (sy - horizon) * 65;
      const ridge =
        42 * Math.sin(sx * 3.4 + seed * 2.7) * Math.cos(sy * 2.9 + seed * 1.9);
      const tower =
        Math.abs(sx - 0.35 * Math.sin(seed * 1.7)) < 0.22 && sy > -0.55 && sy < 0.45
          ? 55
          : 0;
      const sunD2 =
        (sx + 0.45 * Math.cos(seed * 2.3)) ** 2 + (sy + 0.45) ** 2;
      const sun = sunD2 < 0.09 ? 65 : 0;

      const l = Math.max(10, Math.min(245, base + ridge + tower + sun));
      const r = Math.max(0, Math.min(255, Math.round(l * tint[0] + (isSky ? 12 : 20))));
      const g = Math.max(0, Math.min(255, Math.round(l * tint[1] + (isSky ? 18 : 10))));
      const b = Math.max(0, Math.min(255, Math.round(l * tint[2] + (isSky ? 38 : -12))));

      const o = (y * w + x) * 4;
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = 255;
    }
  }
  return rgba;
}

describe("v0.75.0 rotation-tolerant perceptual similarity", () => {
  it("groups slightly rotated similar retakes (±3.5°..±12° and tilted+panned) within Balanced (10)", () => {
    const w = 48;
    const h = 32;
    const base = renderSyntheticSceneRgba(w, h, 1, 0);
    const fp0 = computeRotationFingerprint(base, w, h);
    const h0 = computeDHash64(base, w, h);

    // Confirm why legacy 0° dHash misses tilted retakes (~10°):
    const rot10 = renderSyntheticSceneRgba(w, h, 1, 10);
    const legacyDist10 = hammingDistance64(h0, computeDHash64(rot10, w, h));
    expect(legacyDist10).toBeGreaterThanOrEqual(8);

    for (const deg of [-11.5, -8, -5, -3.5, 4, 6.5, 9.5, 11.5]) {
      const rot = renderSyntheticSceneRgba(w, h, 1, deg);
      const fpRot = computeRotationFingerprint(rot, w, h);
      const m = rotationFingerprintDistance(fp0, fpRot, { allowTemporalBoost: false });
      expect(m.dist, `tilt ${deg}° should match <= 10`).toBeLessThanOrEqual(10);
    }

    // Combined tilt (7.5°) + minor handheld pan
    const tiltedPanned = renderSyntheticSceneRgba(w, h, 1, 7.5, 1.0, -0.7);
    const fpTp = computeRotationFingerprint(tiltedPanned, w, h);
    const mTp = rotationFingerprintDistance(fp0, fpTp, { allowTemporalBoost: false });
    expect(mTp.dist).toBeLessThanOrEqual(10);
  });

  it("clusters rotated retakes as a Burst (never Duplicate) while keeping unrelated scenes separate", () => {
    const w = 48;
    const h = 32;
    const base = renderSyntheticSceneRgba(w, h, 3, 0);
    const tilted = renderSyntheticSceneRgba(w, h, 3, 8.0);
    const other = renderSyntheticSceneRgba(w, h, 14, 0, 0, 0, [0.9, 1.0, 0.95]);

    const entries: PerceptualHashEntry[] = [
      {
        photoId: "shot-a",
        hash: computeDHash64(base, w, h),
        fingerprint: computeRotationFingerprint(base, w, h),
        capturedAtMs: Date.parse("2026-06-01T10:00:00Z"),
        width: 4000,
        height: 2667,
        rating: 0,
        flag: "none",
      },
      {
        photoId: "shot-b-tilted",
        hash: computeDHash64(tilted, w, h),
        fingerprint: computeRotationFingerprint(tilted, w, h),
        capturedAtMs: Date.parse("2026-06-01T10:00:04Z"),
        width: 4000,
        height: 2667,
        rating: 0,
        flag: "none",
      },
      {
        photoId: "shot-c-unrelated",
        hash: computeDHash64(other, w, h),
        fingerprint: computeRotationFingerprint(other, w, h),
        capturedAtMs: Date.parse("2026-06-01T10:00:07Z"),
        width: 4000,
        height: 2667,
        rating: 0,
        flag: "none",
      },
    ];

    const groups = clusterPhotoDuplicates(entries, 10);
    expect(groups).toHaveLength(1);
    expect(groups[0].kind).toBe("burst");
    expect(groups[0].photoIds).toEqual(["shot-a", "shot-b-tilted"]);
  });

  it("rejects unrelated scenes, warm-vs-cool chroma shifts, aspect-ratio mismatches, and low-entropy skies", () => {
    const w = 48;
    const h = 32;
    const sceneA = renderSyntheticSceneRgba(w, h, 1, 0);
    const sceneB = renderSyntheticSceneRgba(w, h, 7, 5, 0, 0, [0.92, 0.98, 1.0]);
    const sceneC = renderSyntheticSceneRgba(w, h, 19, -7, 0, 0, [1.0, 0.9, 0.85]);

    const fpA = computeRotationFingerprint(sceneA, w, h);
    const fpB = computeRotationFingerprint(sceneB, w, h);
    const fpC = computeRotationFingerprint(sceneC, w, h);

    expect(rotationFingerprintDistance(fpA, fpB, { allowTemporalBoost: false }).dist).toBeGreaterThan(14);
    expect(rotationFingerprintDistance(fpA, fpC, { allowTemporalBoost: false }).dist).toBeGreaterThan(14);

    // Same structure, completely opposite color temperature (golden sunset vs deep blue twilight)
    const warm = renderSyntheticSceneRgba(w, h, 1, 0, 0, 0, [1.35, 0.88, 0.4]);
    const cool = renderSyntheticSceneRgba(w, h, 1, 3, 0, 0, [0.45, 0.82, 1.35]);
    const fpWarm = computeRotationFingerprint(warm, w, h);
    const fpCool = computeRotationFingerprint(cool, w, h);
    expect(rotationFingerprintDistance(fpWarm, fpCool, { allowTemporalBoost: false }).dist).toBe(64);

    // Portrait vs landscape aspect-ratio veto
    const portrait = renderSyntheticSceneRgba(32, 48, 1, 0);
    const fpPortrait = computeRotationFingerprint(portrait, 32, 48);
    expect(rotationFingerprintDistance(fpA, fpPortrait, { allowTemporalBoost: false }).dist).toBe(64);

    // Low-entropy dark/blank frames must not falsely cluster
    const flat1 = new Uint8ClampedArray(w * h * 4);
    const flat2 = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      flat1[i * 4] = flat1[i * 4 + 1] = flat1[i * 4 + 2] = 20;
      flat1[i * 4 + 3] = 255;
      flat2[i * 4] = flat2[i * 4 + 1] = flat2[i * 4 + 2] = 35;
      flat2[i * 4 + 3] = 255;
    }
    const fpF1 = computeRotationFingerprint(flat1, w, h);
    const fpF2 = computeRotationFingerprint(flat2, w, h);
    expect(fpF1.isLowEntropy).toBe(true);
    expect(fpF2.isLowEntropy).toBe(true);
    expect(rotationFingerprintDistance(fpF1, fpF2, { allowTemporalBoost: false }).dist).toBe(64);
  });

  it("applies -2 temporal burst boost only for <=20s consecutive retakes with matching chroma and never promotes to duplicate", () => {
    const w = 48;
    const h = 32;
    const base = renderSyntheticSceneRgba(w, h, 2, 0);
    const drifted = renderSyntheticSceneRgba(w, h, 2, 11.0, 2.0, 0);
    const fp0 = computeRotationFingerprint(base, w, h);
    const fp1 = computeRotationFingerprint(drifted, w, h);

    const noTime = rotationFingerprintDistance(fp0, fp1, { allowTemporalBoost: false });
    const t0 = Date.parse("2026-06-01T12:00:00Z");
    const withNearTime = rotationFingerprintDistance(fp0, fp1, {
      capturedAtMsA: t0,
      capturedAtMsB: t0 + 5_000,
      allowTemporalBoost: true,
    });
    const withFarTime = rotationFingerprintDistance(fp0, fp1, {
      capturedAtMsA: t0,
      capturedAtMsB: t0 + 90_000,
      allowTemporalBoost: true,
    });

    if (noTime.visualDist > 5 && noTime.visualDist < 64) {
      expect(withNearTime.dist).toBe(Math.max(5, noTime.visualDist - 2));
      expect(withNearTime.isDuplicate).toBe(false);
    }
    expect(withFarTime.dist).toBe(noTime.visualDist);
  });

  it("uses bounded-diameter complete-linkage to stop transitive A—B—C panning chain drift", () => {
    const w = 48;
    const h = 32;
    // Progressive horizontal pan: consecutive neighbors are close, endpoints are far apart
    const imgs = [0, 3.0, 6.0, 9.5, 13.0].map((px) => renderSyntheticSceneRgba(w, h, 5, 0, px, 0));
    const fps = imgs.map((img) => computeRotationFingerprint(img, w, h));
    const entries: PerceptualHashEntry[] = imgs.map((img, i) => ({
      photoId: `pan-${i}`,
      hash: computeDHash64(img, w, h),
      fingerprint: fps[i],
      width: 4000,
      height: 2667,
      rating: 0,
      flag: "none",
    }));

    const groups = clusterPhotoDuplicates(entries, 10);
    // Complete-linkage guarantees no single cluster exceeds diameter <= 12 (threshold + 2)
    for (const g of groups) {
      expect(g.maxHammingDistance).toBeLessThanOrEqual(12);
    }
    // Verify the first and last heavily panned frames are not chained into the same cluster
    const endDist = rotationFingerprintDistance(fps[0], fps[4], { allowTemporalBoost: false }).dist;
    if (endDist > 12) {
      const shared = groups.some(
        (g) => g.photoIds.includes("pan-0") && g.photoIds.includes("pan-4")
      );
      expect(shared).toBe(false);
    }
  });
});
