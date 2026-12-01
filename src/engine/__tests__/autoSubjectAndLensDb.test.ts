// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  AUTO_SUBJECT_OVERLAY_FLASH_MS,
  createAutoSubjectMaskFromBuffer,
  detectAutoSubjectMask,
  runAutoSubjectMaskClick,
} from "../autoSubjectMask";
import {
  BUILTIN_LENS_PROFILES,
  LENS_PROFILES_VERSION,
  matchLensProfile,
  normalizeLensName,
} from "../lensProfiles";
import { evaluateMaskAlphaPixel } from "../colorPipeline";
import { LensCorrectionsPanel } from "../../components/LensCorrectionsPanel";
import { MasksPanel } from "../../components/MasksPanel";
import { DEFAULT_LENS_CORRECTIONS } from "../../types/lensWatermark";
import { PhotoRecord, createDefaultEditSettings } from "../../types/darkknight";
import { createBrowserBackend } from "../../services/backend";
import { MediaCache } from "../../services/mediaCache";
import { DarkKnightProvider } from "../../store/useDarkKnightStore";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function buildSubjectScene(
  width: number,
  height: number,
  cxFrac: number,
  cyFrac: number,
  rxFrac: number,
  ryFrac: number,
  subjectRgb: [number, number, number],
  backdropRgb: [number, number, number]
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    const dy = (v - cyFrac) / ryFrac;
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const dx = (u - cxFrac) / rxFrac;
      const inside = dx * dx + dy * dy <= 1.0;
      const [r, g, b] = inside ? subjectRgb : backdropRgb;
      const off = (y * width + x) * 4;
      rgba[off] = r;
      rgba[off + 1] = g;
      rgba[off + 2] = b;
      rgba[off + 3] = 255;
    }
  }
  return rgba;
}

