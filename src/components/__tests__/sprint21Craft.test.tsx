/**
 * @vitest-environment jsdom
 */
import React, { useState } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  NavigatorPanel,
  computeNavigatorViewportRect,
  computePanFromNavigatorPoint,
} from "../NavigatorPanel";
import { DevelopColorAccordion, D11ColorToolsSlice } from "../DevelopColorAccordion";
import { applyPanelBypasses } from "../PanelBypassSwitch";
import { isCopyGroupModified } from "../CopySettingsModal";
import { MasksPanel } from "../MasksPanel";
import { MaskCanvasOverlay } from "../MaskCanvasOverlay";
import {
  BrushStrokeSegment,
  D11MaskLayer,
  buildBrushStrokeSegments,
  getBrushToolSettings,
  mergeBrushStrokes,
  resetBrushToolSettings,
  simplifyPolylineRdp,
} from "../brushPaintHelper";
import {
  ShortcutDispatchContext,
  handleSingleKeyShortcut,
} from "../shortcutActions";
import { DevelopPanel } from "../DevelopPanel";
import {
  EditSettings,
  MaskLayer,
  PhotoRecord,
  createDefaultEditSettings,
  createDefaultMaskLayer,
} from "../../types/darkknight";
import { createDefaultColorToolsSlice } from "../../types/colorTools";
import { createBrowserBackend } from "../../services/backend";
import { MediaCache } from "../../services/mediaCache";
import {
  DarkKnightProvider,
  useViewport,
} from "../../store/useDarkKnightStore";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  key(index: number): string | null { return Array.from(this.map.keys())[index] ?? null; }
  removeItem(key: string): void { this.map.delete(key); }
  setItem(key: string, value: string): void { this.map.set(key, value); }
}

function makePhoto(id: string, asShotKelvin?: number): PhotoRecord {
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
      ...(asShotKelvin ? { asShotKelvin } : {}),
    } as PhotoRecord["exif"],
    edits: createDefaultEditSettings(),
  };
}

function makeBrushMask(id = "mask-brush-1", strokes: BrushStrokeSegment[] = []): D11MaskLayer {
  const base = createDefaultMaskLayer("radial", 1, id);
  return { ...base, name: "Brush Mask 1", type: "brush", brushStrokes: strokes };
}

const ViewportProbe: React.FC = () => {
  const { zoomLevel, panOffset } = useViewport();
  return (
    <div
      data-testid="viewport-probe"
      data-zoom={String(zoomLevel)}
      data-pan-x={String(panOffset.x)}
      data-pan-y={String(panOffset.y)}
    />
  );
};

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
  // Prevent jsdom "HTMLCanvasElement.prototype.getContext not implemented" stderr in Histogram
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
  resetBrushToolSettings();
});

afterEach(() => {
  cleanup();
});

