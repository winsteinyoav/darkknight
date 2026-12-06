/**
 * @vitest-environment jsdom
 */
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createBrowserBackend } from "../../services/backend";
import { DEFAULT_EDIT_SETTINGS, PhotoRecord } from "../../types/darkknight";
import {
  DarkKnightProvider,
  useCatalog,
  useUi,
} from "../../store/useDarkKnightStore";
import { HalationSection } from "../HalationSection";
import { DateTimeShiftModal, formatLocalTimestamp } from "../DateTimeShiftModal";
import { TopBar } from "../TopBar";
import { FilterBar } from "../FilterBar";
import { LibraryGrid, buildStackedGridItems, computeGridVirtualWindow } from "../LibraryGrid";
import { Toast } from "../Toast";
import { ShortcutsModal } from "../ShortcutsModal";
import { useKeyboardShortcuts } from "../KeyboardShortcuts";
import { BatchExportModal } from "../BatchExportModal";
import type { PhotoWithStack } from "../../store/storeTypes";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  key(index: number): string | null { return Array.from(this.map.keys())[index] ?? null; }
  removeItem(key: string): void { this.map.delete(key); }
  setItem(key: string, value: string): void { this.map.set(key, value); }
}

const KeyboardListener: React.FC = () => {
  useKeyboardShortcuts();
  return null;
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ARCH-074: Film Halation UI (HalationSection)", () => {
  it("expands panel-halation, wires all 3 sliders with defaults, and resets in 1 undoable History step", () => {
    const onPatch = vi.fn();
    const onCommit = vi.fn();
    const baseEdits = { ...DEFAULT_EDIT_SETTINGS };

    const { rerender } = render(
      <HalationSection edits={baseEdits} onPatch={onPatch} onCommit={onCommit} />
    );

    const panel = screen.getByTestId("panel-halation");
    expect(panel.getAttribute("data-expanded")).toBe("false");

    fireEvent.click(screen.getByTestId("accordion-header-halation"));
    expect(panel.getAttribute("data-expanded")).toBe("true");

    const amountSlider = screen.getByTestId("slider-halationAmount") as HTMLInputElement;
    const thresholdSlider = screen.getByTestId("slider-halationThreshold") as HTMLInputElement;
    const spreadSlider = screen.getByTestId("slider-halationSpread") as HTMLInputElement;

    expect(amountSlider.min).toBe("0");
    expect(amountSlider.max).toBe("100");
    expect(amountSlider.value).toBe("0");
    expect(screen.getByTestId("slider-value-halationAmount").textContent).toBe("0");

    expect(thresholdSlider.min).toBe("50");
    expect(thresholdSlider.max).toBe("98");
    expect(thresholdSlider.value).toBe("82");
    expect(screen.getByTestId("slider-value-halationThreshold").textContent).toBe("82%");

    expect(spreadSlider.min).toBe("10");
    expect(spreadSlider.max).toBe("100");
    expect(spreadSlider.value).toBe("50");
    expect(screen.getByTestId("slider-value-halationSpread").textContent).toBe("50");

    fireEvent.change(amountSlider, { target: { value: "85" } });
    fireEvent.mouseUp(amountSlider);
    expect(onPatch).toHaveBeenCalledWith({ halationAmount: 85 }, undefined, false);
    expect(onCommit).toHaveBeenCalledWith("Film Halation Amount");

    const modifiedEdits = {
      ...DEFAULT_EDIT_SETTINGS,
      halationAmount: 85,
      halationThreshold: 70,
      halationSpread: 75,
    } as typeof DEFAULT_EDIT_SETTINGS;
    rerender(
      <HalationSection
        edits={modifiedEdits}
        onPatch={onPatch}
        onCommit={onCommit}
        defaultOpen
      />
    );

    onPatch.mockClear();
    fireEvent.click(screen.getByTestId("btn-reset-halation"));
    expect(onPatch).toHaveBeenCalledTimes(1);
    expect(onPatch).toHaveBeenCalledWith(
      { halationAmount: 0, halationThreshold: 82, halationSpread: 50 },
      "Reset Film Halation",
      true
    );
  });
});

