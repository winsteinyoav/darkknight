/**
 * @vitest-environment jsdom
 */
import React, { useRef, useState } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  BW_MIX_BANDS,
  BwMixAdjustmentsLocal,
  BwMixerPanel,
  BwMixerSlice,
  DEFAULT_BW_MIX_LOCAL,
  computeAutoBwMixFromRgba,
} from "../BwMixerPanel";
import {
  MaskIntersectConfigLocal,
  MaskIntersectControls,
} from "../MaskIntersectControls";
import { MasksPanel } from "../MasksPanel";
import {
  HISTOGRAM_SCRUB_THROTTLE_MS,
  HISTOGRAM_TRAILING_IDLE_MS,
  createDevelopRenderScheduler,
} from "../developRenderScheduler";
import { DevelopCanvasOverlays } from "../DevelopStageOverlays";
import { DevelopToolbar } from "../DevelopToolbar";
import {
  ShortcutDispatchContext,
  handleSingleKeyShortcut,
} from "../shortcutActions";
import { ShortcutsModal } from "../ShortcutsModal";
import {
  MaskLayer,
  PhotoRecord,
  createDefaultEditSettings,
  createDefaultMaskLayer,
} from "../../types/darkknight";
import { MaskGeometryPatch } from "../../types/maskTypes";
import { SplitOrientation } from "../../store/storeTypes";
import { createBrowserBackend } from "../../services/backend";
import { DarkKnightProvider, useUi, useViewport } from "../../store/useDarkKnightStore";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  key(index: number): string | null { return Array.from(this.map.keys())[index] ?? null; }
  removeItem(key: string): void { this.map.delete(key); }
  setItem(key: string, value: string): void { this.map.set(key, value); }
}

function makePhoto(id = "photo-d13"): PhotoRecord {
  return {
    id,
    filePath: `demo://${id}`,
    fileName: `${id}.CR3`,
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
      cameraModel: "EOS R50",
      lens: "RF-S 18-45mm",
      iso: 200,
      shutterSpeed: "1/500",
      aperture: 5.6,
      focalLength: 35,
    },
    edits: createDefaultEditSettings(),
  };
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
  HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue(null);
});

afterAll(() => {
  (globalThis as unknown as { PointerEvent: typeof PointerEvent }).PointerEvent =
    originalPointerEvent;
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});

afterEach(() => {
  cleanup();
});

