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

describe("AC-D15.4 / ARCH-065: Shared 12-Lens Optical Profile DB & Auto Profile UI", () => {
  it("loads all 12 canonical optical profiles from shared/lens_profiles.json and matches every profile cleanly", () => {
    expect(LENS_PROFILES_VERSION).toBe("0.25.0");
    expect(BUILTIN_LENS_PROFILES).toHaveLength(12);

    const ids = new Set(BUILTIN_LENS_PROFILES.map((p) => p.id));
    expect(ids.size).toBe(12);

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
      expect(matched!.vignette).toBe(profile.focalPoints[0].vignette);
      expect(matched!.chromaticAberration).toBe(
        profile.focalPoints[0].chromaticAberration
      );
    }
  });

  it("interpolates Canon RF-S 18-45mm @ 35mm to exact (-3, +19, +7) and handles clamping, primes, whitespace & unknown lenses", () => {
    expect(normalizeLensName("  RF-S   18-45mm  F4.5-6.3  ")).toBe(
      "rf-s 18-45mm f4.5-6.3"
    );

    const r50 = matchLensProfile("RF-S18-45mm F4.5-6.3 IS STM", 35);
    expect(r50).not.toBeNull();
    expect(r50!.profile.id).toBe("canon-rfs-18-45");
    expect(r50!.distortion).toBe(-3);
    expect(r50!.vignette).toBe(19);
    expect(r50!.chromaticAberration).toBe(7);
    expect(r50!.badgeLabel).toBe("Canon RF-S 18-45mm · 35mm");

    // Case + extra whitespace + space-stripped tolerance
    const messy = matchLensProfile("  canon   RF-S   18-45   IS STM ", 28);
    expect(messy?.profile.id).toBe("canon-rfs-18-45");
    expect(messy?.distortion).toBe(-10);
    expect(messy?.vignette).toBe(20);
    expect(messy?.chromaticAberration).toBe(8);

    // Clamping below min (10mm -> 18mm) and above max (80mm -> 45mm)
    const belowMin = matchLensProfile("RF-S 18-45mm", 10);
    expect(belowMin?.distortion).toBe(-28);
    expect(belowMin?.vignette).toBe(32);
    expect(belowMin?.chromaticAberration).toBe(14);

    const aboveMax = matchLensProfile("RF-S 18-45mm", 80);
    expect(aboveMax?.distortion).toBe(8);
    expect(aboveMax?.vignette).toBe(18);
    expect(aboveMax?.chromaticAberration).toBe(6);

    // Null focal length falls back to first focal point
    const noFocal = matchLensProfile("RF-S18-45mm F4.5-6.3 IS STM", null);
    expect(noFocal?.focalMm).toBe(18);
    expect(noFocal?.distortion).toBe(-28);

    // Prime lens returns fixed optical constants regardless of passed focal length
    const prime = matchLensProfile("XF33mmF1.4 R LM WR", 33);
    expect(prime?.profile.id).toBe("fuji-xf-33-14");
    expect(prime?.distortion).toBe(-8);
    expect(prime?.vignette).toBe(24);
    expect(prime?.chromaticAberration).toBe(6);

    // Unknown / empty / null lenses return null cleanly
    expect(matchLensProfile("XCD 2,5/55V", 55)).toBeNull();
    expect(matchLensProfile("Unknown Vintage 58mm f/2", 58)).toBeNull();
    expect(matchLensProfile("   ", 50)).toBeNull();
    expect(matchLensProfile(null, 50)).toBeNull();
  });

  it("renders lens-profile-badge in LensCorrectionsPanel and applies optical profile in 1 undoable History step", () => {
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

    const autoBtn = screen.getByTestId(
      "btn-auto-lens-profile"
    ) as HTMLButtonElement;
    expect(autoBtn.disabled).toBe(false);

    fireEvent.click(autoBtn);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({
      lensDistortion: -3,
      lensVignette: 19,
      lensChromaticAberration: 7,
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(
      "Auto Lens Profile: Canon RF-S 18-45mm"
    );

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
      lensVignette: 19,
      lensChromaticAberration: 7,
    });
    expect(onCommit).toHaveBeenCalledWith(
      "Auto Lens Profile: Canon RF-S 18-45mm"
    );
  });
});
