// @vitest-environment jsdom
import React, { useState } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import swJs from "../../../public/sw.js?raw";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  EditSettings,
  PhotoRecord,
  PresetRecord,
  createDefaultEditSettings,
  createDefaultMaskLayer,
} from "../../types/darkknight";
import { createDefaultPointCurves } from "../../types/masteryTools";
import { createDefaultColorGradingSlice } from "../../types/studioExport";
import { createDefaultHslSettings } from "../../types/colorTools";
import { EDIT_SLIDER_SPECS } from "../../types/editSchema";
import { BackendService, createBrowserBackend } from "../../services/backend";
import { mediaCache } from "../../services/mediaCache";
import {
  DarkKnightProvider,
  useCatalog,
  useDevelop,
  useUi,
} from "../../store/useDarkKnightStore";
import {
  PRESET_PRESERVED_LOCAL_KEYS,
  buildPastePreviousEdits,
  mergePresetEditsWithLocal,
  stripLocalEditsForPreset,
} from "../../store/developWorkflowActions";
import { PresetsSidebarPanel } from "../PresetsSidebarPanel";
import {
  COPY_SETTINGS_PREFS_STORAGE_KEY,
  CopySettingsModal,
  isCopyGroupModified,
  setAutoSyncEnabled,
} from "../CopySettingsModal";
import { HistorySnapshotsPanel } from "../HistorySnapshotsPanel";
import {
  PrecisionSlider,
  getActiveShiftListenerCount,
} from "../PrecisionSlider";
import { DevelopSliderRow } from "../DevelopSliderRow";
import { MaskSliderRow } from "../MaskRangeControls";
import { HslColorPanel, buildHslTrackGradient } from "../HslColorPanel";
import { PointCurveEditor } from "../PointCurveEditor";
import { ColorGradingPanel } from "../ColorGradingPanel";
import { ColorWheelControl } from "../ColorWheelControl";
import {
  Histogram,
  computeClipPixelThreshold,
  isHighlightBinClipped,
  isShadowBinClipped,
} from "../Histogram";
import { NavigatorPanel } from "../NavigatorPanel";
import {
  STAGE_SURROUND_HEX,
  STAGE_SURROUND_STORAGE_KEY,
  getStageSurround,
  setStageSurround,
} from "../DevelopStageOverlays";
import {
  HISTOGRAM_SCRUB_THROTTLE_MS,
  HISTOGRAM_TRAILING_IDLE_MS,
} from "../developRenderScheduler";
import type { HistogramData } from "../../engine/colorPipeline";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

function makeTestPhoto(
  id: string,
  editsOverride?: Partial<EditSettings>
): PhotoRecord {
  return {
    id,
    filePath: `test://${id}`,
    fileName: `${id}.jpg`,
    folderPath: "Studio",
    width: 1600,
    height: 1067,
    fileSize: 2_000_000,
    format: "jpeg",
    capturedAt: "2026-06-01T10:00:00.000Z",
    importedAt: "2026-06-01T10:00:00.000Z",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    exif: {
      cameraMake: "Canon",
      cameraModel: "EOS R5",
      lens: "RF 50mm f/1.2",
      iso: 100,
      shutterSpeed: "1/250",
      aperture: 2.8,
      focalLength: 50,
    },
    edits: { ...createDefaultEditSettings(), ...editsOverride },
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    keywords: [],
  };
}

function createTestBackend(photos: PhotoRecord[]): BackendService {
  const storage = new MemoryStorage();
  storage.setItem("darkknight_catalog_v1", JSON.stringify(photos));
  storage.setItem("darkknight_seeded_v1", "true");
  const base = createBrowserBackend({ storage, autoSeed: false });
  return {
    ...base,
    async getPhotoThumbnail(photoId: string) {
      return {
        photoId,
        dataUrl: "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
        mimeType: "image/gif",
        width: 320,
        height: 213,
      };
    },
    async getPhotoPreview(photoId: string) {
      return {
        photoId,
        dataUrl: "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
        mimeType: "image/gif",
        width: 1200,
        height: 800,
      };
    },
  };
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "").trim();
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

const originalPointerEvent = globalThis.PointerEvent;
const originalGetContext = HTMLCanvasElement.prototype.getContext;

beforeAll(() => {
  if (typeof globalThis.PointerEvent === "undefined") {
    class PolyfillPointerEvent extends MouseEvent {
      readonly pointerId: number;
      readonly pointerType: string;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
        this.pointerType = init.pointerType ?? "mouse";
      }
    }
    (globalThis as unknown as { PointerEvent: typeof PointerEvent }).PointerEvent =
      PolyfillPointerEvent as unknown as typeof PointerEvent;
  }
  HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
});

afterAll(() => {
  HTMLCanvasElement.prototype.getContext = originalGetContext;
  if (originalPointerEvent === undefined) {
    delete (globalThis as unknown as { PointerEvent?: typeof PointerEvent }).PointerEvent;
  } else {
    globalThis.PointerEvent = originalPointerEvent;
  }
});