describe("ARCH-048: Pro Darkroom Navigator Minimap", () => {
  it("computes bidirectional viewport rect & pan mapping accurately", () => {
    const fitRect = computeNavigatorViewportRect("fit", { x: 0, y: 0 }, 1600, 1067);
    expect(fitRect.visible).toBe(false);

    const rect200 = computeNavigatorViewportRect(2, { x: 0, y: 0 }, 1600, 1067, 720, 500, 1);
    expect(rect200.visible).toBe(true);
    expect(rect200.widthPct).toBeLessThan(35);
    expect(rect200.leftPct + rect200.widthPct / 2).toBeCloseTo(50, 1);

    const topLeftPan = computePanFromNavigatorPoint(0.15, 0.2, rect200);
    expect(topLeftPan.x).toBeGreaterThan(0);
    expect(topLeftPan.y).toBeGreaterThan(0);

    const shiftedRect = computeNavigatorViewportRect(2, topLeftPan, 1600, 1067, 720, 500, 1);
    expect(shiftedRect.leftPct).toBeLessThan(rect200.leftPct);
    expect(shiftedRect.topPct).toBeLessThan(rect200.topPct);
  });

  it("switches Fit / 1:1 / 2:1 zoom pills and live-pans viewport on drag inside Navigator", async () => {
    const storage = new MemoryStorage();
    storage.setItem("darkknight_seeded_v1", "true");
    storage.setItem("darkknight_catalog_v1", JSON.stringify([makePhoto("nav-1")]));
    const backend = createBrowserBackend({ storage, autoSeed: false });
    const cache = new MediaCache();
    cache.setThumbnail("nav-1", {
      photoId: "nav-1",
      width: 320,
      height: 213,
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
    });

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <NavigatorPanel />
        <ViewportProbe />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("navigator-preview-img").tagName).toBe("IMG");
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(screen.getByTestId("btn-nav-zoom-fit").getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByTestId("navigator-viewport-rect")).toBeNull();

    // Switch to 2:1 -> reveals viewport rect
    fireEvent.click(screen.getByTestId("btn-nav-zoom-200"));
    expect(screen.getByTestId("btn-nav-zoom-200").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("viewport-probe").getAttribute("data-zoom")).toBe("2");
    const rectEl = screen.getByTestId("navigator-viewport-rect");
    expect(rectEl).toBeTruthy();

    // Drag inside Navigator preview stage -> updates panOffset live
    const stageEl = rectEl.parentElement as HTMLElement;
    vi.spyOn(stageEl, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 200, bottom: 133, width: 200, height: 133,
      x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);

    fireEvent.pointerDown(stageEl, { button: 0, clientX: 40, clientY: 30 });
    expect(Number(screen.getByTestId("viewport-probe").getAttribute("data-pan-x"))).toBeGreaterThan(0);
    fireEvent.pointerMove(window, { clientX: 170, clientY: 110 });
    expect(Number(screen.getByTestId("viewport-probe").getAttribute("data-pan-x"))).toBeLessThan(0);
    fireEvent.pointerUp(window, { clientX: 170, clientY: 110 });

    // Switch to 1:1 then Fit
    fireEvent.click(screen.getByTestId("btn-nav-zoom-100"));
    expect(screen.getByTestId("btn-nav-zoom-100").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("viewport-probe").getAttribute("data-zoom")).toBe("1");

    fireEvent.click(screen.getByTestId("btn-nav-zoom-fit"));
    expect(screen.getByTestId("btn-nav-zoom-fit").getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByTestId("navigator-viewport-rect")).toBeNull();
    expect(screen.getByTestId("viewport-probe").getAttribute("data-pan-x")).toBe("0");
  });
});

describe("ARCH-046: Band-Pass Texture Slider UI, Bypass & Copy Group", () => {
  it("renders slider-texture in Effects accordion, commits changes, resets on double-click, and wires bypass/copy", () => {
    const commits: string[] = [];
    const Harness: React.FC = () => {
      const [edits, setEdits] = useState<D11ColorToolsSlice>({
        ...createDefaultColorToolsSlice(),
        texture: 0,
      });
      return (
        <DevelopColorAccordion
          edits={edits}
          defaultOpen={{ effects: true }}
          onChange={(patch) => setEdits((prev) => ({ ...prev, ...patch }))}
          onCommit={(label) => commits.push(label ?? "")}
          onResetCurve={() => {}}
          onResetHsl={() => {}}
          onResetEffects={() =>
            setEdits((prev) => ({ ...prev, clarity: 0, dehaze: 0, vignette: 0, texture: 0 }))
          }
        />
      );
    };

    render(<Harness />);
    const slider = screen.getByTestId("slider-texture") as HTMLInputElement;
    expect(screen.getByTestId("slider-value-texture").textContent).toBe("0");

    fireEvent.change(slider, { target: { value: "75" } });
    fireEvent.pointerUp(slider);
    expect(screen.getByTestId("slider-value-texture").textContent).toBe("+75");
    expect(commits).toContain("Texture");

    fireEvent.doubleClick(screen.getByTestId("slider-label-texture"));
    expect(screen.getByTestId("slider-value-texture").textContent).toBe("0");
    expect(commits).toContain("Reset Texture");

    const editsWithTexture = {
      ...createDefaultEditSettings(),
      texture: 65,
    } as EditSettings & { texture: number };
    expect(isCopyGroupModified(editsWithTexture, "effects")).toBe(true);
    const bypassed = applyPanelBypasses(editsWithTexture, new Set(["effects"])) as EditSettings & {
      texture?: number;
    };
    expect(bypassed.texture).toBe(0);
  });
});

