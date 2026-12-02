import { describe, expect, it } from "vitest";
import {
  applyContentAwareFillRgba,
  applyPetEyeRgba,
  applyRedEyeRgba,
  findSmartSpotSource,
} from "../retouchFill";
import { clampSpotRemoval, MAX_SPOTS } from "../../types/editsCurveSpot";

describe("v0.51.0: Non-Generative PatchMatch Fill, Red-Eye, Pet-Eye & Smart Auto-Source", () => {
  it("removes a dark blemish on textured stripes via deterministic PatchMatch content-aware fill", () => {
    const w = 96;
    const h = 96;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        // Clean textured warm sky background
        rgba[idx] = 175 + ((x + y) % 8);
        rgba[idx + 1] = 195 + ((x * 2) % 6);
        rgba[idx + 2] = 225;
        rgba[idx + 3] = 255;
      }
    }
    // Paint a dark circular blemish in the center (48, 48)
    for (let y = 42; y <= 54; y++) {
      for (let x = 42; x <= 54; x++) {
        if ((x - 48) ** 2 + (y - 48) ** 2 <= 36) {
          const idx = (y * w + x) * 4;
          rgba[idx] = 12;
          rgba[idx + 1] = 14;
          rgba[idx + 2] = 18;
        }
      }
    }

    const spot = clampSpotRemoval({
      id: "rm-1",
      mode: "remove",
      targetX: 0.5,
      targetY: 0.5,
      radius: 0.09,
      feather: 20,
      opacity: 100,
      seed: 12345,
    });
    const out1 = new Uint8ClampedArray(rgba);
    const out2 = new Uint8ClampedArray(rgba);
    applyContentAwareFillRgba(out1, w, h, spot);
    applyContentAwareFillRgba(out2, w, h, spot);

    // Deterministic across runs
    expect(out1).toEqual(out2);
    // Center blemish replaced cleanly with surrounding sky color
    const ci = (48 * w + 48) * 4;
    expect(out1[ci]).toBeGreaterThan(150);
    expect(out1[ci + 1]).toBeGreaterThan(170);
    expect(out1[ci + 2]).toBeGreaterThan(200);
  });

  it("corrects human Red-Eye while preserving white specular catchlights", () => {
    const w = 64;
    const h = 64;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        rgba[idx] = 225;
        rgba[idx + 1] = 35;
        rgba[idx + 2] = 32;
        rgba[idx + 3] = 255;
      }
    }
    // White catchlight pixel at (30, 30)
    const catchIdx = (30 * w + 30) * 4;
    rgba[catchIdx] = 248;
    rgba[catchIdx + 1] = 248;
    rgba[catchIdx + 2] = 248;

    applyRedEyeRgba(
      rgba,
      w,
      h,
      clampSpotRemoval({ id: "re-1", mode: "redeye", targetX: 0.5, targetY: 0.5, radius: 0.12, feather: 10, opacity: 100 })
    );

    const centerIdx = (32 * w + 32) * 4;
    expect(rgba[centerIdx]).toBeLessThan(60); // Red flash neutralized & darkened
    expect(rgba[catchIdx]).toBe(248); // White catchlight preserved untouched
  });

  it("suppresses bright Pet-Eye tapetum glare and adds optional natural catchlight", () => {
    const w = 64;
    const h = 64;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      // Bright green-yellow pet tapetum flash reflection
      rgba[i * 4] = 175;
      rgba[i * 4 + 1] = 242;
      rgba[i * 4 + 2] = 90;
      rgba[i * 4 + 3] = 255;
    }

    applyPetEyeRgba(
      rgba,
      w,
      h,
      clampSpotRemoval({ id: "pe-1", mode: "peteye", targetX: 0.5, targetY: 0.5, radius: 0.14, feather: 15, opacity: 100, eyeCatchlight: true })
    );

    const centerIdx = (32 * w + 32) * 4;
    expect(rgba[centerIdx + 1]).toBeLessThan(45); // Green glare crushed to natural dark pupil
    expect(MAX_SPOTS).toBe(64);
  });

  it("findSmartSpotSource avoids high-contrast dark obstacle and picks clean matching donor", () => {
    const w = 100;
    const h = 100;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        // Right half has a dark black wall; left half is uniform clean light gray
        const v = x > 54 ? 15 : 200;
        rgba[idx] = v;
        rgba[idx + 1] = v;
        rgba[idx + 2] = v;
        rgba[idx + 3] = 255;
      }
    }
    const { sourceX, sourceY } = findSmartSpotSource(rgba, w, h, 0.45, 0.5, 0.03);
    const sx = Math.round(sourceX * (w - 1));
    const sy = Math.round(sourceY * (h - 1));
    expect(sourceX).toBeLessThan(0.54);
    expect(rgba[(sy * w + sx) * 4]).toBeGreaterThan(180); // Picks clean light donor, never dark wall
  });

  it("v0.53.0 stabilization fuzz: handles 0x0, 1x1, 3x3 buffers and NaN/Infinity spot parameters without throwing", () => {
    const wildSpot = clampSpotRemoval({
      id: "",
      mode: "remove",
      targetX: Number.NaN,
      targetY: Number.POSITIVE_INFINITY,
      sourceX: Number.NEGATIVE_INFINITY,
      sourceY: 999,
      radius: -5,
      feather: Number.NaN,
      opacity: 0,
      seed: Number.NaN,
      eyeDarken: Number.POSITIVE_INFINITY,
    });
    for (const [w, h] of [[0, 0], [1, 1], [3, 3], [8, 8]] as const) {
      const buf = new Uint8ClampedArray(w * h * 4).fill(128);
      expect(() => applyContentAwareFillRgba(buf, w, h, wildSpot)).not.toThrow();
      expect(() => applyRedEyeRgba(buf, w, h, { ...wildSpot, mode: "redeye" })).not.toThrow();
      expect(() => applyPetEyeRgba(buf, w, h, { ...wildSpot, mode: "peteye" })).not.toThrow();
      if (w > 0 && h > 0) {
        const src = findSmartSpotSource(buf, w, h, Number.NaN, Number.POSITIVE_INFINITY, -1);
        expect(Number.isFinite(src.sourceX)).toBe(true);
        expect(Number.isFinite(src.sourceY)).toBe(true);
      }
    }
  });
});