beforeEach(() => {
  window.localStorage.clear();
  mediaCache.clear();
  setStageSurround("dark-gray");
  setAutoSyncEnabled(false);
  document.documentElement.removeAttribute("data-surround");
  document.documentElement.style.removeProperty("--dk-stage-surround");
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  mediaCache.clear();
  vi.restoreAllMocks();
});

describe("v0.83.0 Non-Destructive Presets & Copy/Sync Workflow", () => {
  it("preserves crop, rotation, flips, straighten, perspective, spots & masks on preset hover and apply, and strips them when saving user presets", async () => {
    expect(PRESET_PRESERVED_LOCAL_KEYS).toEqual(
      expect.arrayContaining([
        "cropX",
        "cropY",
        "cropW",
        "cropH",
        "rotation",
        "flipH",
        "flipV",
        "straighten",
        "perspectiveHorizontal",
        "perspectiveVertical",
        "spots",
        "masks",
      ])
    );

    const localMask = { ...createDefaultMaskLayer("radial", 1), id: "mask-local-1" };
    const localSpot = {
      id: "spot-local-1",
      mode: "heal" as const,
      targetX: 0.3,
      targetY: 0.4,
      sourceX: 0.45,
      sourceY: 0.4,
      radius: 0.03,
      feather: 50,
      opacity: 100,
    };

    const currentPhoto = makeTestPhoto("p-local", {
      exposure: 0.2,
      cropX: 0.1,
      cropY: 0.15,
      cropW: 0.75,
      cropH: 0.7,
      rotation: 90,
      flipH: true,
      straighten: 3.5,
      perspectiveVertical: -12,
      perspectiveHorizontal: 8,
      masks: [localMask],
      spots: [localSpot],
    });

    const presetEdits = {
      ...createDefaultEditSettings(),
      temperature: 25,
      contrast: 30,
      saturation: -15,
    };

    const merged = mergePresetEditsWithLocal(currentPhoto.edits, presetEdits);
    expect(merged.temperature).toBe(25);
    expect(merged.contrast).toBe(30);
    expect(merged.cropX).toBe(0.1);
    expect(merged.cropW).toBe(0.75);
    expect(merged.rotation).toBe(90);
    expect(merged.flipH).toBe(true);
    expect(merged.straighten).toBe(3.5);
    expect(merged.perspectiveVertical).toBe(-12);
    expect(merged.perspectiveHorizontal).toBe(8);
    expect(merged.masks).toHaveLength(1);
    expect(merged.spots).toHaveLength(1);

    const stripped = stripLocalEditsForPreset(currentPhoto.edits);
    expect(stripped.exposure).toBe(0.2);
    expect(stripped.cropX).toBe(0);
    expect(stripped.cropW).toBe(1);
    expect(stripped.rotation).toBe(0);
    expect(stripped.flipH).toBe(false);
    expect(stripped.straighten).toBe(0);
    expect(stripped.perspectiveVertical).toBe(0);
    expect(stripped.masks).toHaveLength(0);
    expect(stripped.spots).toHaveLength(0);

    // Full UI verification: hover & apply preset in PresetsSidebarPanel + save user preset
    const backend = createTestBackend([currentPhoto]);
    let devHandle!: ReturnType<typeof useDevelop>;
    const Probe: React.FC = () => {
      devHandle = useDevelop();
      return (
        <div>
          <div data-testid="preview-crop-x">
            {devHandle.previewEdits ? String(devHandle.previewEdits.cropX) : "none"}
          </div>
          <div data-testid="preview-masks">
            {devHandle.previewEdits ? String(devHandle.previewEdits.masks.length) : "none"}
          </div>
          <PresetsSidebarPanel />
        </div>
      );
    };

    render(
      <DarkKnightProvider backend={backend}>
        <Probe />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("preset-item-builtin-golden-hour")).toBeTruthy();
    });

    // Hover preset -> previewEdits preserves crop & masks
    fireEvent.mouseEnter(screen.getByTestId("preset-item-builtin-golden-hour"));
    expect(screen.getByTestId("preview-crop-x").textContent).toBe("0.1");
    expect(screen.getByTestId("preview-masks").textContent).toBe("1");
    fireEvent.mouseLeave(screen.getByTestId("preset-item-builtin-golden-hour"));
    expect(screen.getByTestId("preview-crop-x").textContent).toBe("none");

    // Click apply preset -> selectedPhoto keeps crop, rotation, masks & spots AND renders PrecisionSlider for Amount
    fireEvent.click(screen.getByTestId("preset-item-builtin-golden-hour"));
    await waitFor(() => {
      expect(screen.getByTestId("slider-preset-amount")).toBeTruthy();
    });
    const amountSlider = screen.getByTestId("slider-preset-amount");
    expect(amountSlider.className).toContain("precision-slider-range");
    expect(amountSlider.className).not.toContain("dk-slider");
    expect(devHandle.selectedPhoto?.edits.cropX).toBe(0.1);
    expect(devHandle.selectedPhoto?.edits.rotation).toBe(90);
    expect(devHandle.selectedPhoto?.edits.masks).toHaveLength(1);
    expect(devHandle.selectedPhoto?.edits.spots).toHaveLength(1);

    // Save custom user preset -> strips local crop/masks/spots by default
    fireEvent.click(screen.getByTestId("btn-create-preset"));
    expect((screen.getByTestId("preset-include-crop") as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId("preset-include-masks") as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId("preset-include-spots") as HTMLInputElement).checked).toBe(false);

    fireEvent.change(screen.getByTestId("preset-name-input"), {
      target: { value: "My Clean Look" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("btn-save-preset"));
    });
    await waitFor(() => {
      const saved = devHandle.presets.find((p: PresetRecord) => p.name === "My Clean Look");
      expect(saved).toBeTruthy();
      expect(saved!.edits.cropX).toBe(0);
      expect(saved!.edits.cropW).toBe(1);
      expect(saved!.edits.rotation).toBe(0);
      expect(saved!.edits.masks).toHaveLength(0);
      expect(saved!.edits.spots).toHaveLength(0);
    });
  });

  it("defaults CopySettingsModal cropTransform/spots/masks UNCHECKED, exposes B&W/Profile/Halation/3D LUT, persists prefs, and supports Paste Previous", async () => {
    const p1 = makeTestPhoto("p-1", {
      exposure: 1.2,
      temperature: 18,
      bwEnabled: true,
      cameraProfile: "portrait",
      halationAmount: 45,
      lut3d: { id: "kodak-2383", name: "Kodak 2383", intensity: 75 },
    });
    const p2 = makeTestPhoto("p-2", {
      cropX: 0.2,
      cropW: 0.6,
      masks: [{ ...createDefaultMaskLayer("radial", 1), id: "m-p2" }],
    });

    // Explicit group modification checks are independent (not secretly bundled inside hsl/effects)
    expect(isCopyGroupModified(p1.edits, "hsl")).toBe(false);
    expect(isCopyGroupModified(p1.edits, "bwMix")).toBe(true);
    expect(isCopyGroupModified(p1.edits, "cameraProfile")).toBe(true);
    expect(isCopyGroupModified(p1.edits, "effects")).toBe(false);
    expect(isCopyGroupModified(p1.edits, "halation")).toBe(true);
    expect(isCopyGroupModified(p1.edits, "lut3d")).toBe(true);

    // Pure Paste Previous preserves current photo's crop & masks
    const pastedPrev = buildPastePreviousEdits(p2.edits, p1.edits);
    expect(pastedPrev.exposure).toBe(1.2);
    expect(pastedPrev.temperature).toBe(18);
    expect(pastedPrev.cropX).toBe(0.2);
    expect(pastedPrev.cropW).toBe(0.6);
    expect(pastedPrev.masks).toHaveLength(1);

    const backend = createTestBackend([p1, p2]);
    let uiHandle!: ReturnType<typeof useUi>;
    let catalogHandle!: ReturnType<typeof useCatalog>;
    const Harness: React.FC = () => {
      uiHandle = useUi();
      catalogHandle = useCatalog();
      return (
        <div>
          <div data-testid="ready-flag">{catalogHandle.isLoading ? "no" : "yes"}</div>
          <CopySettingsModal />
        </div>
      );
    };

    render(
      <DarkKnightProvider backend={backend}>
        <Harness />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("ready-flag").textContent).toBe("yes");
    });

    await act(async () => {
      uiHandle.openCopySettingsModal();
    });

    expect((screen.getByTestId("copy-checkbox-cropTransform") as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId("copy-checkbox-spots") as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId("copy-checkbox-masks") as HTMLInputElement).checked).toBe(false);

    expect((screen.getByTestId("copy-checkbox-exposure") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId("copy-checkbox-bwMix") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId("copy-checkbox-cameraProfile") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId("copy-checkbox-halation") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId("copy-checkbox-lut3d") as HTMLInputElement).checked).toBe(true);

    // Toggle exposure OFF, masks ON, and Auto Sync ON -> persisted in localStorage
    fireEvent.click(screen.getByTestId("copy-checkbox-exposure"));
    fireEvent.click(screen.getByTestId("copy-checkbox-masks"));
    fireEvent.click(screen.getByTestId("toggle-auto-sync"));

    const savedRaw = window.localStorage.getItem(COPY_SETTINGS_PREFS_STORAGE_KEY);
    expect(savedRaw).toBeTruthy();
    const parsed = JSON.parse(savedRaw!);
    expect(parsed.keys).not.toContain("exposure");
    expect(parsed.groups).toContain("masks");
    expect(parsed.autoSync).toBe(true);

    // Close and reopen -> restores persisted prefs cleanly
    await act(async () => {
      uiHandle.closeCopySettingsModal();
    });
    await act(async () => {
      uiHandle.openCopySettingsModal();
    });

    expect((screen.getByTestId("copy-checkbox-exposure") as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId("copy-checkbox-masks") as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId("toggle-auto-sync").getAttribute("aria-checked")).toBe("true");
  });

  it("propagates committed edits live across multi-selected photos ONLY when Auto Sync is ON and shows AUTO SYNC (N) pill", async () => {
    const p1 = makeTestPhoto("as-1", { exposure: 0 });
    const p2 = makeTestPhoto("as-2", { exposure: 0, contrast: -15, cropX: 0.2, cropW: 0.6 });
    const p3 = makeTestPhoto("as-3", { exposure: 0, contrast: 10 });
    const backend = createTestBackend([p1, p2, p3]);
    const batchSpy = vi.spyOn(backend, "syncPhotoEditsBatch");

    let catalogHandle!: ReturnType<typeof useCatalog>;
    let devHandle!: ReturnType<typeof useDevelop>;
    const Harness: React.FC = () => {
      catalogHandle = useCatalog();
      devHandle = useDevelop();
      return (
        <div>
          <div data-testid="as-ready">{catalogHandle.isLoading ? "no" : "yes"}</div>
          <NavigatorPanel />
        </div>
      );
    };

    render(
      <DarkKnightProvider backend={backend}>
        <Harness />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("as-ready").textContent).toBe("yes");
    });

    // Multi-select all 3 photos with as-1 as primary
    await act(async () => {
      catalogHandle.selectPhoto("as-1");
    });
    await act(async () => {
      catalogHandle.selectAllPhotos();
    });
    expect(catalogHandle.selectedPhotoId).toBe("as-1");
    expect(catalogHandle.selectedPhotoIds).toHaveLength(3);

    // 1. Auto Sync OFF -> committing edit on as-1 does NOT propagate to as-2 / as-3
    expect(screen.queryByTestId("auto-sync-indicator")).toBeNull();
    await act(async () => {
      devHandle.setEditValue("exposure", 0.75);
      devHandle.commitSliderEdit();
    });
    expect(batchSpy).not.toHaveBeenCalled();
    expect(catalogHandle.allPhotos.find((p) => p.id === "as-2")!.edits.exposure).toBe(0);
    expect(catalogHandle.allPhotos.find((p) => p.id === "as-3")!.edits.exposure).toBe(0);

    // 2. Turn Auto Sync ON -> shows AUTO SYNC (3) pill and propagates committed edits live!
    await act(async () => {
      setAutoSyncEnabled(true);
    });
    expect(screen.getByTestId("auto-sync-indicator").textContent).toBe("AUTO SYNC (3)");

    await act(async () => {
      devHandle.setEditValue("exposure", 1.5);
      devHandle.commitSliderEdit();
    });
    expect(batchSpy).toHaveBeenCalledTimes(1);
    const updatedP2 = catalogHandle.allPhotos.find((p) => p.id === "as-2")!;
    const updatedP3 = catalogHandle.allPhotos.find((p) => p.id === "as-3")!;
    expect(updatedP2.edits.exposure).toBe(1.5);
    expect(updatedP3.edits.exposure).toBe(1.5);
    // Unchanged keys & unchecked local crop on target photos stay 100% intact
    expect(updatedP2.edits.contrast).toBe(-15);
    expect(updatedP2.edits.cropX).toBe(0.2);
    expect(updatedP3.edits.contrast).toBe(10);

    // 3. Crop change on as-1 does NOT propagate because cropTransform is unchecked by default
    batchSpy.mockClear();
    await act(async () => {
      devHandle.setCropRect({ cropX: 0.1, cropY: 0.1, cropW: 0.8, cropH: 0.8 }, true);
    });
    expect(batchSpy).not.toHaveBeenCalled();
    expect(catalogHandle.allPhotos.find((p) => p.id === "as-2")!.edits.cropX).toBe(0.2);

    // 4. Clicking indicator pill turns Auto Sync OFF
    fireEvent.click(screen.getByTestId("auto-sync-indicator"));
    expect(screen.queryByTestId("auto-sync-indicator")).toBeNull();
  });

  it("supports hover preview on history & snapshots, active snapshot highlight, and snapshot rename", async () => {
    const p1 = makeTestPhoto("p-hist", { exposure: 0.5 });
    const backend = createTestBackend([p1]);
    let devHandle!: ReturnType<typeof useDevelop>;
    let uiHandle!: ReturnType<typeof useUi>;

    const Harness: React.FC = () => {
      devHandle = useDevelop();
      uiHandle = useUi();
      return (
        <div>
          <div data-testid="preview-exp">
            {devHandle.previewEdits ? String(devHandle.previewEdits.exposure) : "none"}
          </div>
          <HistorySnapshotsPanel />
        </div>
      );
    };

    render(
      <DarkKnightProvider backend={backend}>
        <Harness />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(devHandle.selectedPhoto?.id).toBe("p-hist");
    });
    await act(async () => {
      uiHandle.setActiveModule("develop");
    });

    // Create snapshot at exposure 0.5, then change exposure to 1.5
    await act(async () => {
      await devHandle.createPhotoSnapshot("Initial Grade");
    });
    await act(async () => {
      devHandle.setEditValue("exposure", 1.5);
      devHandle.commitSliderEdit();
    });

    // Hover history item 0 ("Import", exposure 0) and history item 1 (initial 0.5) -> sets previewEdits
    const hist0 = await screen.findByTestId("history-item-0");
    fireEvent.mouseEnter(hist0);
    expect(screen.getByTestId("preview-exp").textContent).toBe("0");
    fireEvent.mouseLeave(hist0);
    expect(screen.getByTestId("preview-exp").textContent).toBe("none");

    const hist1 = screen.getByTestId("history-item-1");
    fireEvent.mouseEnter(hist1);
    expect(screen.getByTestId("preview-exp").textContent).toBe("0.5");
    fireEvent.mouseLeave(hist1);
    expect(screen.getByTestId("preview-exp").textContent).toBe("none");

    // Expand Snapshots accordion
    fireEvent.click(screen.getByText("Snapshots"));
    const snapId = devHandle.snapshots[0]?.id;
    expect(snapId).toBeTruthy();

    // Hover snapshot -> sets previewEdits to 0.5
    const snapRow = screen.getByTestId(`snapshot-item-${snapId}`);
    expect(snapRow.getAttribute("data-active")).toBe("false");
    fireEvent.mouseEnter(snapRow);
    expect(screen.getByTestId("preview-exp").textContent).toBe("0.5");
    fireEvent.mouseLeave(snapRow);

    // Apply snapshot -> becomes active/matching snapshot
    fireEvent.click(snapRow);
    expect(screen.getByTestId(`snapshot-item-${snapId}`).getAttribute("data-active")).toBe("true");

    // Rename snapshot inline
    fireEvent.click(screen.getByTestId(`btn-rename-snapshot-${snapId}`));
    const renameInput = screen.getByTestId(`snapshot-rename-input-${snapId}`);
    fireEvent.change(renameInput, { target: { value: "Hero Print" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId(`btn-save-rename-snapshot-${snapId}`));
    });
    await waitFor(() => {
      expect(screen.getByText("Hero Print")).toBeTruthy();
    });
  });
});