describe("ARCH-047: Freehand Brush Mask Controls, RDP Simplifier & Canvas Painting", () => {
  it("simplifies a 400-point freehand stroke via RDP to <= 32 segments under 1.5 KB JSON", () => {
    const dense = Array.from({ length: 400 }, (_, i) => {
      const t = i / 399;
      return { x: 0.1 + t * 0.8, y: 0.5 + Math.sin(t * Math.PI * 1.5) * 0.25 };
    });
    const simplifiedPts = simplifyPolylineRdp(dense, 0.005);
    expect(simplifiedPts.length).toBeLessThan(dense.length);

    const segments = buildBrushStrokeSegments(dense, getBrushToolSettings());
    expect(segments.length).toBeGreaterThan(0);
    expect(segments.length).toBeLessThanOrEqual(32);
    expect(JSON.stringify(segments).length).toBeLessThan(1536);

    // Single-point dab produces 1 zero-length capsule segment
    const dab = buildBrushStrokeSegments([{ x: 0.4, y: 0.6 }], getBrushToolSettings());
    expect(dab).toHaveLength(1);
    expect(dab[0].x0).toBe(0.4);
    expect(dab[0].x1).toBe(0.4);

    // Merging enforces <= 32 total segment cap
    const merged = mergeBrushStrokes(
      Array.from({ length: 30 }, () => dab[0]),
      Array.from({ length: 5 }, () => dab[0])
    );
    expect(merged).toHaveLength(32);
  });

  it("renders btn-add-mask-brush and Brush controls (size, feather, flow, erase toggle, clear)", () => {
    const onAddMask = vi.fn();
    const onChangeGeometry = vi.fn();
    const onCommit = vi.fn();
    const brushMask = makeBrushMask("b1", [
      { x0: 0.2, y0: 0.2, x1: 0.4, y1: 0.4, radius: 0.06, feather: 50, flow: 80, erase: false },
    ]);

    render(
      <MasksPanel
        masks={[brushMask as unknown as MaskLayer]}
        activeMaskId="b1"
        showMaskOverlay={false}
        onAddMask={onAddMask}
        onSelectMask={() => {}}
        onToggleOverlay={() => {}}
        onToggleEnabled={() => {}}
        onToggleInverted={() => {}}
        onDuplicateMask={() => {}}
        onDeleteMask={() => {}}
        onChangeGeometry={onChangeGeometry}
        onChangeAdjustment={() => {}}
        onCommit={onCommit}
        onResetMaskAdjustments={() => {}}
      />
    );

    fireEvent.click(screen.getByTestId("btn-add-mask-brush"));
    expect(onAddMask).toHaveBeenCalledWith("brush");

    expect(screen.getByTestId("slider-brush-radius")).toBeTruthy();
    expect(screen.getByTestId("slider-brush-feather")).toBeTruthy();
    expect(screen.getByTestId("slider-brush-flow")).toBeTruthy();

    const eraseBtn = screen.getByTestId("btn-brush-erase-toggle");
    expect(eraseBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(eraseBtn);
    expect(eraseBtn.getAttribute("aria-pressed")).toBe("true");
    expect(getBrushToolSettings().erase).toBe(true);

    fireEvent.click(screen.getByTestId("btn-brush-clear-strokes"));
    expect(onChangeGeometry).toHaveBeenCalledWith("b1", { brushStrokes: [] });
    expect(onCommit).toHaveBeenCalledWith("Clear Brush Strokes");
  });

  it("paints simplified strokes on MaskCanvasOverlay, flashes auto-overlay, supports Alt-Erase & [/] resize", async () => {
    const storage = new MemoryStorage();
    storage.setItem("darkknight_seeded_v1", "true");
    storage.setItem("darkknight_catalog_v1", JSON.stringify([makePhoto("p-brush")]));
    const backend = createBrowserBackend({ storage, autoSeed: false });
    const cache = new MediaCache();

    const onDragStateChange = vi.fn();
    const onChangeGeometry = vi.fn();
    const brushMask = makeBrushMask("mask-b1");

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <ViewportProbe />
        <MaskCanvasOverlay
          mask={brushMask as unknown as MaskLayer}
          onDragStateChange={onDragStateChange}
          onChangeGeometry={onChangeGeometry}
        />
      </DarkKnightProvider>
    );

    // Wait for provider hydration so no async state updates escape act()
    await waitFor(() => {
      expect(screen.getByTestId("viewport-probe").getAttribute("data-zoom")).toBe("fit");
    });

    const overlay = screen.getByTestId("mask-canvas-overlay");
    vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 500, bottom: 400, width: 500, height: 400,
      x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);

    expect(overlay.getAttribute("data-brush-mode")).toBe("paint");

    // Alt temporarily switches to erase mode
    fireEvent.keyDown(window, { key: "Alt" });
    expect(overlay.getAttribute("data-brush-mode")).toBe("erase");
    fireEvent.keyUp(window, { key: "Alt" });
    expect(overlay.getAttribute("data-brush-mode")).toBe("paint");

    // '[' and ']' adjust brush radius cleanly
    expect(getBrushToolSettings().radiusPct).toBe(6);
    fireEvent.keyDown(window, { key: "]" });
    expect(getBrushToolSettings().radiusPct).toBe(7);
    fireEvent.keyDown(window, { key: "[" });
    expect(getBrushToolSettings().radiusPct).toBe(6);

    // Drag across overlay paints stroke & commits 1 undoable History step
    fireEvent.pointerDown(overlay, { button: 0, clientX: 100, clientY: 100 });
    expect(onDragStateChange).toHaveBeenLastCalledWith(true);
    fireEvent.pointerMove(window, { clientX: 250, clientY: 160 });
    fireEvent.pointerMove(window, { clientX: 400, clientY: 220 });
    fireEvent.pointerUp(window, { clientX: 400, clientY: 220 });
    expect(onDragStateChange).toHaveBeenLastCalledWith(false);

    const commitCall = onChangeGeometry.mock.calls.at(-1);
    expect(commitCall?.[0]).toBe("mask-b1");
    expect(commitCall?.[2]).toBe(true);
    expect(commitCall?.[3]).toBe("Brush Stroke");
    const committedStrokes = (commitCall?.[1] as { brushStrokes?: BrushStrokeSegment[] }).brushStrokes ?? [];
    expect(committedStrokes.length).toBeGreaterThan(0);
    expect(committedStrokes.length).toBeLessThanOrEqual(32);
  });
});