describe("ARCH-075: Capture Date-Time Shift Modal (Relative & Exact Modes)", () => {
  it("opens via TopBar, updates live relative preview, shifts batch photos, and closes with toast", async () => {
    const backend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    let capturedPhotos: PhotoRecord[] = [];

    const Probe: React.FC = () => {
      const { photos, selectPhoto } = useCatalog();
      const { openDateShiftModal } = useUi();
      capturedPhotos = photos;
      return (
        <>
          <button
            type="button"
            data-testid="probe-select-two"
            onClick={() => {
              if (photos.length >= 2) {
                selectPhoto(photos[0].id);
                selectPhoto(photos[1].id, { ctrlKey: true });
              }
            }}
          >
            Select 2
          </button>
          <button type="button" data-testid="btn-open-date-shift" onClick={openDateShiftModal}>
            Shift
          </button>
        </>
      );
    };

    render(
      <DarkKnightProvider backend={backend}>
        <TopBar />
        <Probe />
        <DateTimeShiftModal />
        <Toast />
      </DarkKnightProvider>
    );

    await waitFor(() => expect(capturedPhotos.length).toBeGreaterThanOrEqual(2));
    const orig0 = Date.parse(capturedPhotos[0].capturedAt ?? capturedPhotos[0].importedAt);
    const orig1 = Date.parse(capturedPhotos[1].capturedAt ?? capturedPhotos[1].importedAt);

    fireEvent.click(screen.getByTestId("probe-select-two"));
    fireEvent.click(screen.getByTestId("btn-open-date-shift"));

    const dialog = await screen.findByTestId("date-shift-modal");
    expect(dialog.getAttribute("role")).toBe("dialog");

    const beforeText = screen.getByTestId("date-shift-preview-before").textContent;
    expect(beforeText).toBe(formatLocalTimestamp(orig1));

    fireEvent.change(screen.getByTestId("input-shift-hours"), { target: { value: "2" } });
    fireEvent.change(screen.getByTestId("input-shift-minutes"), { target: { value: "30" } });

    const expectedOffsetMs = (2 * 3600 + 30 * 60) * 1000;
    expect(screen.getByTestId("date-shift-preview-after").textContent).toBe(
      formatLocalTimestamp(orig1 + expectedOffsetMs)
    );

    fireEvent.click(screen.getByTestId("btn-confirm-date-shift"));

    await waitFor(() => {
      expect(screen.queryByTestId("date-shift-modal")).toBeNull();
    });
    expect(Date.parse(capturedPhotos[0].capturedAt ?? "")).toBe(orig0 + expectedOffsetMs);
    expect(Date.parse(capturedPhotos[1].capturedAt ?? "")).toBe(orig1 + expectedOffsetMs);
    expect(screen.getByTestId("status-toast").textContent).toContain("Shifted capture time");
  });

  it("supports Exact Time mode preview and submission", async () => {
    const backend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    let capturedPhotos: PhotoRecord[] = [];

    const Probe: React.FC = () => {
      const { photos } = useCatalog();
      const { openDateShiftModal } = useUi();
      capturedPhotos = photos;
      return (
        <button type="button" data-testid="btn-open-date-shift" onClick={openDateShiftModal}>
          Shift
        </button>
      );
    };

    render(
      <DarkKnightProvider backend={backend}>
        <TopBar />
        <Probe />
        <DateTimeShiftModal />
      </DarkKnightProvider>
    );

    await waitFor(() => expect(capturedPhotos.length).toBeGreaterThanOrEqual(1));

    fireEvent.click(screen.getByTestId("btn-open-date-shift"));
    await screen.findByTestId("date-shift-modal");

    fireEvent.click(screen.getByTestId("date-shift-mode-exact"));
    const exactInput = screen.getByTestId("input-shift-exact-datetime") as HTMLInputElement;
    fireEvent.change(exactInput, { target: { value: "2026-06-15T14:30:00" } });

    expect(screen.getByTestId("date-shift-preview-after").textContent).toBe("2026-06-15 14:30:00");

    fireEvent.click(screen.getByTestId("btn-confirm-date-shift"));
    await waitFor(() => expect(screen.queryByTestId("date-shift-modal")).toBeNull());
    expect(formatLocalTimestamp(Date.parse(capturedPhotos[0].capturedAt ?? ""))).toBe("2026-06-15 14:30:00");
  });
});