describe("v0.83.0 Unified PrecisionSlider, Shared Shift Listener & Semantic Tracks", () => {
  it("uses a single shared window Shift listener across 10 mounted sliders and removes it on unmount", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const { unmount } = render(
      <div>
        {Array.from({ length: 10 }, (_, i) => (
          <PrecisionSlider
            key={i}
            sliderKey={`k-${i}`}
            label={`Slider ${i}`}
            value={0}
            min={-100}
            max={100}
            step={1}
            onChange={vi.fn()}
          />
        ))}
      </div>
    );

    const keydownAdds = addSpy.mock.calls.filter(([ev]) => String(ev) === "keydown");
    expect(keydownAdds).toHaveLength(1);
    expect(getActiveShiftListenerCount()).toBe(1);

    unmount();
    expect(getActiveShiftListenerCount()).toBe(0);
  });

  it("accumulates fractional 0.2x Shift fine precision on integer sliders while emitting strict integers", () => {
    const emitted: number[] = [];
    const Harness: React.FC = () => {
      const [val, setVal] = useState(0);
      return (
        <PrecisionSlider
          sliderKey="contrast"
          label="Contrast"
          value={val}
          min={-100}
          max={100}
          step={1}
          onChange={(v) => {
            emitted.push(v);
            setVal(v);
          }}
        />
      );
    };

    render(<Harness />);
    const slider = screen.getByTestId("slider-contrast");

    fireEvent.pointerDown(slider, { shiftKey: true });
    // Drag raw 1 -> 2 -> 3 -> 4 -> 5 (+5 raw * 0.2 = +1 integer!)
    fireEvent.change(slider, { target: { value: "1" } });
    fireEvent.change(slider, { target: { value: "2" } });
    expect(emitted).toHaveLength(0); // 0.4 rounds to 0, no jitter
    fireEvent.change(slider, { target: { value: "3" } }); // 0.6 -> 1
    expect(emitted).toEqual([1]);
    fireEvent.change(slider, { target: { value: "23" } }); // +20 * 0.2 = +4 -> 5
    expect(emitted[emitted.length - 1]).toBe(5);
    expect(emitted.every((n) => Number.isInteger(n))).toBe(true);
    fireEvent.pointerUp(slider);
  });

  it("removes dead double-click reset on value pill while preserving click-to-edit and label/track double-click reset", () => {
    const onReset = vi.fn();
    render(
      <PrecisionSlider
        sliderKey="exposure"
        label="Exposure"
        value={1.25}
        min={-5}
        max={5}
        step={0.05}
        onChange={vi.fn()}
        onReset={onReset}
      />
    );

    const valuePill = screen.getByTestId("slider-value-exposure");
    expect(valuePill.getAttribute("title")).not.toContain("Double-click");

    // Double-clicking value pill does NOT reset
    fireEvent.doubleClick(valuePill);
    expect(onReset).not.toHaveBeenCalled();

    // Double-clicking label and track DOES reset
    fireEvent.doubleClick(screen.getByTestId("slider-label-exposure"));
    fireEvent.doubleClick(screen.getByTestId("slider-track-exposure"));
    expect(onReset).toHaveBeenCalledTimes(2);

    // Single-clicking value pill opens numeric input cleanly
    fireEvent.click(valuePill);
    expect(screen.getByTestId("slider-input-exposure")).toBeTruthy();
  });

  it("unifies DevelopSliderRow & MaskSliderRow onto PrecisionSlider and adds semantic gradient tracks", () => {
    render(
      <div>
        <DevelopSliderRow
          fieldKey="clarity"
          label="Clarity"
          valueText="+20"
          value={20}
          min={-100}
          max={100}
          modified
          commitLabel="Clarity"
          showCenterTick
          onChange={vi.fn()}
          onCommit={vi.fn()}
          onReset={vi.fn()}
        />
        <MaskSliderRow
          id="dk-slider-mask-feather"
          testKey="feather"
          label="Feather"
          value={50}
          displayValue="50"
          min={0}
          max={100}
          step={1}
          modified
          disabled={false}
          commitLabel="Mask Feather"
          onChange={vi.fn()}
          onCommit={vi.fn()}
          onReset={vi.fn()}
        />
        <HslColorPanel
          hsl={createDefaultHslSettings()}
          onChange={vi.fn()}
          onCommit={vi.fn()}
          onReset={vi.fn()}
        />
      </div>
    );

    // Both unified onto PrecisionSlider (clicking value opens numeric input!)
    fireEvent.click(screen.getByTestId("slider-value-clarity"));
    expect(screen.getByTestId("slider-input-clarity")).toBeTruthy();

    fireEvent.click(screen.getByTestId("slider-value-mask-feather"));
    expect(screen.getByTestId("slider-input-mask-feather")).toBeTruthy();

    // Semantic track classes on EDIT_SLIDER_SPECS
    const trackByKey = new Map(EDIT_SLIDER_SPECS.map((s) => [s.key, s.trackClass]));
    expect(trackByKey.get("exposure")).toBe("slider-track-exposure");
    expect(trackByKey.get("highlights")).toBe("slider-track-highlights");
    expect(trackByKey.get("shadows")).toBe("slider-track-shadows");
    expect(trackByKey.get("vibrance")).toBe("slider-track-vibrance");
    expect(trackByKey.get("saturation")).toBe("slider-track-saturation");

    // Semantic HSL gradient tracks
    expect(buildHslTrackGradient(0, "h")).toContain("linear-gradient");
    expect(buildHslTrackGradient(120, "s")).toContain("linear-gradient");
    expect(buildHslTrackGradient(240, "l")).toContain("linear-gradient");
  });

  it("locks vertical scroll on .mobile-category-body during touch slider drag in compact mobile tray", () => {
    render(
      <div className="mobile-category-body" data-testid="mobile-tray-body">
        <PrecisionSlider
          sliderKey="exposure"
          label="Exposure"
          value={0}
          min={-5}
          max={5}
          step={0.05}
          onChange={vi.fn()}
        />
      </div>
    );

    const tray = screen.getByTestId("mobile-tray-body");
    const slider = screen.getByTestId("slider-exposure");

    expect(tray.getAttribute("data-slider-scrubbing")).toBeNull();
    fireEvent.pointerDown(slider, { pointerType: "touch", pointerId: 1 });
    expect(tray.getAttribute("data-slider-scrubbing")).toBe("true");
    fireEvent.pointerUp(slider, { pointerType: "touch", pointerId: 1 });
    expect(tray.getAttribute("data-slider-scrubbing")).toBeNull();
  });
});

