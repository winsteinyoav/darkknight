/**
 * @vitest-environment jsdom
 */
import React, { useState } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  DEFAULT_EDIT_SETTINGS,
  createDefaultMaskLayer,
  type CropAspectPreset,
  type EditSettings,
  type MaskLayer,
  type PhotoRecord,
  type SpotRemoval,
} from "../../types/darkknight";
import { DarkKnightProvider, useCatalog, useDevelop, useUi, useViewport } from "../../store/useDarkKnightStore";
import { createBrowserBackend } from "../../services/backend";
import { createMediaCache } from "../../services/mediaCache";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  key(index: number): string | null { return Array.from(this.map.keys())[index] ?? null; }
  removeItem(key: string): void { this.map.delete(key); }
  setItem(key: string, value: string): void { this.map.set(key, String(value)); }
}
import { CropOverlay, CropToolbar, setCropAspectFlipped, setCropGuideMode } from "../CropOverlay";
import { resizeCropRectFromHandle } from "../CropOverlayGuides";
import {
  MaskCanvasOverlay,
  setMaskOverlayMode,
  setOverlayPinsHidden,
} from "../MaskCanvasOverlay";
import { MasksPanel } from "../MasksPanel";
import { SpotOverlay, setVisualizeSpots } from "../SpotOverlay";
import {
  STAGE_SURROUND_STORAGE_KEY,
  getSideBySideBeforeAfter,
  setSideBySideBeforeAfter,
  setStageSurround,
} from "../DevelopStageOverlays";
import { DevelopView, computeCursorFocalPan } from "../DevelopView";
import { ReferencePane } from "../ReferencePane";
import { MobileDevelopHud } from "../MobileDevelopHud";
import {
  MobileDevelopCategoryTray,
  MobileWorkspaceDevelopSheet,
  type MobileEditCategory,
} from "../MobileWorkspaceChrome";
import { handleModifiedShortcut, handleSingleKeyShortcut, type ShortcutDispatchContext } from "../shortcutActions";
import {
  getBrushToolSettings,
  resetBrushToolSettings,
} from "../brushPaintHelper";

const originalPointerEvent = globalThis.PointerEvent;
const originalImage = globalThis.Image;

beforeAll(() => {
  if (typeof globalThis.PointerEvent === "undefined") {
    class PolyfillPointerEvent extends MouseEvent {
      readonly pointerId: number;
      readonly pointerType: string;
      readonly isPrimary: boolean;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
        this.pointerType = init.pointerType ?? "mouse";
        this.isPrimary = init.isPrimary ?? true;
      }
    }
    (globalThis as unknown as { PointerEvent: typeof PointerEvent }).PointerEvent =
      PolyfillPointerEvent as unknown as typeof PointerEvent;
  }
});

afterAll(() => {
  if (originalPointerEvent === undefined) {
    delete (globalThis as unknown as { PointerEvent?: typeof PointerEvent }).PointerEvent;
  } else {
    globalThis.PointerEvent = originalPointerEvent;
  }
  globalThis.Image = originalImage;
});

