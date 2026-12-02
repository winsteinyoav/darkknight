// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  AUTO_SUBJECT_OVERLAY_FLASH_MS,
  createAutoSubjectMaskFromBuffer,
  runAutoSubjectMaskClick,
} from "../../engine/autoSubjectMask";
import { LensCorrectionsPanel } from "../LensCorrectionsPanel";
import { MasksPanel } from "../MasksPanel";
import { DEFAULT_LENS_CORRECTIONS } from "../../types/lensWatermark";
import { PhotoRecord, createDefaultEditSettings } from "../../types/darkknight";
import { createBrowserBackend } from "../../services/backend";
import { MediaCache } from "../../services/mediaCache";
import { DarkKnightProvider } from "../../store/useDarkKnightStore";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("AC-D15.3 / ARCH-064: Auto Mask Subject UI Integration", () => {
  it("handles null buffer fallback, 700 ms Ruby-Red overlay flash, and MasksPanel btn-auto-mask-subject", () => {
    vi.useFakeTimers();
    const fallback = createAutoSubjectMaskFromBuffer(null, 0);
    expect(fallback.name).toBe("Auto Subject");
    expect(fallback.type).toBe("alphaMap");
    expect(fallback.alphaMap).toBeDefined();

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

describe("AC-D15.4 / ARCH-065 / v0.30: LensCorrectionsPanel Auto Profile UI", () => {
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