describe("AC-D15.3 / ARCH-064: One-Click < 12 ms Auto Mask Subject Detector", () => {
  it("localizes off-center chromatic subject in < 12 ms within <= 0.08 UV and uses colorRange intersect", () => {
    // Warm crimson subject at (0.62, 0.44) on cool dark slate backdrop
    const scene = buildSubjectScene(
      160,
      120,
      0.62,
      0.44,
      0.18,
      0.24,
      [216, 62, 54],
      [42, 68, 96]
    );

    // Warm JIT once, then measure
    detectAutoSubjectMask(scene, 160, 120, 0);
    const t0 = performance.now();
    const mask = detectAutoSubjectMask(scene, 160, 120, 0);
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(12);
    expect(mask.name).toBe("Auto Subject");
    expect(mask.type).toBe("radial");
    expect(mask.feather).toBe(45);
    expect(Math.abs(mask.centerX - 0.62)).toBeLessThanOrEqual(0.08);
    expect(Math.abs(mask.centerY - 0.44)).toBeLessThanOrEqual(0.08);
    expect(mask.radiusX).toBeGreaterThanOrEqual(0.14);
    expect(mask.radiusX).toBeLessThanOrEqual(0.44);
    expect(mask.radiusY).toBeGreaterThanOrEqual(0.14);
    expect(mask.radiusY).toBeLessThanOrEqual(0.44);
    expect(mask.intersect?.mode).toBe("colorRange");

    const subjectAlpha = evaluateMaskAlphaPixel(
      mask,
      0.62,
      0.44,
      216 / 255,
      62 / 255,
      54 / 255
    );
    const backdropAlpha = evaluateMaskAlphaPixel(
      mask,
      0.1,
      0.1,
      42 / 255,
      68 / 255,
      96 / 255
    );
    expect(subjectAlpha).toBeGreaterThan(0.85);
    expect(backdropAlpha).toBeLessThan(0.05);
  });

  it("localizes off-center monochrome/bright subject in < 12 ms within <= 0.08 UV and uses luminance intersect", () => {
    // Bright neutral subject at (0.38, 0.56) on dark charcoal neutral backdrop
    const scene = buildSubjectScene(
      160,
      120,
      0.38,
      0.56,
      0.17,
      0.22,
      [228, 230, 232],
      [34, 36, 38]
    );

    const t0 = performance.now();
    const mask = detectAutoSubjectMask(scene, 160, 120, 1);
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(12);
    expect(mask.name).toBe("Auto Subject");
    expect(mask.type).toBe("radial");
    expect(mask.feather).toBe(45);
    expect(Math.abs(mask.centerX - 0.38)).toBeLessThanOrEqual(0.08);
    expect(Math.abs(mask.centerY - 0.56)).toBeLessThanOrEqual(0.08);
    expect(mask.intersect?.mode).toBe("luminance");

    const subjectAlpha = evaluateMaskAlphaPixel(
      mask,
      0.38,
      0.56,
      228 / 255,
      230 / 255,
      232 / 255
    );
    const backdropAlpha = evaluateMaskAlphaPixel(
      mask,
      0.9,
      0.1,
      34 / 255,
      36 / 255,
      38 / 255
    );
    expect(subjectAlpha).toBeGreaterThan(0.85);
    expect(backdropAlpha).toBeLessThan(0.05);
  });

  it("handles null buffer fallback, 700 ms Ruby-Red overlay flash, and MasksPanel btn-auto-mask-subject", () => {
    vi.useFakeTimers();
    const fallback = createAutoSubjectMaskFromBuffer(null, 0);
    expect(fallback.name).toBe("Auto Subject");
    expect(fallback.type).toBe("radial");
    expect(fallback.feather).toBe(45);

    const updateEditPatch = vi.fn();
    const onSelectMask = vi.fn();
    const toggleMaskMode = vi.fn();
    const overlayVisibleRef = { current: false };
    const onToggleOverlay = vi.fn(() => {
      overlayVisibleRef.current = !overlayVisibleRef.current;
    });
    const flashTimerRef = { current: null as ReturnType<typeof setTimeout> | null };

    const created = runAutoSubjectMaskClick({
      masks: [],
      disabled: false,
      showMaskOverlay: false,
      maskMode: false,
      getBuffer: () => null,
      updateEditPatch,
      onSelectMask,
      toggleMaskMode,
      onToggleOverlay,
      flashTimerRef,
      overlayVisibleRef,
    });

    expect(created).not.toBeNull();
    expect(updateEditPatch).toHaveBeenCalledWith(
      { masks: [created] },
      "Add Auto Subject Mask",
      true
    );
    expect(onSelectMask).toHaveBeenCalledWith(created!.id);
    expect(toggleMaskMode).toHaveBeenCalledTimes(1);
    expect(onToggleOverlay).toHaveBeenCalledTimes(1);
    expect(overlayVisibleRef.current).toBe(true);

    vi.advanceTimersByTime(AUTO_SUBJECT_OVERLAY_FLASH_MS);
    expect(onToggleOverlay).toHaveBeenCalledTimes(2);
    expect(overlayVisibleRef.current).toBe(false);

    const onAddMask = vi.fn();
    render(
      React.createElement(MasksPanel, {
        masks: [],
        activeMaskId: null,
        showMaskOverlay: false,
        onAddMask,
        onSelectMask: vi.fn(),
        onToggleOverlay: vi.fn(),
        onToggleEnabled: vi.fn(),
        onToggleInverted: vi.fn(),
        onDuplicateMask: vi.fn(),
        onDeleteMask: vi.fn(),
        onChangeGeometry: vi.fn(),
        onChangeAdjustment: vi.fn(),
        onCommit: vi.fn(),
        onResetMaskAdjustments: vi.fn(),
      })
    );
    expect(screen.getByTestId("btn-auto-mask-sky")).toBeTruthy();
    const subjectBtn = screen.getByTestId("btn-auto-mask-subject");
    fireEvent.click(subjectBtn);
    expect(onAddMask).toHaveBeenCalledWith("radial");
  });
});