beforeEach(() => {
  setCropGuideMode("thirds");
  setCropAspectFlipped(false);
  setMaskOverlayMode("ruby");
  setOverlayPinsHidden(false);
  setVisualizeSpots(false);
  setStageSurround("dark-gray");
  setSideBySideBeforeAfter(false);
  resetBrushToolSettings();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function stubCanvas2dAndImageDecode(): void {
  const fakeImgData = {
    width: 160,
    height: 120,
    data: new Uint8ClampedArray(160 * 120 * 4).fill(128),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((kind: string) => {
    if (kind === "webgl2") return null;
    return {
      canvas: { width: 160, height: 120 },
      drawImage: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      fill: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      translate: vi.fn(),
      setTransform: vi.fn(),
      createImageData: (w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
      getImageData: () => fakeImgData,
      putImageData: vi.fn(),
      fillStyle: "#000",
      strokeStyle: "#fff",
      lineWidth: 1,
    } as unknown as CanvasRenderingContext2D;
  }) as unknown as typeof HTMLCanvasElement.prototype.getContext);

  class StubImage {
    naturalWidth = 1200;
    naturalHeight = 800;
    width = 1200;
    height = 800;
    onload: (() => void) | null = null;
    onerror: ((err: unknown) => void) | null = null;
    private _src = "";
    get src() {
      return this._src;
    }
    set src(val: string) {
      this._src = val;
      queueMicrotask(() => this.onload?.());
    }
  }
  globalThis.Image = StubImage as unknown as typeof Image;
}

function makeTestPhoto(id = "p-1", edits: Partial<EditSettings> = {}): PhotoRecord {
  return {
    id,
    filePath: `/photos/${id}.jpg`,
    fileName: `${id}.jpg`,
    folderPath: "/photos",
    width: 1200,
    height: 800,
    fileSize: 2_000_000,
    format: "jpeg",
    capturedAt: "2026-06-01T10:00:00Z",
    importedAt: "2026-06-01T10:00:00Z",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    exif: {
      cameraMake: "TestCam",
      cameraModel: "M1",
      lens: "35mm",
      focalLength: 35,
      aperture: 2.0,
      shutterSpeed: "1/250",
      iso: 200,
    },
    edits: { ...DEFAULT_EDIT_SETTINGS, ...edits },
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
  };
}

function makeShortcutCtx(
  overrides: Partial<ShortcutDispatchContext> = {}
): ShortcutDispatchContext {
  return {
    activeModule: "develop",
    libraryView: "grid",
    selectedPhotoId: "p-1",
    selectedPhoto: makeTestPhoto("p-1"),
    compareCandidateId: null,
    cropMode: false,
    maskMode: false,
    activeMaskId: null,
    spotMode: false,
    activeSpotId: null,
    autoAdvance: false,
    clipboard: null,
    gridColumnCount: 4,
    setActiveModule: vi.fn(),
    setLibraryView: vi.fn(),
    enterCompareView: vi.fn(),
    enterSurveyView: vi.fn(),
    cycleCompareCandidate: vi.fn(),
    selectAllPhotos: vi.fn(),
    createVirtualCopy: vi.fn(),
    setFlag: vi.fn(),
    setRating: vi.fn(),
    toggleColorLabel: vi.fn(),
    toggleShowBefore: vi.fn(),
    toggleSplitView: vi.fn(),
    toggleCropMode: vi.fn(),
    toggleMaskMode: vi.fn(),
    toggleMaskOverlay: vi.fn(),
    addMask: vi.fn(),
    toggleSpotMode: vi.fn(),
    deleteSpot: vi.fn(),
    toggleWbPickerMode: vi.fn(),
    toggleReferenceView: vi.fn(),
    toggleAutoAdvance: vi.fn(),
    toggleLeftPanel: vi.fn(),
    toggleRightPanel: vi.fn(),
    toggleBothPanels: vi.fn(),
    toggleSoloStage: vi.fn(),
    rotate90CW: vi.fn(),
    rotate90CCW: vi.fn(),
    toggleZoomFit100: vi.fn(),
    toggleClippingOverlays: vi.fn(),
    toggleSoftProofMode: vi.fn(),
    selectRelativePhoto: vi.fn(),
    openExportModal: vi.fn(),
    openCopySettingsModal: vi.fn(),
    openSyncSettingsModal: vi.fn(),
    openEnhanceModal: vi.fn(),
    applyAutoEnhance: vi.fn(),
    pasteSettings: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
    ...overrides,
  };
}

describe("v0.83.0 Pro Crop Ergonomics (0.1° straighten, N/S/E/W handles, X flip, O guides, outside-corner rotate)", () => {
  it("renders 0.1° straighten step, N/S/E/W edge handles, outside-corner rotate zones, X aspect flip, and O guide cycle", async () => {
    const backend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    const cache = createMediaCache();

    const CropHarness: React.FC = () => {
      const { selectedPhoto } = useDevelop();
      const [aspect, setAspect] = useState<CropAspectPreset>("3:2");
      if (!selectedPhoto) return null;
      return (
        <div>
          <CropOverlay frameWidth={1200} frameHeight={800} aspectPreset={aspect} />
          <CropToolbar
            frameWidth={1200}
            frameHeight={800}
            aspectPreset={aspect}
            onAspectPresetChange={setAspect}
          />
          <div data-testid="straighten-readout">{selectedPhoto.edits.straighten}</div>
          <div data-testid="crop-w-readout">{selectedPhoto.edits.cropW.toFixed(3)}</div>
          <div data-testid="crop-h-readout">{selectedPhoto.edits.cropH.toFixed(3)}</div>
        </div>
      );
    };

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <CropHarness />
      </DarkKnightProvider>
    );

    // 1. Straighten slider has 0.1° step
    const straightenSlider = await screen.findByTestId("slider-straighten");
    expect(straightenSlider.getAttribute("step")).toBe("0.1");

    // 2. All 4 N/S/E/W midpoint handles + 4 corners render
    for (const dir of ["n", "s", "e", "w", "nw", "ne", "sw", "se"]) {
      const handle = screen.getByTestId(`crop-handle-${dir}`);
      expect(handle.getAttribute("data-crop-handle")).toBe(dir);
    }

    // 3. Pure edge handle math resizes accurately for free and locked aspects
    const base = { cropX: 0.1, cropY: 0.1, cropW: 0.8, cropH: 0.8 };
    const pulledN = resizeCropRectFromHandle(base, "n", 0, 0.1, null);
    expect(pulledN.cropY).toBeCloseTo(0.2, 4);
    expect(pulledN.cropH).toBeCloseTo(0.7, 4);
    const pulledS = resizeCropRectFromHandle(base, "s", 0, -0.1, null);
    expect(pulledS.cropH).toBeCloseTo(0.7, 4);
    const pulledE = resizeCropRectFromHandle(base, "e", -0.15, 0, null);
    expect(pulledE.cropW).toBeCloseTo(0.65, 4);
    const pulledW = resizeCropRectFromHandle(base, "w", 0.1, 0, null);
    expect(pulledW.cropX).toBeCloseTo(0.2, 4);
    expect(pulledW.cropW).toBeCloseTo(0.7, 4);

    // 4. X shortcut & Flip Aspect button toggle 3:2 <-> 2:3
    const flipBtn = screen.getByTestId("btn-crop-flip-aspect");
    expect(flipBtn.getAttribute("data-effective-aspect")).toBe("3:2");
    fireEvent.keyDown(window, { key: "x" });
    expect(flipBtn.getAttribute("data-aspect-flipped")).toBe("true");
    expect(flipBtn.getAttribute("data-effective-aspect")).toBe("2:3");
    // On a 1200x800 (3:2) frame, 2:3 portrait crop has width < height in pixel terms (cropW ~ 0.444, cropH = 1)
    expect(Number(screen.getByTestId("crop-w-readout").textContent)).toBeLessThan(0.5);
    fireEvent.click(flipBtn);
    expect(flipBtn.getAttribute("data-aspect-flipped")).toBe("false");
    expect(flipBtn.getAttribute("data-effective-aspect")).toBe("3:2");

    // 5. O shortcut cycles Rule of Thirds -> Phi -> Spiral -> Diagonal -> Off -> Thirds
    const cropBox = screen.getByTestId("crop-box");
    expect(cropBox.getAttribute("data-crop-guide")).toBe("thirds");
    fireEvent.keyDown(window, { key: "o" });
    expect(cropBox.getAttribute("data-crop-guide")).toBe("phi");
    expect(screen.getByTestId("crop-guide-overlay").getAttribute("data-guide-mode")).toBe("phi");
    fireEvent.keyDown(window, { key: "o" });
    expect(cropBox.getAttribute("data-crop-guide")).toBe("spiral");
    fireEvent.keyDown(window, { key: "o" });
    expect(cropBox.getAttribute("data-crop-guide")).toBe("diagonal");
    fireEvent.keyDown(window, { key: "o" });
    expect(cropBox.getAttribute("data-crop-guide")).toBe("off");
    expect(screen.queryByTestId("crop-guide-overlay")).toBeNull();
    fireEvent.keyDown(window, { key: "o" });
    expect(cropBox.getAttribute("data-crop-guide")).toBe("thirds");

    // 6. Outside-corner drag-to-rotate updates straighten live
    const overlay = screen.getByTestId("crop-overlay");
    vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    const rotZone = screen.getByTestId("crop-rotate-ne");
    fireEvent.pointerDown(rotZone, { button: 0, clientX: 400, clientY: 200 });
    fireEvent.pointerMove(window, { clientX: 390, clientY: 240 });
    expect(screen.getByTestId("crop-rotate-hud")).toBeTruthy();
    fireEvent.pointerUp(window, { clientX: 390, clientY: 240 });
    expect(Number(screen.getByTestId("straighten-readout").textContent)).not.toBe(0);
  });

  it("handles X and O inside shortcutActions cleanly in Crop Mode without triggering Reject", () => {
    const setFlag = vi.fn();
    const toggleMaskOverlay = vi.fn();
    const ctx = makeShortcutCtx({ cropMode: true, setFlag, toggleMaskOverlay });

    handleSingleKeyShortcut(new KeyboardEvent("keydown", { key: "x", cancelable: true }), ctx);
    expect(setFlag).not.toHaveBeenCalled();

    handleSingleKeyShortcut(new KeyboardEvent("keydown", { key: "o", cancelable: true }), ctx);
    expect(toggleMaskOverlay).not.toHaveBeenCalled();
  });
});

describe("v0.83.0 Mask & Retouch Ergonomics (H hide pins, Shift+[/] feather, Overlay Modes, Visualize Spots)", () => {
  it("adjusts brush feather via Shift+[/] and { / }, toggles overlay pins via H, and switches Ruby/Emerald/B&W Matte modes", () => {
    stubCanvas2dAndImageDecode();
    const backend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    const cache = createMediaCache();

    const brushMask = {
      ...createDefaultMaskLayer("linear", 1, "mask-brush-1"),
      type: "brush",
    } as unknown as MaskLayer;

    const linearMask = createDefaultMaskLayer("linear", 2, "mask-linear-1");

    const ctx = makeShortcutCtx({
      maskMode: true,
      activeMaskId: brushMask.id,
      selectedPhoto: makeTestPhoto("p-1", { masks: [brushMask] }),
    });

    // Shift+] / } increases feather, Shift+[ / { decreases feather
    expect(getBrushToolSettings().feather).toBe(50);
    handleSingleKeyShortcut(
      new KeyboardEvent("keydown", { key: "]", shiftKey: true, cancelable: true }),
      ctx
    );
    expect(getBrushToolSettings().feather).toBe(60);
    handleSingleKeyShortcut(
      new KeyboardEvent("keydown", { key: "{", shiftKey: true, cancelable: true }),
      ctx
    );
    expect(getBrushToolSettings().feather).toBe(50);

    // Render MasksPanel + MaskCanvasOverlay to test Ruby Red / Emerald Green / B&W Matte + H pins toggle
    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <MasksPanel
          masks={[linearMask]}
          activeMaskId={linearMask.id}
          showMaskOverlay
          defaultOpen
          onAddMask={vi.fn()}
          onSelectMask={vi.fn()}
          onToggleOverlay={vi.fn()}
          onToggleEnabled={vi.fn()}
          onToggleInverted={vi.fn()}
          onDuplicateMask={vi.fn()}
          onDeleteMask={vi.fn()}
          onChangeGeometry={vi.fn()}
          onChangeAdjustment={vi.fn()}
          onCommit={vi.fn()}
          onResetMaskAdjustments={vi.fn()}
        />
        <MaskCanvasOverlay mask={linearMask} />
      </DarkKnightProvider>
    );

    const overlay = screen.getByTestId("mask-canvas-overlay");
    expect(overlay.getAttribute("data-mask-overlay-mode")).toBe("ruby");
    expect(screen.getByTestId("mask-handle-start")).toBeTruthy();

    // Switch to Emerald Green & B&W Matte
    fireEvent.click(screen.getByTestId("mask-overlay-mode-emerald"));
    expect(overlay.getAttribute("data-mask-overlay-mode")).toBe("emerald");

    fireEvent.click(screen.getByTestId("mask-overlay-mode-bwMatte"));
    expect(overlay.getAttribute("data-mask-overlay-mode")).toBe("bwMatte");

    // H key hides overlay pins; pressing H again restores them
    fireEvent.keyDown(window, { key: "h" });
    expect(overlay.getAttribute("data-pins-hidden")).toBe("true");
    expect(screen.queryByTestId("mask-handle-start")).toBeNull();

    fireEvent.click(screen.getByTestId("btn-toggle-mask-pins"));
    expect(overlay.getAttribute("data-pins-hidden")).toBe("false");
    expect(screen.getByTestId("mask-handle-start")).toBeTruthy();
  });

  it("toggles Visualize Spots high-contrast dust finder and H hide pins in SpotOverlay", async () => {
    const backend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    const cache = createMediaCache();
    const spots: SpotRemoval[] = [
      {
        id: "spot-1",
        mode: "heal",
        targetX: 0.4,
        targetY: 0.5,
        sourceX: 0.6,
        sourceY: 0.5,
        radius: 0.03,
        feather: 40,
        opacity: 100,
      },
    ];

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <SpotOverlay spots={spots} />
      </DarkKnightProvider>
    );

    const spotOverlay = await screen.findByTestId("spot-canvas-overlay");
    expect(spotOverlay.getAttribute("data-visualize-spots")).toBe("false");
    expect(screen.getByTestId("spot-target-spot-1")).toBeTruthy();

    // Toggle Visualize Spots ON — must NOT double-invert via backdropFilter
    fireEvent.click(screen.getByTestId("btn-visualize-spots"));
    expect(spotOverlay.getAttribute("data-visualize-spots")).toBe("true");
    const visBadge = screen.getByTestId("visualize-spots-overlay");
    expect(visBadge).toBeTruthy();
    expect(visBadge.style.backdropFilter || "").not.toContain("invert");
    expect(visBadge.getAttribute("style") || "").not.toContain("invert(1)");

    // Hide pins via H shortcut
    fireEvent.keyDown(window, { key: "h" });
    expect(spotOverlay.getAttribute("data-pins-hidden")).toBe("true");
    expect(screen.queryByTestId("spot-target-spot-1")).toBeNull();
  });
});