describe("v0.83.0 Point Curve & Color Grading Polish", () => {
  it("uses fine Shift+Arrow (0.005) vs normal Arrow (0.02) and editable In/Out numeric fields in PointCurveEditor", () => {
    const onCommit = vi.fn();
    let latestCurves = {
      ...createDefaultPointCurves(),
      pointCurveRgb: [
        { x: 0, y: 0 },
        { x: 0.5, y: 0.5 },
        { x: 1, y: 1 },
      ],
    };

    const Harness: React.FC = () => {
      const [curves, setCurves] = useState(latestCurves);
      return (
        <PointCurveEditor
          curves={curves}
          onChange={(patch) => {
            setCurves((prev) => {
              latestCurves = { ...prev, ...patch };
              return latestCurves;
            });
          }}
          onCommit={onCommit}
        />
      );
    };

    render(<Harness />);
    const midNode = screen.getByTestId("point-curve-handle-1");

    // Shift + ArrowUp -> fine step (+0.005)
    fireEvent.keyDown(midNode, { key: "ArrowUp", shiftKey: true });
    expect(latestCurves.pointCurveRgb[1].y).toBeCloseTo(0.505, 4);

    // Plain ArrowUp -> normal step (+0.02)
    fireEvent.keyDown(midNode, { key: "ArrowUp", shiftKey: false });
    expect(latestCurves.pointCurveRgb[1].y).toBeCloseTo(0.525, 4);

    // Select node -> editable In / Out inputs appear and update curve cleanly
    fireEvent.pointerDown(midNode, { button: 0, pointerId: 1, clientX: 120, clientY: 100 });
    const inInput = screen.getByTestId("point-curve-in-input") as HTMLInputElement;
    const outInput = screen.getByTestId("point-curve-out-input") as HTMLInputElement;
    fireEvent.change(inInput, { target: { value: "100" } });
    fireEvent.change(outInput, { target: { value: "180" } });
    fireEvent.keyDown(outInput, { key: "Enter" });

    expect(latestCurves.pointCurveRgb[1].x).toBeCloseTo(100 / 255, 3);
    expect(latestCurves.pointCurveRgb[1].y).toBeCloseTo(180 / 255, 3);

    // Drag interior node outside the SVG box -> deletes interior node cleanly
    const svg = screen.getByTestId("point-curve-svg");
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200,
      x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    fireEvent.pointerDown(screen.getByTestId("point-curve-handle-1"), {
      button: 0, pointerId: 7, clientX: 80, clientY: 80,
    });
    fireEvent.pointerMove(svg, { pointerId: 7, clientX: 260, clientY: 80 });
    fireEvent.pointerUp(svg, { pointerId: 7, clientX: 260, clientY: 80 });
    expect(latestCurves.pointCurveRgb).toHaveLength(2);
  });

  it("supports 3-Up / 140px Focus toggle, Global wheel, Shift hue-lock, Alt sat-lock, and single history commit on reset", () => {
    const onCommit = vi.fn();
    const onResetGrading = vi.fn();
    const onChange = vi.fn();

    render(
      <ColorGradingPanel
        edits={{
          ...createDefaultColorGradingSlice(),
          splitShadowHue: 200,
          splitShadowSat: 30,
          splitMidtoneHue: 45,
          splitMidtoneSat: 25,
        }}
        defaultOpen={{ colorGrading: true }}
        onChange={onChange}
        onCommit={onCommit}
        onResetGrading={onResetGrading}
      />
    );

    // Focus Midtones expands wheel to 140px
    fireEvent.click(screen.getByTestId("grading-view-midtones"));
    expect(screen.getByTestId("wheel-disc-midtones").getAttribute("data-wheel-size")).toBe("140");
    expect(screen.queryByTestId("wheel-disc-shadows")).toBeNull();

    // Global wheel view renders 140px Global wheel
    fireEvent.click(screen.getByTestId("grading-view-global"));
    expect(screen.getByTestId("wheel-disc-global").getAttribute("data-wheel-size")).toBe("140");

    // Reset commits ONCE (does not double-commit via onResetGrading)
    onCommit.mockClear();
    onResetGrading.mockClear();
    fireEvent.click(screen.getByTestId("btn-reset-grading"));
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onResetGrading).not.toHaveBeenCalled();

    cleanup();

    // Shift locks hue, Alt locks saturation while dragging ColorWheelControl
    const wheelCalls: Array<[number, number]> = [];
    render(
      <ColorWheelControl
        zone="shadows"
        title="Shadows"
        hueFieldKey="splitShadowHue"
        satFieldKey="splitShadowSat"
        hue={120}
        saturation={50}
        onHueChange={vi.fn()}
        onSaturationChange={vi.fn()}
        onWheelChange={(h, s) => wheelCalls.push([h, s])}
        onCommit={vi.fn()}
        onResetHue={vi.fn()}
        onResetSaturation={vi.fn()}
      />
    );

    const disc = screen.getByTestId("wheel-disc-shadows");
    vi.spyOn(disc, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 100,
      bottom: 100,
      width: 100,
      height: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    // Shift-drag toward bottom-right (45°) -> hue stays locked at 120° while saturation changes
    fireEvent.pointerDown(disc, { button: 0, pointerId: 1, clientX: 90, clientY: 90, shiftKey: true });
    expect(wheelCalls[0][0]).toBe(120);
    expect(wheelCalls[0][1]).toBeGreaterThan(50);
    fireEvent.pointerUp(disc, { pointerId: 1 });

    // Alt-drag toward right (0°) -> saturation stays locked at 50 while hue rotates to 0°
    wheelCalls.length = 0;
    fireEvent.pointerDown(disc, { button: 0, pointerId: 2, clientX: 95, clientY: 50, altKey: true });
    expect(wheelCalls[0][0]).toBe(0);
    expect(wheelCalls[0][1]).toBe(50);
    fireEvent.pointerUp(disc, { pointerId: 2 });
  });
});