describe("ARCH-054: BwMixerPanel UI & Auto B&W Mix", () => {
  it("toggles B&W, adjusts blue channel, runs Auto Mix, and resets all 8 bands", () => {
    const commits: string[] = [];
    const patches: Array<{ patch: BwMixerSlice; label?: string; commit?: boolean }> = [];

    // Synthetic 4x2 source buffer with blue sky top row and warm orange ground bottom row
    const bufData = new Uint8ClampedArray(4 * 2 * 4);
    for (let x = 0; x < 4; x++) {
      const i = x * 4;
      bufData[i] = 40; bufData[i + 1] = 110; bufData[i + 2] = 235; bufData[i + 3] = 255;
      const j = (4 + x) * 4;
      bufData[j] = 235; bufData[j + 1] = 155; bufData[j + 2] = 55; bufData[j + 3] = 255;
    }

    const Harness: React.FC = () => {
      const [slice, setSlice] = useState<BwMixerSlice>({
        bwEnabled: false,
        bwMix: { ...DEFAULT_BW_MIX_LOCAL },
      });
      return (
        <BwMixerPanel
          edits={slice}
          getSourceAnalysisBuffer={() => ({ data: bufData, width: 4, height: 2 })}
          onPatch={(patch, label, commit) => {
            patches.push({ patch, label, commit });
            setSlice((prev) => ({
              bwEnabled: patch.bwEnabled !== undefined ? patch.bwEnabled : prev.bwEnabled,
              bwMix: patch.bwMix ? { ...DEFAULT_BW_MIX_LOCAL, ...prev.bwMix, ...patch.bwMix } : prev.bwMix,
            }));
            if (commit && label) commits.push(label);
          }}
          onCommit={(label) => {
            if (label) commits.push(label);
          }}
        />
      );
    };

    render(<Harness />);
    expect(screen.getByTestId("panel-bw-mixer").getAttribute("data-expanded")).toBe("false");

    const toggle = screen.getByTestId("toggle-bw-mix");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("panel-bw-mixer").getAttribute("data-expanded")).toBe("true");
    expect(commits[0]).toBe("Toggle Black & White");

    // Verify all 8 band sliders and exact testids exist
    for (const band of BW_MIX_BANDS) {
      expect(screen.getByTestId(`slider-bwMix-${band.key}`)).toBeTruthy();
      expect(screen.getByTestId(`slider-value-bwMix-${band.key}`)).toBeTruthy();
      expect(screen.getByTestId(`slider-label-bwMix-${band.key}`)).toBeTruthy();
    }

    // Drag blue slider to -80
    const blueSlider = screen.getByTestId("slider-bwMix-blue") as HTMLInputElement;
    fireEvent.change(blueSlider, { target: { value: "-80" } });
    fireEvent.pointerUp(blueSlider);
    expect(blueSlider.value).toBe("-80");
    expect(screen.getByTestId("slider-value-bwMix-blue").textContent).toBe("-80");
    expect(commits).toContain("B&W Blues");

    // Auto B&W Mix produces balanced non-zero channel separation in 1 History step
    fireEvent.click(screen.getByTestId("btn-auto-bw-mix"));
    expect(commits).toContain("Auto B&W Mix");
    const autoPatch = patches.find((p) => p.label === "Auto B&W Mix")?.patch.bwMix as BwMixAdjustmentsLocal;
    expect(autoPatch).toBeTruthy();
    expect(autoPatch.blue).toBeLessThan(0);
    expect(autoPatch.orange).toBeGreaterThan(0);

    // Reset Mix zeroes all 8 bands in 1 History step
    fireEvent.click(screen.getByTestId("btn-reset-bw-mix"));
    expect(commits).toContain("Reset B&W Mix");
    for (const band of BW_MIX_BANDS) {
      expect((screen.getByTestId(`slider-bwMix-${band.key}`) as HTMLInputElement).value).toBe("0");
    }
  });

  it("computeAutoBwMixFromRgba falls back to balanced panchromatic mix on null/neutral buffers", () => {
    const fallback = computeAutoBwMixFromRgba(null);
    expect(fallback.blue).toBeLessThan(0);
    expect(fallback.orange).toBeGreaterThan(0);
    const neutralBuf = new Uint8ClampedArray([128, 128, 128, 255, 64, 64, 64, 255]);
    const neutralMix = computeAutoBwMixFromRgba({ data: neutralBuf, width: 2, height: 1 });
    expect(neutralMix.blue).toBeLessThan(0);
    expect(neutralMix.orange).toBeGreaterThan(0);
  });
});