describe("ARCH-076: Smart Photo Stacking (Ctrl+G, Collapse/Expand, Promote, Auto-Stack)", () => {
  it("stacks via Ctrl+G, collapses to hero card with stack-badge, expands/promotes, unstacks, and auto-stacks bursts", async () => {
    const backend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    // Shift second demo photo within 2s of first demo photo via real shiftCaptureTimeBatch for auto-stack verification
    const seeded = await backend.listPhotos();
    expect(seeded.length).toBeGreaterThanOrEqual(4);
    const t0 = Date.parse(seeded[0].capturedAt ?? "");
    const t1 = Date.parse(seeded[1].capturedAt ?? "");
    const offsetSec = Math.round((t0 - 2000 - t1) / 1000);
    await backend.shiftCaptureTimeBatch({ photoIds: [seeded[1].id], offsetSeconds: offsetSec });

    let photosSnap: PhotoWithStack[] = [];
    const Probe: React.FC = () => {
      const { photos } = useCatalog();
      const { openShortcutsModal } = useUi();
      photosSnap = photos as PhotoWithStack[];
      return (
        <button type="button" data-testid="probe-open-shortcuts" onClick={openShortcutsModal}>
          Open Shortcuts
        </button>
      );
    };

    render(
      <DarkKnightProvider backend={backend}>
        <KeyboardListener />
        <FilterBar />
        <LibraryGrid />
        <Probe />
        <ShortcutsModal />
      </DarkKnightProvider>
    );

    await waitFor(() => expect(photosSnap.length).toBeGreaterThanOrEqual(4));
    const initialCount = photosSnap.length;
    const p0 = photosSnap[0].id;
    const p1 = photosSnap[1].id;

    // Multi-select p0 and p1 in Grid (p1 becomes primary/hero selected photo)
    fireEvent.click(screen.getByTestId(`photo-card-${p0}`));
    fireEvent.click(screen.getByTestId(`photo-card-${p1}`), { ctrlKey: true });

    // Press Ctrl+G -> stacks p1 (hero) + p0 and prevents browser Find-Next default
    const ctrlG = new KeyboardEvent("keydown", { key: "g", ctrlKey: true, cancelable: true, bubbles: true });
    await act(async () => {
      window.dispatchEvent(ctrlG);
    });
    expect(ctrlG.defaultPrevented).toBe(true);

    await waitFor(() => {
      expect(photosSnap[0].stackId).toBeTruthy();
      expect(photosSnap[1].stackId).toBe(photosSnap[0].stackId);
    });
    const sid = photosSnap[0].stackId!;

    // Collapsed: only hero p1 card is rendered; p0 is collapsed; badge displays "2"
    expect(screen.getByTestId(`photo-card-${p1}`)).toBeTruthy();
    expect(screen.queryByTestId(`photo-card-${p0}`)).toBeNull();
    const badge = screen.getByTestId(`stack-badge-${sid}`);
    expect(badge.textContent).toContain("2");
    expect(screen.getByTestId("library-grid").getAttribute("data-rendered-cards")).toBe(String(initialCount - 1));

    // Expand stack -> both p1 and p0 appear, non-hero p0 has promote button
    fireEvent.click(badge);
    await waitFor(() => expect(screen.getByTestId(`photo-card-${p0}`)).toBeTruthy());
    const promoteBtn = screen.getByTestId(`btn-promote-stack-top-${p0}`);
    fireEvent.click(promoteBtn);

    await waitFor(() => {
      const updatedP0 = photosSnap.find((p) => p.id === p0);
      expect(updatedP0?.stackOrder).toBe(0);
    });

    // Unstack via Ctrl+G
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "g", ctrlKey: true, cancelable: true, bubbles: true }));
    });
    await waitFor(() => {
      expect(photosSnap.find((p) => p.id === p0)?.stackId ?? null).toBeNull();
      expect(photosSnap.find((p) => p.id === p1)?.stackId ?? null).toBeNull();
    });
    expect(screen.getByTestId("library-grid").getAttribute("data-rendered-cards")).toBe(String(initialCount));

    // Auto-Stack bursts <= 3s via btn-auto-stack
    fireEvent.click(screen.getByTestId("btn-auto-stack"));
    await waitFor(() => {
      const a = photosSnap.find((p) => p.id === p0);
      const b = photosSnap.find((p) => p.id === p1);
      expect(a?.stackId).toBeTruthy();
      expect(b?.stackId).toBe(a?.stackId);
    });

    // ShortcutsModal documents Ctrl/Cmd + G
    fireEvent.click(screen.getByTestId("probe-open-shortcuts"));
    const shortcutsModal = await screen.findByTestId("shortcuts-modal");
    expect(shortcutsModal.textContent).toContain("Swipe Review");
  });

  it("collapses stacks cleanly and keeps virtualized grid <= 80 rendered cards on large catalogs", () => {
    const photos: PhotoWithStack[] = Array.from({ length: 240 }, (_, i) => ({
      id: `p-${i}`,
      filePath: `/shoot/IMG_${i}.CR3`,
      fileName: `IMG_${i}.CR3`,
      folderPath: "/shoot",
      width: 6000,
      height: 4000,
      fileSize: 25_000_000,
      format: "cr3",
      capturedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
      importedAt: new Date(1_700_000_000_000).toISOString(),
      rating: 0,
      flag: "none",
      colorLabel: "none",
      exif: { cameraMake: "Canon", cameraModel: "EOS R50", lens: null, iso: 100, shutterSpeed: "1/500", aperture: 2.8, focalLength: 50 },
      edits: { ...DEFAULT_EDIT_SETTINGS },
      isVirtualCopy: false,
      parentPhotoId: null,
      copyName: null,
      stackId: `stk-${Math.floor(i / 2)}`,
      stackOrder: i % 2,
    }));

    const collapsed = buildStackedGridItems(photos, new Set());
    expect(collapsed.length).toBe(120);
    expect(collapsed[0].isStackHero).toBe(true);
    expect(collapsed[0].stackCount).toBe(2);

    const expanded = buildStackedGridItems(photos, new Set(["stk-0"]));
    expect(expanded.length).toBe(121);
    expect(expanded[1].isStackHero).toBe(false);
    expect(expanded[1].isStackExpanded).toBe(true);

    const win = computeGridVirtualWindow({
      totalPhotos: collapsed.length,
      containerWidth: 1200,
      viewportHeight: 800,
      scrollTop: 0,
      thumbSize: 180,
    });
    expect(win.virtualized).toBe(true);
    expect(win.endIndex - win.startIndex).toBeLessThanOrEqual(80);
  });
});