describe("AC-D15.4 / ARCH-065 / v0.30: Shared 18-Lens Optical Profile DB & Auto Profile UI", () => {
  it("loads all 18 canonical optical profiles from shared/lens_profiles.json and matches every profile cleanly", () => {
    expect(LENS_PROFILES_VERSION).toBe("0.30.0");
    expect(BUILTIN_LENS_PROFILES).toHaveLength(18);

    const ids = new Set(BUILTIN_LENS_PROFILES.map((p) => p.id));
    expect(ids.size).toBe(18);

    for (const profile of BUILTIN_LENS_PROFILES) {
      // Sorted focalPoints ascending
      for (let i = 1; i < profile.focalPoints.length; i++) {
        expect(profile.focalPoints[i].focalMm).toBeGreaterThan(
          profile.focalPoints[i - 1].focalMm
        );
      }

      const matched = matchLensProfile(
        profile.displayName,
        profile.focalPoints[0].focalMm
      );
      expect(matched).not.toBeNull();
      expect(matched!.profile.id).toBe(profile.id);
      expect(matched!.distortion).toBe(profile.focalPoints[0].distortion);
      expect(matched!.distortionK2).toBe(profile.focalPoints[0].distortionK2 ?? 0);
      expect(matched!.vignette).toBe(profile.focalPoints[0].vignette);
      expect(matched!.chromaticAberration).toBe(
        profile.focalPoints[0].chromaticAberration
      );
      expect(matched!.framingScale).toBeGreaterThan(0.5);
      expect(matched!.framingScale).toBeLessThan(2.0);
    }
  });

  it("interpolates Canon RF-S 18-45mm, Canon RF 16mm F2.8 STM, and SIGMA 18-50mm F2.8 DC DN with k2 & framingScale", () => {
    expect(normalizeLensName("  RF-S   18-45mm  F4.5-6.3  ")).toBe(
      "rf-s 18-45mm f4.5-6.3"
    );

    const r50 = matchLensProfile("RF-S18-45mm F4.5-6.3 IS STM", 35);
    expect(r50).not.toBeNull();
    expect(r50!.profile.id).toBe("canon-rfs-18-45");
    expect(r50!.distortion).toBe(-3);
    expect(r50!.distortionK2).toBe(2);
    expect(r50!.vignette).toBe(19);
    expect(r50!.chromaticAberration).toBe(7);
    expect(r50!.badgeLabel).toBe("Canon RF-S 18-45mm · 35mm");

    // Case + extra whitespace + space-stripped tolerance
    const messy = matchLensProfile("  canon   RF-S   18-45   IS STM ", 28);
    expect(messy?.profile.id).toBe("canon-rfs-18-45");
    expect(messy?.distortion).toBe(-10);
    expect(messy?.distortionK2).toBe(3);
    expect(messy?.vignette).toBe(20);
    expect(messy?.chromaticAberration).toBe(8);

    // Clamping below min (10mm -> 18mm) and above max (80mm -> 45mm)
    const belowMin = matchLensProfile("RF-S 18-45mm", 10);
    expect(belowMin?.distortion).toBe(-32);
    expect(belowMin?.distortionK2).toBe(12);
    expect(belowMin?.vignette).toBe(32);
    expect(belowMin?.chromaticAberration).toBe(14);

    const aboveMax = matchLensProfile("RF-S 18-45mm", 80);
    expect(aboveMax?.distortion).toBe(8);
    expect(aboveMax?.distortionK2).toBe(0);
    expect(aboveMax?.vignette).toBe(18);
    expect(aboveMax?.chromaticAberration).toBe(6);

    // Null focal length falls back to first focal point
    const noFocal = matchLensProfile("RF-S18-45mm F4.5-6.3 IS STM", null);
    expect(noFocal?.focalMm).toBe(18);
    expect(noFocal?.distortion).toBe(-32);
    expect(noFocal?.distortionK2).toBe(12);

    // New v0.30 Canon RF 16mm F2.8 STM (extreme barrel + positive k2 mustache)
    const rf16 = matchLensProfile("RF16mm F2.8 STM", 16);
    expect(rf16?.profile.id).toBe("canon-rf-16-28");
    expect(rf16?.distortion).toBe(-48);
    expect(rf16?.distortionK2).toBe(18);
    expect(rf16?.vignette).toBe(46);
    expect(rf16?.chromaticAberration).toBe(16);
    expect(rf16!.framingScale).toBeGreaterThan(1.03);

    // New v0.30 SIGMA 18-50mm F2.8 DC DN midpoint interpolation @ 24mm (exact midpoint between 18mm and 30mm)
    const sigma24 = matchLensProfile("18-50mm F2.8 DC DN | C 021", 24);
    expect(sigma24?.profile.id).toBe("sigma-rfs-18-50-28");
    expect(sigma24?.distortion).toBe(-18);
    expect(sigma24?.distortionK2).toBe(6);
    expect(sigma24?.vignette).toBe(28);
    expect(sigma24?.chromaticAberration).toBe(9);

    // New v0.30 Sony FE 35mm F1.4 GM, Canon RF 28mm, RF 24-105 STM, RF 100-400
    expect(matchLensProfile("FE 35mm F1.4 GM", 35)?.profile.id).toBe("sony-fe-35-14-gm");
    expect(matchLensProfile("RF28mm F2.8 STM", 28)?.profile.id).toBe("canon-rf-28-28");
    expect(matchLensProfile("RF24-105mm F4-7.1 IS STM", 50)?.profile.id).toBe("canon-rf-24-105-stm");
    expect(matchLensProfile("RF100-400mm F5.6-8 IS USM", 200)?.profile.id).toBe("canon-rf-100-400");

    // Prime lens returns fixed optical constants regardless of passed focal length
    const prime = matchLensProfile("XF33mmF1.4 R LM WR", 33);
    expect(prime?.profile.id).toBe("fuji-xf-33-14");
    expect(prime?.distortion).toBe(-8);
    expect(prime?.distortionK2).toBe(2);
    expect(prime?.vignette).toBe(24);
    expect(prime?.chromaticAberration).toBe(6);

    // Unknown / empty / null lenses return null cleanly
    expect(matchLensProfile("XCD 2,5/55V", 55)).toBeNull();
    expect(matchLensProfile("Unknown Vintage 58mm f/2", 58)).toBeNull();
    expect(matchLensProfile("   ", 50)).toBeNull();
    expect(matchLensProfile(null, 50)).toBeNull();
  });

  it("computes aspect-aware framingScale across 16:9, 3:2, 4:3, 1:1, 2:3 and attenuates vignette at stopped-down apertures", () => {
    const rf16Default = matchLensProfile("RF16mm F2.8 STM", 16)!;
    const rf16_16x9 = matchLensProfile("RF16mm F2.8 STM", 16, { aspectRatio: 16 / 9 })!;
    const rf16_3x2 = matchLensProfile("RF16mm F2.8 STM", 16, { aspectRatio: 1.5 })!;
    const rf16_4x3 = matchLensProfile("RF16mm F2.8 STM", 16, { aspectRatio: 4 / 3 })!;
    const rf16_1x1 = matchLensProfile("RF16mm F2.8 STM", 16, { aspectRatio: 1.0 })!;
    const rf16_2x3 = matchLensProfile("RF16mm F2.8 STM", 16, { aspectRatio: 2 / 3 })!;

    // Default matches 3:2 exactly; 2:3 vertical portrait matches 3:2 by circular lens rotational symmetry
    expect(rf16Default.framingScale).toBeCloseTo(rf16_3x2.framingScale, 6);
    expect(rf16_2x3.framingScale).toBeCloseTo(rf16_3x2.framingScale, 6);
    // Distinct framingScale across 1:1 > 4:3 > 3:2 > 16:9 for barrel distortion
    expect(rf16_1x1.framingScale).toBeGreaterThan(rf16_4x3.framingScale);
    expect(rf16_4x3.framingScale).toBeGreaterThan(rf16_3x2.framingScale);
    expect(rf16_3x2.framingScale).toBeGreaterThan(rf16_16x9.framingScale);

    // Extreme aspect ratios clamp cleanly to [0.25, 4.0]
    const clampedLo = matchLensProfile("RF16mm F2.8 STM", 16, { aspectRatio: 0.05 })!;
    const exactLo = matchLensProfile("RF16mm F2.8 STM", 16, { aspectRatio: 0.25 })!;
    expect(clampedLo.framingScale).toBeCloseTo(exactLo.framingScale, 6);

    // Aperture FNumber vignette attenuation: wide-open (<= f/2.8) unchanged, f/8 & f/11 attenuated
    const f14 = matchLensProfile("RF16mm F2.8 STM", 16, { aperture: 1.4 })!;
    const f28 = matchLensProfile("RF16mm F2.8 STM", 16, { aperture: 2.8 })!;
    const f56 = matchLensProfile("RF16mm F2.8 STM", 16, { aperture: 5.6 })!;
    const f8 = matchLensProfile("RF16mm F2.8 STM", 16, { aperture: 8.0 })!;
    const f11 = matchLensProfile("RF16mm F2.8 STM", 16, { aperture: 11.0 })!;

    expect(f14.vignette).toBe(46);
    expect(f28.vignette).toBe(46);
    const expectedF8 = Math.round(46 / (1.0 + 0.55 * Math.log2(8.0 / 2.8)));
    expect(f8.vignette).toBe(expectedF8);
    expect(f56.vignette).toBeLessThan(f28.vignette);
    expect(f8.vignette).toBeLessThan(f56.vignette);
    expect(f11.vignette).toBeLessThanOrEqual(f8.vignette);
    // Distortion & CA remain unaffected by aperture
    expect(f8.distortion).toBe(rf16Default.distortion);
    expect(f8.distortionK2).toBe(rf16Default.distortionK2);
    expect(f8.chromaticAberration).toBe(rf16Default.chromaticAberration);
  });

  it("renders lens-profile-badge, k2 slider, Constrain Crop toggle & live Frame scale badge in LensCorrectionsPanel", () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();

    const { rerender } = render(
      React.createElement(LensCorrectionsPanel, {
        edits: { ...DEFAULT_LENS_CORRECTIONS },
        defaultOpen: true,
        lensModel: "RF-S18-45mm F4.5-6.3 IS STM",
        focalLength: 35,
        onChange,
        onCommit,
      })
    );

    const badge = screen.getByTestId("lens-profile-badge");
    expect(badge.textContent).toContain("Canon RF-S 18-45mm · 35mm");
    expect(badge.getAttribute("data-lens-profile-id")).toBe("canon-rfs-18-45");
    expect(screen.getByTestId("slider-lensDistortionK2")).toBeTruthy();

    const autoBtn = screen.getByTestId(
      "btn-auto-lens-profile"
    ) as HTMLButtonElement;
    expect(autoBtn.disabled).toBe(false);

    fireEvent.click(autoBtn);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({
      lensDistortion: -3,
      lensDistortionK2: 2,
      lensVignette: 19,
      lensChromaticAberration: 7,
      lensConstrainCrop: true,
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(
      "Auto Lens Profile: Canon RF-S 18-45mm"
    );

    // With Canon RF 16mm distortion active, live framing scale badge renders and toggle works
    rerender(
      React.createElement(LensCorrectionsPanel, {
        edits: {
          ...DEFAULT_LENS_CORRECTIONS,
          lensDistortion: -48,
          lensDistortionK2: 18,
          lensConstrainCrop: true,
        },
        defaultOpen: true,
        lensModel: "RF16mm F2.8 STM",
        focalLength: 16,
        onChange,
        onCommit,
      })
    );
    const scaleBadge = screen.getByTestId("lens-framing-scale-badge");
    expect(scaleBadge.textContent).toMatch(/^Frame 1\.\d{2}×$/);
    const constrainToggle = screen.getByTestId(
      "toggle-lens-constrain-crop"
    ) as HTMLInputElement;
    expect(constrainToggle.checked).toBe(true);
    fireEvent.click(constrainToggle);
    expect(onChange).toHaveBeenLastCalledWith({ lensConstrainCrop: false });
    expect(onCommit).toHaveBeenLastCalledWith("Disable Constrain Crop");

    // Unknown lens disables btn-auto-lens-profile with helpful tooltip and hides badge
    rerender(
      React.createElement(LensCorrectionsPanel, {
        edits: { ...DEFAULT_LENS_CORRECTIONS },
        defaultOpen: true,
        lensModel: "XCD 2,5/55V",
        focalLength: 55,
        onChange,
        onCommit,
      })
    );
    expect(screen.queryByTestId("lens-profile-badge")).toBeNull();
    const disabledBtn = screen.getByTestId(
      "btn-auto-lens-profile"
    ) as HTMLButtonElement;
    expect(disabledBtn.disabled).toBe(true);
    expect(disabledBtn.title).toContain("XCD 2,5/55V");
  });

  it("reads selectedPhoto EXIF lens & focalLength via useCatalog() inside DarkKnightProvider", async () => {
    const r50Photo: PhotoRecord = {
      id: "dk-005-r50",
      filePath: "demo://DK_005_Atrium_R50.CR3",
      fileName: "DK_005_Atrium_R50.CR3",
      folderPath: "Demo Gallery",
      width: 1600,
      height: 1067,
      fileSize: 420000,
      format: "cr3",
      capturedAt: "2026-04-12T10:00:00.000Z",
      importedAt: "2026-04-12T10:05:00.000Z",
      rating: 0,
      flag: "none",
      colorLabel: "none",
      isVirtualCopy: false,
      parentPhotoId: null,
      copyName: null,
      keywords: [],
      exif: {
        cameraMake: "Canon",
        cameraModel: "Canon EOS R50",
        lens: "RF-S18-45mm F4.5-6.3 IS STM",
        iso: 200,
        shutterSpeed: "1/500",
        aperture: 5.6,
        focalLength: 35,
      },
      edits: createDefaultEditSettings(),
    };
    const map = new Map<string, string>([
      ["darkknight_seeded_v1", "true"],
      ["darkknight_catalog_v1", JSON.stringify([r50Photo])],
    ]);
    const storage: Storage = {
      get length() { return map.size; },
      clear: () => map.clear(),
      getItem: (k: string) => map.get(k) ?? null,
      key: (i: number) => Array.from(map.keys())[i] ?? null,
      removeItem: (k: string) => { map.delete(k); },
      setItem: (k: string, v: string) => { map.set(k, v); },
    };
    const baseBackend = createBrowserBackend({ storage, autoSeed: false });
    const backend = { ...baseBackend, listPhotos: async () => [r50Photo] };
    const onChange = vi.fn();
    const onCommit = vi.fn();

    render(
      React.createElement(DarkKnightProvider, {
        backend,
        cache: new MediaCache(),
        children: React.createElement(LensCorrectionsPanel, {
          edits: { ...DEFAULT_LENS_CORRECTIONS },
          defaultOpen: true,
          onChange,
          onCommit,
        }),
      })
    );

    await waitFor(() => {
      expect(screen.getByTestId("lens-profile-badge").textContent).toContain(
        "Canon RF-S 18-45mm · 35mm"
      );
    });

    fireEvent.click(screen.getByTestId("btn-auto-lens-profile"));
    expect(onChange).toHaveBeenCalledWith({
      lensDistortion: -3,
      lensDistortionK2: 2,
      lensVignette: 19,
      lensChromaticAberration: 7,
      lensConstrainCrop: true,
    });
    expect(onCommit).toHaveBeenCalledWith(
      "Auto Lens Profile: Canon RF-S 18-45mm"
    );
  });
});