describe("ARCH-055: MaskIntersectControls & MasksPanel Range Intersection", () => {
  it("switches between none, luminance, and colorRange on Linear/Radial masks and updates mask.intersect", () => {
    const commits: string[] = [];
    const Harness: React.FC = () => {
      const [mask, setMask] = useState<MaskLayer>(() => createDefaultMaskLayer("linear", 1, "m-lin"));
      return (
        <MasksPanel
          masks={[mask]}
          activeMaskId={mask.id}
          showMaskOverlay={false}
          onAddMask={vi.fn()}
          onSelectMask={vi.fn()}
          onToggleOverlay={vi.fn()}
          onToggleEnabled={vi.fn()}
          onToggleInverted={vi.fn()}
          onDuplicateMask={vi.fn()}
          onDeleteMask={vi.fn()}
          onChangeGeometry={(_id, patch: MaskGeometryPatch) => {
            setMask((prev) => ({ ...prev, ...(patch as Partial<MaskLayer>) }));
          }}
          onChangeAdjustment={vi.fn()}
          onCommit={(label) => { if (label) commits.push(label); }}
          onResetMaskAdjustments={vi.fn()}
          defaultOpen
        />
      );
    };

    render(<Harness />);
    const modeSelect = screen.getByTestId("select-mask-intersect-mode") as HTMLSelectElement;
    expect(modeSelect.value).toBe("none");
    expect(screen.queryByTestId("slider-mask-intersect-min")).toBeNull();

    // Switch to Luminance Range
    fireEvent.change(modeSelect, { target: { value: "luminance" } });
    expect(modeSelect.value).toBe("luminance");
    expect(commits).toContain("Mask Intersect: Luminance Range");

    const minSlider = screen.getByTestId("slider-mask-intersect-min") as HTMLInputElement;
    const maxSlider = screen.getByTestId("slider-mask-intersect-max") as HTMLInputElement;
    const featherSlider = screen.getByTestId("slider-mask-intersect-feather") as HTMLInputElement;
    expect(minSlider.value).toBe("50");
    expect(maxSlider.value).toBe("100");
    expect(featherSlider.value).toBe("35");

    fireEvent.change(minSlider, { target: { value: "65" } });
    fireEvent.pointerUp(minSlider);
    expect(screen.getByTestId("slider-value-mask-intersect-min").textContent).toBe("65%");
    expect(commits).toContain("Mask Intersect Luma Min");

    // Switch to Color Range
    fireEvent.change(modeSelect, { target: { value: "colorRange" } });
    expect(modeSelect.value).toBe("colorRange");
    expect(commits).toContain("Mask Intersect: Color Range");
    expect(screen.queryByTestId("slider-mask-intersect-min")).toBeNull();

    const hueSlider = screen.getByTestId("slider-mask-intersect-hue") as HTMLInputElement;
    const rangeSlider = screen.getByTestId("slider-mask-intersect-range") as HTMLInputElement;
    expect(hueSlider.value).toBe("210");
    expect(rangeSlider.value).toBe("30");

    fireEvent.change(hueSlider, { target: { value: "195" } });
    fireEvent.pointerUp(hueSlider);
    expect(screen.getByTestId("slider-value-mask-intersect-hue").textContent).toBe("195°");
    expect(commits).toContain("Mask Intersect Hue");
  });

  it("hides MaskIntersectControls for primary luminance/colorRange masks and persists mapped lumaMin 0..1", () => {
    const lumaMask = createDefaultMaskLayer("luminance", 1, "m-luma");
    const { rerender } = render(
      <MaskIntersectControls
        mask={lumaMask}
        onChangeGeometry={vi.fn()}
        onCommit={vi.fn()}
      />
    );
    expect(screen.queryByTestId("select-mask-intersect-mode")).toBeNull();

    const patches: MaskIntersectConfigLocal[] = [];
    const radialMask = {
      ...createDefaultMaskLayer("radial", 2, "m-rad"),
      intersect: { mode: "luminance", lumaMin: 0.4, lumaMax: 0.9, colorHue: 210, colorRange: 30, colorSatMin: 0.15, feather: 35 },
    } as unknown as MaskLayer;

    rerender(
      <MaskIntersectControls
        mask={radialMask}
        onChangeGeometry={(_id, patch) => {
          const inter = (patch as unknown as { intersect?: MaskIntersectConfigLocal }).intersect;
          if (inter) patches.push(inter);
        }}
        onCommit={vi.fn()}
      />
    );
    fireEvent.change(screen.getByTestId("slider-mask-intersect-min"), { target: { value: "25" } });
    expect(patches[patches.length - 1]?.lumaMin).toBeCloseTo(0.25, 4);
  });
});