describe("v0.83.0 Pro Viewport Navigation, Hold-\\ Peek, Surround Gray, Reference Sync & 2-Finger Pinch in Local Tools", () => {
  it("computes cursor-focal pan so clicked point stays stationary under cursor", () => {
    // 400x300 fit canvas centered in 400x300 viewport, 1:1 image is 1200x900
    // Clicking at x=300 (u=+0.25 from center, relX=+100): at 1:1 that point is at +300 from center, so panX = 100 - 300 = -200
    const pan = computeCursorFocalPan({
      clientX: 300,
      clientY: 150,
      viewportRect: { left: 0, top: 0, width: 400, height: 300 },
      canvasRect: { left: 0, top: 0, width: 400, height: 300 },
      currentZoom: "fit",
      currentPan: { x: 0, y: 0 },
      nextZoom: 1,
      base1to1Width: 1200,
      base1to1Height: 900,
      maxPanX: 800,
      maxPanY: 800,
    });
    expect(pan).toEqual({ x: -200, y: 0 });
  });

  it("supports hold-\\-to-peek (>220ms restores on keyup) vs quick tap toggle", () => {
    vi.useFakeTimers();
    const toggleShowBefore = vi.fn();
    const ctx = makeShortcutCtx({ toggleShowBefore });

    // Quick tap (80ms) -> toggles once, stays toggled on keyup
    handleSingleKeyShortcut(new KeyboardEvent("keydown", { key: "\\", cancelable: true }), ctx);
    expect(toggleShowBefore).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(80);
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "\\" }));
    expect(toggleShowBefore).toHaveBeenCalledTimes(1);

    // Hold (>220ms) -> toggles on keydown, ignores repeats, restores on keyup
    toggleShowBefore.mockClear();
    handleSingleKeyShortcut(new KeyboardEvent("keydown", { key: "\\", cancelable: true }), ctx);
    handleSingleKeyShortcut(
      new KeyboardEvent("keydown", { key: "\\", repeat: true, cancelable: true }),
      ctx
    );
    expect(toggleShowBefore).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(320);
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "\\" }));
    expect(toggleShowBefore).toHaveBeenCalledTimes(2);
  });

  it("exits Side-by-Side B/A on \\ and Y, toggles Side-by-Side on Shift+Y, and triggers Paste Previous on Ctrl/Cmd+Alt+V", () => {
    const toggleShowBefore = vi.fn();
    const toggleSplitView = vi.fn();
    const setShowBefore = vi.fn();
    const pastePreviousEdits = vi.fn(() => true);
    const ctx = makeShortcutCtx({
      toggleShowBefore,
      toggleSplitView,
      setShowBefore,
      pastePreviousEdits,
    });

    // Shift+Y toggles Side-by-Side B/A ON
    expect(getSideBySideBeforeAfter()).toBe(false);
    handleSingleKeyShortcut(
      new KeyboardEvent("keydown", { key: "Y", shiftKey: true, cancelable: true }),
      ctx
    );
    expect(getSideBySideBeforeAfter()).toBe(true);
    expect(setShowBefore).toHaveBeenCalledWith(false);

    // Pressing \ exits Side-by-Side B/A immediately and toggles Before/After
    handleSingleKeyShortcut(
      new KeyboardEvent("keydown", { key: "\\", cancelable: true }),
      ctx
    );
    expect(getSideBySideBeforeAfter()).toBe(false);
    expect(toggleShowBefore).toHaveBeenCalledTimes(1);

    // Re-enable Side-by-Side with Shift+Y, then press plain Y -> exits Side-by-Side and toggles Split
    handleSingleKeyShortcut(
      new KeyboardEvent("keydown", { key: "Y", shiftKey: true, cancelable: true }),
      ctx
    );
    expect(getSideBySideBeforeAfter()).toBe(true);
    handleSingleKeyShortcut(
      new KeyboardEvent("keydown", { key: "y", cancelable: true }),
      ctx
    );
    expect(getSideBySideBeforeAfter()).toBe(false);
    expect(toggleSplitView).toHaveBeenCalledTimes(1);

    // Ctrl+Alt+V triggers pastePreviousEdits
    const consumed = handleModifiedShortcut(
      new KeyboardEvent("keydown", { key: "v", ctrlKey: true, altKey: true, cancelable: true }),
      ctx
    );
    expect(consumed).toBe(true);
    expect(pastePreviousEdits).toHaveBeenCalledTimes(1);
  });

  it("keeps 2-finger pinch-zoom enabled inside Mask, Spot, and Crop modes in DevelopView, and supports Surround + Spacebar Hand + Side-by-Side", async () => {
    stubCanvas2dAndImageDecode();
    const backend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    const cache = createMediaCache();

    let vpApi: ReturnType<typeof useViewport> | null = null;
    const ModeBridge: React.FC = () => {
      const vp = useViewport();
      vpApi = vp;
      return null;
    };

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <ModeBridge />
        <DevelopView />
      </DarkKnightProvider>
    );

    const viewport = await screen.findByTestId("develop-stage-viewport");
    await waitFor(() => {
      expect(viewport.getAttribute("data-pinch-enabled")).toBe("true");
    });

    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, width: 400, height: 600, right: 400, bottom: 600, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);

    const fireTouch = (type: string, id: number, x: number, y: number, isPrimary = id === 1) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(ev, { pointerId: id, pointerType: "touch", clientX: x, clientY: y, isPrimary });
      fireEvent(viewport, ev);
    };

    // Enter Mask Mode -> 2-finger pinch-zoom MUST still zoom cleanly!
    act(() => {
      vpApi!.toggleMaskMode();
    });
    expect(vpApi!.maskMode).toBe(true);
    expect(viewport.getAttribute("data-pinch-enabled")).toBe("true");
    fireTouch("pointerdown", 1, 150, 300, true);
    fireTouch("pointerdown", 2, 230, 300, false);
    fireTouch("pointermove", 2, 390, 300, false); // dist 80 -> 240 (3x from 0.5 -> 1.5x = 150%)
    expect(viewport.getAttribute("data-zoom-level")).not.toBe("fit");
    fireTouch("pointerup", 1, 150, 300, true);
    fireTouch("pointerup", 2, 390, 300, false);

    // Spacebar temporary Hand Pan activates without exiting Mask Mode
    fireEvent.keyDown(window, { key: " ", code: "Space" });
    expect(viewport.getAttribute("data-space-pan")).toBe("true");
    expect(vpApi!.maskMode).toBe(true);
    fireEvent.keyUp(window, { key: " ", code: "Space" });
    expect(viewport.getAttribute("data-space-pan")).toBe("false");
    expect(vpApi!.maskMode).toBe(true);

    // Reset zoom & enter Spot Mode -> 2-finger pinch-zoom still enabled and works!
    act(() => {
      vpApi!.setZoomLevel("fit");
      vpApi!.toggleSpotMode();
    });
    expect(vpApi!.spotMode).toBe(true);
    fireTouch("pointerdown", 10, 150, 300, true);
    fireTouch("pointerdown", 11, 210, 300, false);
    fireTouch("pointermove", 11, 330, 300, false);
    expect(viewport.getAttribute("data-zoom-level")).not.toBe("fit");
    fireTouch("pointerup", 10, 150, 300, true);
    fireTouch("pointerup", 11, 330, 300, false);

    // Enter Crop Mode -> 2-finger pinch-zoom still enabled and works!
    act(() => {
      vpApi!.setZoomLevel("fit");
      vpApi!.toggleCropMode();
    });
    expect(vpApi!.cropMode).toBe(true);
    fireTouch("pointerdown", 20, 150, 300, true);
    fireTouch("pointerdown", 21, 210, 300, false);
    fireTouch("pointermove", 21, 330, 300, false);
    expect(viewport.getAttribute("data-zoom-level")).not.toBe("fit");
    fireTouch("pointerup", 20, 150, 300, true);
    fireTouch("pointerup", 21, 330, 300, false);

    // Exit Crop Mode and test Surround Gray cycling + persistence + Side-by-Side Before/After
    act(() => {
      vpApi!.exitCropMode();
    });
    const surroundBtn = screen.getByTestId("btn-surround-toggle");
    expect(viewport.getAttribute("data-surround")).toBe("dark-gray");
    fireEvent.click(surroundBtn);
    expect(viewport.getAttribute("data-surround")).toBe("black");
    expect(localStorage.getItem(STAGE_SURROUND_STORAGE_KEY)).toBe("black");
    expect(document.documentElement.getAttribute("data-surround")).toBe("black");
    expect(document.documentElement.style.getPropertyValue("--dk-stage-surround")).toBe("#0c0c0c");

    fireEvent.click(screen.getByTestId("btn-side-by-side"));
    expect(screen.getByTestId("before-side-by-side-pane")).toBeTruthy();
    expect(screen.getByTestId("side-by-side-after-badge")).toBeTruthy();
    fireEvent.click(screen.getByTestId("btn-side-by-side"));

    // Ctrl+Wheel zooms smoothly anchored to cursor; plain Wheel pans when zoomed
    act(() => {
      vpApi!.setZoomLevel("fit");
    });
    const zoomWheel = new WheelEvent("wheel", {
      deltaY: -120,
      ctrlKey: true,
      clientX: 280,
      clientY: 220,
      bubbles: true,
      cancelable: true,
    });
    viewport.dispatchEvent(zoomWheel);
    await waitFor(() => {
      expect(viewport.getAttribute("data-zoom-level")).not.toBe("fit");
    });
    const panBeforeWheel = Number(viewport.getAttribute("data-pan-x"));
    const panWheel = new WheelEvent("wheel", {
      deltaX: 40,
      deltaY: 25,
      bubbles: true,
      cancelable: true,
    });
    viewport.dispatchEvent(panWheel);
    await waitFor(() => {
      expect(Number(viewport.getAttribute("data-pan-x"))).toBe(panBeforeWheel - 40);
    });
  });

  it("syncs zoom/pan in ReferencePane and supports Swap and Unpin controls", async () => {
    stubCanvas2dAndImageDecode();
    const backend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    const seeded = await backend.listPhotos();
    const cache = createMediaCache();

    let vpApi: ReturnType<typeof useViewport> | null = null;
    let catApi: ReturnType<typeof useCatalog> | null = null;

    const RefHarness: React.FC = () => {
      const vp = useViewport();
      const cat = useCatalog();
      vpApi = vp;
      catApi = cat;
      return <ReferencePane referencePhotoId={vp.referencePhotoId ?? seeded[1]?.id ?? seeded[0].id} />;
    };

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <RefHarness />
      </DarkKnightProvider>
    );

    const pane = await screen.findByTestId("develop-reference-pane");
    act(() => {
      vpApi!.setZoomLevel(2);
      vpApi!.setPanOffset({ x: 45, y: -30 });
    });
    expect(pane.getAttribute("data-zoom-level")).toBe("200");
    expect(pane.getAttribute("data-pan-x")).toBe("45");
    expect(pane.getAttribute("data-pan-y")).toBe("-30");

    if (seeded.length >= 2) {
      act(() => {
        catApi!.selectPhoto(seeded[0].id);
        vpApi!.pinReferencePhoto(seeded[1].id);
      });
      fireEvent.click(screen.getByTestId("btn-reference-swap"));
      await waitFor(() => {
        expect(catApi!.selectedPhotoId).toBe(seeded[1].id);
        expect(vpApi!.referencePhotoId).toBe(seeded[0].id);
      });

      fireEvent.click(screen.getByTestId("btn-reference-unpin"));
      expect(vpApi!.referenceViewActive).toBe(false);
    }
  });
});