describe("v0.83.0 Calibrated Neutral Surround, Lights Out & Scopes", () => {
  it("disables 5 tonal drag zones in Histogram Parade mode and uses 0.05% clipping threshold", async () => {
    const updateEditPatch = vi.fn();
    const backend = createTestBackend([makeTestPhoto("p-scope")]);

    const r = new Uint32Array(256);
    const g = new Uint32Array(256);
    const b = new Uint32Array(256);
    const luma = new Uint32Array(256);
    r[128] = 9999;
    g[128] = 9999;
    b[128] = 9999;
    luma[128] = 9999;
    // 1 single hot pixel out of 10,000 (< 0.05% threshold of 5 pixels) -> must NOT alarm!
    r[255] = 1;
    b[0] = 1;

    const singleHotPixelHist: HistogramData = {
      r,
      g,
      b,
      luma,
      maxCount: 9999,
      pixelCount: 10_000,
      hasShadowClipping: true,
      hasHighlightClipping: true,
    };

    expect(computeClipPixelThreshold(10_000)).toBe(5);
    expect(isHighlightBinClipped(r, 10_000)).toBe(false);
    expect(isShadowBinClipped(b, 10_000)).toBe(false);

    const { rerender } = render(
      <DarkKnightProvider backend={backend}>
        <Histogram data={singleHotPixelHist} />
      </DarkKnightProvider>
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId("btn-clip-highlights").getAttribute("data-clipped")).toBe("false");
    expect(screen.getByTestId("btn-clip-shadows").getAttribute("data-clipped")).toBe("false");

    // 5 clipped pixels out of 10,000 (=== 0.05%) -> DOES trigger clipping warning!
    const rClip = new Uint32Array(r);
    rClip[255] = 5;
    expect(isHighlightBinClipped(rClip, 10_000)).toBe(true);
    rerender(
      <DarkKnightProvider backend={backend}>
        <Histogram data={{ ...singleHotPixelHist, r: rClip }} />
      </DarkKnightProvider>
    );
    expect(screen.getByTestId("btn-clip-highlights").getAttribute("data-clipped")).toBe("true");

    // Switch to RGB Parade -> tonal zone labels disappear and dragging middle Green column does NOT scrub Exposure
    fireEvent.click(screen.getByTestId("btn-scope-parade"));
    expect(screen.queryByTestId("histogram-zone-labels")).toBeNull();
    expect(screen.getByTestId("histogram-parade-labels")).toBeTruthy();

    const canvas = screen.getByTestId("develop-histogram");
    expect(canvas.getAttribute("data-tonal-scrub")).toBe("false");
    fireEvent.pointerMove(canvas, { clientX: 128, clientY: 50 });
    expect(screen.queryByTestId("histogram-zone-label")).toBeNull();
    fireEvent.pointerDown(canvas, { button: 0, clientX: 128, clientY: 50 });
    fireEvent.pointerMove(window, { clientX: 200, clientY: 50 });
    fireEvent.pointerUp(window);
    expect(updateEditPatch).not.toHaveBeenCalled();
  });

  it("enforces live 60ms/60ms histogram scheduler, Surround Gray Selector persistence, true neutral gray CSS tokens, Lights Out .stage-bottom-toolbar, and sw.js v0.83.0", async () => {
    expect(HISTOGRAM_SCRUB_THROTTLE_MS).toBe(60);
    expect(HISTOGRAM_TRAILING_IDLE_MS).toBe(60);

    // Unified Surround Gray Selector in NavigatorPanel -> updates DevelopStageOverlays store directly
    const backend = createTestBackend([makeTestPhoto("p-nav")]);
    render(
      <DarkKnightProvider backend={backend}>
        <NavigatorPanel />
      </DarkKnightProvider>
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId("surround-gray-selector")).toBeTruthy();
    fireEvent.click(screen.getByTestId("btn-surround-mid-gray"));
    expect(getStageSurround()).toBe("mid-gray");
    expect(window.localStorage.getItem(STAGE_SURROUND_STORAGE_KEY)).toBe("mid-gray");
    expect(STAGE_SURROUND_HEX[getStageSurround()]).toBe("#555555");

    // Static CSS & SW hygiene checks (load CSS from disk without requiring @types/node)
    const fsName = `node:${"fs"}`;
    const fsMod = (await import(/* @vite-ignore */ fsName)) as {
      readFileSync: (filePath: string, encoding: string) => string;
    };
    const tokensCss = fsMod.readFileSync("src/styles/tokens.css", "utf8");
    const obsidianCss = fsMod.readFileSync("src/styles/obsidianBorderless.css", "utf8");
    const lightsOutCss = fsMod.readFileSync("src/styles/sprint26-lut-lightsout.css", "utf8");

    for (const token of ["--bg-canvas", "--bg-panel", "--bg-elevated"]) {
      const m = tokensCss.match(new RegExp(`${token}:\\s*(#[0-9a-fA-F]{6})`));
      expect(m, `${token} must be defined as 6-digit hex`).toBeTruthy();
      const [r, g, b] = parseHexRgb(m![1]);
      expect(r).toBe(g);
      expect(g).toBe(b);
    }

    expect(tokensCss).toContain("--bg-canvas: #1e1e1e;");
    expect(tokensCss).toContain("--bg-panel: #242424;");
    expect(tokensCss).toContain("--bg-elevated: #2c2c2c;");
    expect(obsidianCss).not.toContain("#121216");
    expect(obsidianCss).not.toContain("#16161b");
    expect(lightsOutCss).toContain(".stage-bottom-toolbar");
    expect(swJs).toMatch(/CACHE_VERSION = "v0\.(8[3-9]|9\d)\.\d+"/);
  });
});