describe("ARCH-056: developRenderScheduler rAF Coalescing & 64ms Histogram Backoff", () => {
  it("coalesces rapid edits to 1 render/rAF and throttles histogram to 64ms + 80ms trailing flush", () => {
    let clock = 1000;
    let nextRafId = 1;
    let nextTimerId = 1;
    const rafQueue = new Map<number, FrameRequestCallback>();
    const timers = new Map<number, { cb: () => void; at: number }>();

    const scheduler = createDevelopRenderScheduler({
      now: () => clock,
      raf: (cb) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      },
      cancelRaf: (id) => { rafQueue.delete(id); },
      setTimeoutFn: (cb, ms) => {
        const id = nextTimerId++;
        timers.set(id, { cb, at: clock + ms });
        return id;
      },
      clearTimeoutFn: (id) => { timers.delete(id); },
    });

    const renderedValues: number[] = [];
    const histValues: number[] = [];

    // 1. Immediate first frame runs synchronously
    scheduler.renderImmediate(() => renderedValues.push(0), () => histValues.push(0));
    expect(renderedValues).toEqual([0]);
    expect(histValues).toEqual([0]);

    // 2. Rapid burst of 6 edits within one 16ms frame coalesces into a single rAF render
    clock += 16;
    for (let v = 1; v <= 6; v++) {
      scheduler.scheduleRender(() => renderedValues.push(v), () => histValues.push(v));
    }
    expect(rafQueue.size).toBe(1);
    const firstRaf = Array.from(rafQueue.entries())[0];
    rafQueue.delete(firstRaf[0]);
    firstRaf[1](clock);

    expect(renderedValues).toEqual([0, 6]);
    // Only 16ms elapsed (< 64ms), so histogram is backed off until trailing idle timer!
    expect(histValues).toEqual([0]);
    expect(timers.size).toBe(1);

    // 3. Another scrub frame at +70ms (>= 64ms since first hist) reads histogram live
    clock += HISTOGRAM_SCRUB_THROTTLE_MS + 6;
    scheduler.scheduleRender(() => renderedValues.push(7), () => histValues.push(7));
    const secondRaf = Array.from(rafQueue.entries())[0];
    rafQueue.delete(secondRaf[0]);
    secondRaf[1](clock);
    expect(renderedValues).toEqual([0, 6, 7]);
    expect(histValues).toEqual([0, 7]);
    expect(timers.size).toBe(0);

    // 4. Final scrub frame 16ms later is throttled, then 80ms trailing timer flushes exact final histogram
    clock += 16;
    scheduler.scheduleRender(() => renderedValues.push(8), () => histValues.push(8));
    const thirdRaf = Array.from(rafQueue.entries())[0];
    rafQueue.delete(thirdRaf[0]);
    thirdRaf[1](clock);
    expect(histValues).toEqual([0, 7]);
    expect(timers.size).toBe(1);

    clock += HISTOGRAM_TRAILING_IDLE_MS;
    for (const [id, t] of Array.from(timers.entries())) {
      if (t.at <= clock) {
        timers.delete(id);
        t.cb();
      }
    }
    expect(histValues).toEqual([0, 7, 8]);
  });
});