describe("ARCH-077: BatchExportModal & ExportFormatSection Split", () => {
  it("renders all extracted format, color space, quality & output sharpening testids and submits cleanly", async () => {
    const onExportSingle = vi.fn();
    render(
      <BatchExportModal
        isOpen
        photos={[
          {
            id: "p-1",
            fileName: "IMG_0042.CR3",
            width: 6000,
            height: 4000,
            capturedAt: "2026-04-01T12:00:00.000Z",
          },
        ]}
        onClose={vi.fn()}
        onExportSingle={onExportSingle}
      />
    );

    expect(screen.getByTestId("export-modal")).toBeTruthy();
    fireEvent.click(screen.getByTestId("export-format-webp"));
    fireEvent.change(screen.getByTestId("select-export-color-space"), {
      target: { value: "displayP3" },
    });
    fireEvent.change(screen.getByTestId("export-quality-slider"), {
      target: { value: "88" },
    });
    fireEvent.click(screen.getByTestId("toggle-export-output-sharpening"));
    fireEvent.change(screen.getByTestId("select-export-sharpen-target"), {
      target: { value: "matte" },
    });
    fireEvent.change(screen.getByTestId("select-export-sharpen-amount"), {
      target: { value: "high" },
    });

    fireEvent.click(screen.getByTestId("btn-confirm-export"));
    await waitFor(() => expect(onExportSingle).toHaveBeenCalledTimes(1));
    expect(onExportSingle).toHaveBeenCalledWith(
      "p-1",
      expect.objectContaining({
        format: "webp",
        quality: 88,
        colorSpace: "displayP3",
        outputSharpening: { enabled: true, target: "matte", amount: "high" },
      })
    );
  });
});