describe("v0.83.0 Mobile Darkroom Redesign (Category Tool Rail, <=34% Tray, >=44px HUD, Undo-Guarded Reset)", () => {
  it("renders focused 6-category tool rail (Light/Color/Effects/Detail/Masks/Presets), mini histogram pill, and expandable All Controls", async () => {
    stubCanvas2dAndImageDecode();
    const backend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    const cache = createMediaCache();

    const Harness: React.FC = () => {
      const { setActiveModule } = useUi();
      React.useEffect(() => {
        setActiveModule("develop");
      }, [setActiveModule]);
      return <MobileWorkspaceDevelopSheet isMobile />;
    };

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <Harness />
      </DarkKnightProvider>
    );

    const rail = await screen.findByTestId("mobile-category-rail");
    expect(rail).toBeTruthy();

    for (const cat of ["light", "color", "effects", "detail", "masks", "presets"] as MobileEditCategory[]) {
      expect(screen.getByTestId(`mobile-cat-${cat}`)).toBeTruthy();
    }

    // Default category is Light with compact sliders including Whites
    expect(screen.getByTestId("mobile-cat-panel-light")).toBeTruthy();
    expect(screen.getByTestId("slider-exposure")).toBeTruthy();
    expect(screen.getByTestId("slider-whites")).toBeTruthy();
    expect(screen.getByTestId("slider-blacks")).toBeTruthy();

    // Switch to Presets -> renders PresetsSidebarPanel without desktop NavigatorPanel inside the 34% tray
    fireEvent.click(screen.getByTestId("mobile-cat-presets"));
    expect(screen.getByTestId("mobile-cat-panel-presets")).toBeTruthy();
    expect(screen.queryByTestId("navigator-panel")).toBeNull();

    // Switch to Color -> shows Temp/Tint/Vibrance/Saturation (and NOT Exposure)
    fireEvent.click(screen.getByTestId("mobile-cat-color"));
    expect(screen.getByTestId("mobile-cat-panel-color")).toBeTruthy();
    expect(screen.getByTestId("slider-temperature")).toBeTruthy();
    expect(screen.queryByTestId("slider-exposure")).toBeNull();

    // Switch to Effects & Detail
    fireEvent.click(screen.getByTestId("mobile-cat-effects"));
    expect(screen.getByTestId("slider-clarity")).toBeTruthy();
    fireEvent.click(screen.getByTestId("mobile-cat-detail"));
    expect(screen.getByTestId("slider-sharpness")).toBeTruthy();

    // Toggle collapsible mini histogram pill
    expect(screen.queryByTestId("mobile-mini-histogram-box")).toBeNull();
    fireEvent.click(screen.getByTestId("mobile-mini-histogram-pill"));
    expect(screen.getByTestId("mobile-mini-histogram-box")).toBeTruthy();

    // Expand All Controls -> transitions sheet to tall detent
    fireEvent.click(screen.getByTestId("mobile-all-controls-btn"));
    expect(screen.getByTestId("mobile-develop-sheet").getAttribute("data-sheet-height")).toBe("tall");
  });

  it("guards mobile Reset with a 1-tap Undo Reset toast that restores edits cleanly", async () => {
    const backend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    const cache = createMediaCache();

    let devApi: ReturnType<typeof useDevelop> | null = null;
    const HudHarness: React.FC = () => {
      const dev = useDevelop();
      devApi = dev;
      return (
        <div>
          <MobileDevelopHud />
          <div data-testid="hud-exp-val">{dev.selectedPhoto?.edits.exposure ?? 0}</div>
        </div>
      );
    };

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <HudHarness />
      </DarkKnightProvider>
    );

    await screen.findByTestId("mobile-develop-hud");
    await waitFor(() => {
      expect(devApi?.selectedPhoto).toBeTruthy();
    });

    // Apply a non-trivial edit
    act(() => {
      devApi!.updateEditPatch({ exposure: 1.5 }, "Adjust Exposure", true);
    });
    expect(Number(screen.getByTestId("hud-exp-val").textContent)).toBe(1.5);

    // Tap Reset -> resets edits AND shows 1-tap Undo Reset toast
    const resetBtn = screen.getByTestId("mobile-hud-reset");
    expect((resetBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(resetBtn);

    await waitFor(() => {
      expect(Number(screen.getByTestId("hud-exp-val").textContent)).toBe(0);
    });
    expect(screen.getByTestId("mobile-reset-undo-toast")).toBeTruthy();

    // Tap Undo Reset -> immediately restores +1.5 exposure!
    fireEvent.click(screen.getByTestId("btn-undo-mobile-reset"));
    await waitFor(() => {
      expect(Number(screen.getByTestId("hud-exp-val").textContent)).toBe(1.5);
    });
    expect(screen.queryByTestId("mobile-reset-undo-toast")).toBeNull();
  });

  it("enforces <=34% mobile half-sheet height, >=44px HUD targets, unclipped .crop-overlay, scroll-lock & neutral mobile tokens", async () => {
    const fsMod = (await import("node:fs" as string)) as {
      readFileSync: (filePath: string, encoding: string) => string;
    };
    const pathMod = (await import("node:path" as string)) as {
      resolve: (...segments: string[]) => string;
    };
    const cwd =
      (globalThis as unknown as { process?: { cwd?: () => string } }).process?.cwd?.() ?? ".";
    const mobileCss = fsMod.readFileSync(pathMod.resolve(cwd, "src/styles/mobile.css"), "utf8");
    const mobileErgonomicsCss = fsMod.readFileSync(
      pathMod.resolve(cwd, "src/styles/mobileErgonomics.css"),
      "utf8"
    );
    const cropZoomCss = fsMod.readFileSync(
      pathMod.resolve(cwd, "src/styles/cropZoom.css"),
      "utf8"
    );
    expect(mobileCss).toMatch(/\.mobile-develop-sheet\.is-half\s*\{[^}]*flex:\s*0\s+0\s+34%/);
    expect(mobileErgonomicsCss).toMatch(/\.mobile-hud-btn\s*\{[^}]*min-width:\s*44px[^}]*min-height:\s*44px/);
    expect(mobileErgonomicsCss).toContain('.mobile-category-body[data-slider-scrubbing="true"]');
    expect(mobileCss).not.toContain("#141418");
    expect(mobileErgonomicsCss).not.toContain("#1a1a20");
    expect(cropZoomCss).toMatch(/\.crop-overlay\s*\{[^}]*overflow:\s*visible/);
    expect(cropZoomCss).toMatch(/\.crop-matte-clip\s*\{[^}]*overflow:\s*hidden/);
  });

  it("exports MobileDevelopCategoryTray cleanly for standalone category switching", () => {
    const backend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    const cache = createMediaCache();
    const onExpand = vi.fn();

    const Standalone: React.FC = () => {
      const [cat, setCat] = useState<MobileEditCategory>("light");
      return (
        <MobileDevelopCategoryTray
          activeCategory={cat}
          onChangeCategory={setCat}
          onExpandAllControls={onExpand}
          presetsPanel={<div data-testid="standalone-presets">Presets</div>}
        />
      );
    };

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <Standalone />
      </DarkKnightProvider>
    );

    fireEvent.click(screen.getByTestId("mobile-cat-presets"));
    expect(screen.getByTestId("standalone-presets")).toBeTruthy();
  });
});