describe("ARCH-047 & ARCH-049: K Shortcut, [/] Brush Sizing & As-Shot Kelvin Readout", () => {
  it("dispatches K to addMask('brush') and [/] to brush size when Brush mask is active", () => {
    const addMask = vi.fn();
    const rotate90CW = vi.fn();
    const rotate90CCW = vi.fn();
    const brushMask = makeBrushMask("m-brush");
    const photoWithBrush: PhotoRecord = {
      ...makePhoto("p1"),
      edits: { ...createDefaultEditSettings(), masks: [brushMask as unknown as MaskLayer] },
    };
    const baseCtx = {
      activeModule: "develop",
      libraryView: "grid",
      selectedPhotoId: "p1",
      selectedPhoto: photoWithBrush,
      compareCandidateId: null,
      cropMode: false,
      maskMode: true,
      activeMaskId: "m-brush",
      spotMode: false,
      activeSpotId: null,
      autoAdvance: false,
      clipboard: null,
      gridColumnCount: 4,
      addMask,
      rotate90CW,
      rotate90CCW,
    } as unknown as ShortcutDispatchContext;

    handleSingleKeyShortcut(new KeyboardEvent("keydown", { key: "k" }), baseCtx);
    expect(addMask).toHaveBeenCalledWith("brush");

    expect(getBrushToolSettings().radiusPct).toBe(6);
    handleSingleKeyShortcut(new KeyboardEvent("keydown", { key: "]" }), baseCtx);
    expect(getBrushToolSettings().radiusPct).toBe(7);
    expect(rotate90CW).not.toHaveBeenCalled();

    handleSingleKeyShortcut(new KeyboardEvent("keydown", { key: "[" }), baseCtx);
    expect(getBrushToolSettings().radiusPct).toBe(6);
    expect(rotate90CCW).not.toHaveBeenCalled();

    // Outside Brush mode, ']' still rotates 90 CW
    handleSingleKeyShortcut(
      new KeyboardEvent("keydown", { key: "]" }),
      { ...baseCtx, maskMode: false }
    );
    expect(rotate90CW).toHaveBeenCalledTimes(1);
  });

  it("anchors DevelopPanel wb-kelvin-readout to selectedPhoto.exif.asShotKelvin", async () => {
    const photo = makePhoto("cr3-kelvin", 5600);
    const storage = new MemoryStorage();
    storage.setItem("darkknight_seeded_v1", "true");
    storage.setItem("darkknight_catalog_v1", JSON.stringify([photo]));
    const baseBackend = createBrowserBackend({ storage, autoSeed: false });
    const backend = {
      ...baseBackend,
      listPhotos: async () => [photo],
    };
    const cache = new MediaCache();

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <DevelopPanel />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("wb-kelvin-readout").textContent).toBe("5,600 K");
    });
  });
});