describe("ARCH-054 & ARCH-057: V Shortcut, Split Badges, Double-Click Recenter & Orientation", () => {
  it("dispatches V shortcut in Develop mode to toggle bwEnabled in 1 History step and lists V in ShortcutsModal", () => {
    const updateEditPatch = vi.fn();
    const photo = makePhoto("p-bw");
    const ctx = {
      activeModule: "develop",
      libraryView: "grid",
      selectedPhotoId: photo.id,
      selectedPhoto: photo,
      cropMode: false,
      maskMode: false,
      activeMaskId: null,
      spotMode: false,
      activeSpotId: null,
      autoAdvance: false,
      clipboard: null,
      gridColumnCount: 4,
      updateEditPatch,
    } as unknown as ShortcutDispatchContext;

    handleSingleKeyShortcut(new KeyboardEvent("keydown", { key: "v" }), ctx);
    expect(updateEditPatch).toHaveBeenCalledWith({ bwEnabled: true }, "Toggle Black & White", true);

    // Toggles off when already enabled
    const bwPhoto = { ...photo, edits: { ...photo.edits, bwEnabled: true } as PhotoRecord["edits"] };
    handleSingleKeyShortcut(new KeyboardEvent("keydown", { key: "v" }), { ...ctx, selectedPhoto: bwPhoto });
    expect(updateEditPatch).toHaveBeenLastCalledWith({ bwEnabled: false }, "Toggle Black & White", true);

    // Does not trigger in Library mode
    updateEditPatch.mockClear();
    handleSingleKeyShortcut(new KeyboardEvent("keydown", { key: "v" }), { ...ctx, activeModule: "library" });
    expect(updateEditPatch).not.toHaveBeenCalled();

    // ShortcutsModal documents V
    const backend = createBrowserBackend({ storage: new MemoryStorage() });
    const ModalProbe: React.FC = () => {
      const { openShortcutsModal } = useUi();
      return (
        <>
          <button type="button" data-testid="open-shortcuts" onClick={openShortcutsModal}>Open</button>
          <ShortcutsModal />
        </>
      );
    };
    render(
      <DarkKnightProvider backend={backend}>
        <ModalProbe />
      </DarkKnightProvider>
    );
    fireEvent.click(screen.getByTestId("open-shortcuts"));
    expect(screen.getByTestId("shortcuts-modal").textContent).toContain("Toggle Black & White");
  });

  it("renders BEFORE/AFTER split badges, recenters split-divider on double-click, and toggles vertical/horizontal orientation", () => {
    const photo = makePhoto("p-split");
    const SplitHarness: React.FC = () => {
      const canvasRef = useRef<HTMLCanvasElement | null>(null);
      const [pos, setPos] = useState(0.28);
      const [orientation, setOrientation] = useState<SplitOrientation>("vertical");
      return (
        <div>
          <button
            type="button"
            data-testid="harness-toggle-orient"
            onClick={() => setOrientation((o) => (o === "vertical" ? "horizontal" : "vertical"))}
          >
            Toggle
          </button>
          <canvas ref={canvasRef} width={400} height={300} />
          <DevelopCanvasOverlays
            selectedPhoto={photo}
            imageReady
            wbPickerMode={false}
            wbLoupe={null}
            cropMode={false}
            maskMode={false}
            spotMode={false}
            activeMask={null}
            spotList={[]}
            rotWidth={400}
            rotHeight={300}
            aspectPreset="free"
            isSplit
            splitPosition={pos}
            splitOrientation={orientation}
            canvasRef={canvasRef}
            onSplitPositionChange={setPos}
            onSplitRecenter={() => setPos(0.5)}
            onMaskDragStateChange={vi.fn()}
          />
        </div>
      );
    };

    render(<SplitHarness />);
    expect(screen.getByTestId("split-badge-before").textContent).toBe("BEFORE");
    expect(screen.getByTestId("split-badge-after").textContent).toBe("AFTER");
    expect(screen.getByTestId("split-before-label").textContent).toBe("BEFORE");
    expect(screen.getByTestId("split-after-label").textContent).toBe("AFTER");

    const divider = screen.getByTestId("split-divider");
    expect(divider.getAttribute("data-orientation")).toBe("vertical");
    expect(divider.getAttribute("aria-valuenow")).toBe("28");

    // Double-click recenters cleanly back to 50%
    fireEvent.doubleClick(divider);
    expect(divider.getAttribute("aria-valuenow")).toBe("50");

    // Toggle to horizontal orientation and drag vertically
    fireEvent.click(screen.getByTestId("harness-toggle-orient"));
    expect(divider.getAttribute("data-orientation")).toBe("horizontal");
    const canvas = document.querySelector("canvas")!;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 100, width: 400, height: 200, right: 400, bottom: 300, x: 0, y: 100, toJSON: () => ({}),
    });
    fireEvent.pointerDown(divider, { button: 0, clientX: 200, clientY: 160, detail: 1 });
    fireEvent.pointerUp(window);
    expect(divider.getAttribute("aria-valuenow")).toBe("30");
  });

  it("toggles splitOrientation via DevelopToolbar btn-split-orientation in Split mode", async () => {
    const backend = createBrowserBackend({ storage: new MemoryStorage() });
    const ToolbarProbe: React.FC = () => {
      const vp = useViewport();
      return (
        <div>
          <div
            data-testid="split-state-probe"
            data-mode={vp.beforeAfterMode}
            data-orientation={vp.splitOrientation}
            data-pos={String(vp.splitPosition)}
          />
          <button type="button" data-testid="probe-split" onClick={vp.toggleSplitView}>Split</button>
          <DevelopToolbar rendererMode="webgl2" />
        </div>
      );
    };

    render(
      <DarkKnightProvider backend={backend}>
        <ToolbarProbe />
      </DarkKnightProvider>
    );

    // Wait for initial demo photo to load so DevelopToolbar buttons are enabled
    await waitFor(() => {
      expect((screen.getByTestId("btn-split-view") as HTMLButtonElement).disabled).toBe(false);
    });

    // Orientation button appears when Split view is active
    expect(screen.queryByTestId("btn-split-orientation")).toBeNull();
    fireEvent.click(screen.getByTestId("btn-split-view"));

    const orientBtn = (await screen.findByTestId("btn-split-orientation")) as HTMLButtonElement;
    expect(orientBtn.disabled).toBe(false);
    expect(screen.getByTestId("split-state-probe").getAttribute("data-orientation")).toBe("vertical");
    fireEvent.click(orientBtn);
    expect(screen.getByTestId("split-state-probe").getAttribute("data-orientation")).toBe("horizontal");
    fireEvent.click(orientBtn);
    expect(screen.getByTestId("split-state-probe").getAttribute("data-orientation")).toBe("vertical");
  });
});
