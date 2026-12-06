/**
 * @vitest-environment jsdom
 */
import React, { useState } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  ColorGradingPanel,
  ThreeWayGradingEdits,
} from "../ColorGradingPanel";
import { CatalogBackupModal } from "../CatalogBackupModal";
import { createDefaultColorGradingSlice } from "../../types/studioExport";
import {
  PhotoRecord,
  createDefaultEditSettings,
} from "../../types/darkknight";
import {
  BackendService,
  createBrowserBackend,
} from "../../services/backend";
import {
  DarkKnightProvider,
  useCatalog,
  useUi,
} from "../../store/useDarkKnightStore";
import { MediaCache } from "../../services/mediaCache";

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

function makePhoto(id: string, rating = 0, exposure = 0): PhotoRecord {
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
    rating,
    flag: "none",
    colorLabel: "none",
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    keywords: ["landscape"],
    exif: {
      cameraMake: "Canon",
      cameraModel: "EOS R50",
      lens: "RF-S 18-45mm F4.5-6.3 IS STM",
      iso: 200,
      shutterSpeed: "1/500",
      aperture: 5.6,
      focalLength: 35,
    },
    edits: {
      ...createDefaultEditSettings(),
      exposure,
    },
  };
}

function createSeededBrowserBackend(
  initialPhotos: PhotoRecord[]
): { backend: BackendService; storage: MemoryStorage } {
  const storage = new MemoryStorage();
  storage.setItem("darkknight_seeded_v1", "true");
  storage.setItem("darkknight_catalog_v1", JSON.stringify(initialPhotos));
  const backend = createBrowserBackend({ storage, autoSeed: false });
  return { backend, storage };
}

const CatalogProbe: React.FC = () => {
  const { allPhotos } = useCatalog();
  return (
    <div data-testid="catalog-probe">
      {allPhotos.map((p) => (
        <span
          key={p.id}
          data-testid={`probe-${p.id}`}
          data-rating={String(p.rating)}
          data-exposure={String(p.edits.exposure)}
        >
          {p.fileName}
        </span>
      ))}
    </div>
  );
};

const originalPointerEvent = globalThis.PointerEvent;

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
});

afterAll(() => {
  if (originalPointerEvent === undefined) {
    delete (globalThis as unknown as { PointerEvent?: typeof PointerEvent })
      .PointerEvent;
  } else {
    globalThis.PointerEvent = originalPointerEvent;
  }
});

describe("Sprint D10 Milestone — 3-Way Color Grading UI (ARCH-042)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders Shadows, Midtones, Highlights wheels, per-zone Luminance, and Blending (default 50)", () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();

    render(
      <ColorGradingPanel
        edits={{
          ...createDefaultColorGradingSlice(),
          splitMidtoneHue: 0,
          splitMidtoneSat: 0,
          splitShadowLum: 0,
          splitMidtoneLum: 0,
          splitHighlightLum: 0,
          splitBlending: 50,
        }}
        defaultOpen={{ colorGrading: true }}
        onChange={onChange}
        onCommit={onCommit}
      />
    );

    expect(screen.getByTestId("panel-color-grading")).toBeTruthy();
    expect(screen.getByTestId("wheel-shadows")).toBeTruthy();
    expect(screen.getByTestId("wheel-midtones")).toBeTruthy();
    expect(screen.getByTestId("wheel-highlights")).toBeTruthy();

    expect(screen.getByTestId("slider-splitShadowLum")).toBeTruthy();
    expect(screen.getByTestId("slider-splitMidtoneLum")).toBeTruthy();
    expect(screen.getByTestId("slider-splitHighlightLum")).toBeTruthy();
    expect(screen.getByTestId("slider-splitBlending")).toBeTruthy();
    expect(screen.getByTestId("slider-label-splitBlending")).toBeTruthy();
    expect(screen.getByTestId("slider-value-splitBlending").textContent).toBe(
      "50"
    );
    expect(screen.getByTestId("slider-splitBalance")).toBeTruthy();
    expect(
      (screen.getByTestId("btn-reset-grading") as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it("updates Midtones hue/sat, per-zone Luminance, Blending, and resets all 3-Way fields cleanly", () => {
    const commits: string[] = [];

    const Harness: React.FC = () => {
      const [edits, setEdits] = useState<ThreeWayGradingEdits>({
        ...createDefaultColorGradingSlice(),
        splitMidtoneHue: 0,
        splitMidtoneSat: 0,
        splitShadowLum: 0,
        splitMidtoneLum: 0,
        splitHighlightLum: 0,
        splitBlending: 50,
      });
      return (
        <ColorGradingPanel
          edits={edits}
          defaultOpen={{ colorGrading: true }}
          onChange={(patch) =>
            setEdits((prev) => ({
              ...prev,
              ...(patch as Partial<ThreeWayGradingEdits>),
            }))
          }
          onCommit={(label) => commits.push(label ?? "")}
        />
      );
    };

    render(<Harness />);

    fireEvent.change(screen.getByTestId("slider-splitMidtoneHue"), {
      target: { value: "145" },
    });
    fireEvent.change(screen.getByTestId("slider-splitMidtoneSat"), {
      target: { value: "65" },
    });
    fireEvent.change(screen.getByTestId("slider-splitShadowLum"), {
      target: { value: "-30" },
    });
    fireEvent.change(screen.getByTestId("slider-splitMidtoneLum"), {
      target: { value: "25" },
    });
    fireEvent.change(screen.getByTestId("slider-splitHighlightLum"), {
      target: { value: "80" },
    });
    fireEvent.change(screen.getByTestId("slider-splitBlending"), {
      target: { value: "85" },
    });

    expect(screen.getByTestId("slider-value-splitMidtoneHue").textContent).toBe(
      "145°"
    );
    expect(screen.getByTestId("slider-value-splitMidtoneSat").textContent).toBe(
      "65"
    );
    expect(screen.getByTestId("slider-value-splitShadowLum").textContent).toBe(
      "-30"
    );
    expect(screen.getByTestId("slider-value-splitMidtoneLum").textContent).toBe(
      "+25"
    );
    expect(
      screen.getByTestId("slider-value-splitHighlightLum").textContent
    ).toBe("+80");
    expect(screen.getByTestId("slider-value-splitBlending").textContent).toBe(
      "85"
    );

    const resetBtn = screen.getByTestId(
      "btn-reset-grading"
    ) as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);
    fireEvent.click(resetBtn);

    expect(screen.getByTestId("slider-value-splitMidtoneHue").textContent).toBe(
      "0°"
    );
    expect(screen.getByTestId("slider-value-splitMidtoneSat").textContent).toBe(
      "0"
    );
    expect(screen.getByTestId("slider-value-splitShadowLum").textContent).toBe(
      "0"
    );
    expect(screen.getByTestId("slider-value-splitMidtoneLum").textContent).toBe(
      "0"
    );
    expect(
      screen.getByTestId("slider-value-splitHighlightLum").textContent
    ).toBe("0");
    expect(screen.getByTestId("slider-value-splitBlending").textContent).toBe(
      "50"
    );
    expect(commits).toContain("Reset Color Grading");

    // Interactive wheel disc pointer drag + double-click reset on Midtones wheel
    const midDisc = screen.getByTestId("wheel-disc-midtones");
    vi.spyOn(midDisc, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 80,
      height: 80,
      right: 80,
      bottom: 80,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    fireEvent.pointerDown(midDisc, { button: 0, pointerId: 1, clientX: 60, clientY: 40 });
    fireEvent.pointerUp(midDisc, { button: 0, pointerId: 1, clientX: 60, clientY: 40 });
    expect(screen.getByTestId("slider-value-splitMidtoneSat").textContent).toBe("50");
    expect(commits).toContain("Midtones Color Wheel");
    fireEvent.doubleClick(midDisc);
    expect(screen.getByTestId("slider-value-splitMidtoneSat").textContent).toBe("0");
  });
});

describe("Sprint D10 Milestone — Catalog Backup, Restore & Batch XMP (ARCH-043)", () => {
  afterEach(() => {
    cleanup();
  });

  it("serializes verified catalog backup, rejects corrupt JSON without mutating catalog, restores valid backup, and exports batch XMP", async () => {
    const initial = [makePhoto("p1", 5, 1.25), makePhoto("p2", 3, -0.5)];
    const { backend } = createSeededBrowserBackend(initial);

    const backup = await backend.backupCatalog();
    expect(backup.verifiedOk).toBe(true);
    expect(backup.photoCount).toBe(2);
    expect(backup.fileSize).toBeGreaterThan(100);
    expect(backup.payloadJson).toBeTruthy();

    // Mutate catalog after backup
    await backend.updatePhotoMetadata("p1", { rating: 1, flag: "reject" });
    expect((await backend.listPhotos())[0].rating).toBe(1);

    // Corrupt JSON must be rejected without touching live catalog
    await expect(backend.restoreCatalog("{ not valid json")).rejects.toThrow(
      /Invalid catalog backup JSON/i
    );
    await expect(
      backend.restoreCatalog(
        JSON.stringify({ format: "wrong-format", schemaVersion: 1, photos: [] })
      )
    ).rejects.toThrow(/Invalid catalog backup format/i);
    expect((await backend.listPhotos())[0].rating).toBe(1);

    // Valid restore reverts live catalog cleanly
    const restored = await backend.restoreCatalog(backup.payloadJson!);
    expect(restored.photoCount).toBe(2);
    const afterRestore = await backend.listPhotos();
    expect(afterRestore.find((p) => p.id === "p1")?.rating).toBe(5);
    expect(afterRestore.find((p) => p.id === "p1")?.edits.exposure).toBe(1.25);

    // Batch XMP sidecars export
    const xmpRes = await backend.exportXmpSidecarsBatch([
      "p1",
      "p2",
      "missing-id",
    ]);
    expect(xmpRes.totalCount).toBe(3);
    expect(xmpRes.succeededCount).toBe(2);
    expect(xmpRes.failedCount).toBe(1);
    expect(xmpRes.bundleText).toContain("<x:xmpmeta");
    expect(xmpRes.bundleText).toContain('xmp:Rating="5"');
    expect(xmpRes.bundleText).toContain('crs:Exposure2012="1.25"');
  });

  it("opens CatalogBackupModal from TopBar, exports backup, rejects corrupt upload, restores valid backup, and runs Batch XMP", async () => {
    const initial = [makePhoto("p1", 4, 0.75), makePhoto("p2", 2, -0.25)];
    const { backend } = createSeededBrowserBackend(initial);
    const cache = new MediaCache();

    // Capture a valid backup JSON before mutating live catalog
    const savedBackup = await backend.backupCatalog();
    await backend.updatePhotoMetadata("p1", { rating: 1 });

    const OpenBackupTrigger: React.FC = () => {
      const { setCatalogBackupModalOpen } = useUi();
      return (
        <button
          type="button"
          data-testid="btn-open-catalog-backup"
          onClick={() => setCatalogBackupModalOpen(true)}
        >
          Backup
        </button>
      );
    };

    render(
      <DarkKnightProvider backend={backend} cache={cache}>
        <OpenBackupTrigger />
        <CatalogBackupModal />
        <CatalogProbe />
      </DarkKnightProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("probe-p1").getAttribute("data-rating")).toBe(
        "1"
      );
    });

    fireEvent.click(screen.getByTestId("btn-open-catalog-backup"));
    expect(screen.getByTestId("catalog-backup-modal")).toBeTruthy();

    // 1. Export verified catalog backup
    fireEvent.click(screen.getByTestId("btn-export-catalog-backup"));
    await waitFor(() => {
      expect(
        screen.getByTestId("catalog-backup-status").textContent
      ).toMatch(/Verified OK/i);
    });

    // 2. Upload corrupt JSON -> rejected gracefully, live catalog unchanged
    const fileInput = screen.getByTestId(
      "input-restore-catalog-file"
    ) as HTMLInputElement;
    const corruptFile = new File(["{corrupt!!!"], "broken.dkcatalog.json", {
      type: "application/json",
    });
    fireEvent.change(fileInput, { target: { files: [corruptFile] } });
    fireEvent.click(screen.getByTestId("btn-restore-catalog-backup"));

    await waitFor(() => {
      expect(
        screen.getByTestId("catalog-backup-status").getAttribute("data-status")
      ).toBe("error");
    });
    expect(screen.getByTestId("probe-p1").getAttribute("data-rating")).toBe(
      "1"
    );

    // 3. Upload valid backup -> live catalog rating restores from 1 back to 4
    const validFile = new File(
      [savedBackup.payloadJson!],
      "valid.dkcatalog.json",
      { type: "application/json" }
    );
    fireEvent.change(fileInput, { target: { files: [validFile] } });
    fireEvent.click(screen.getByTestId("btn-restore-catalog-backup"));

    await waitFor(() => {
      expect(screen.getByTestId("probe-p1").getAttribute("data-rating")).toBe(
        "4"
      );
    });
    expect(
      screen.getByTestId("catalog-backup-status").textContent
    ).toMatch(/Restored 2 photos/i);

    // 4. Export Batch XMP sidecars
    fireEvent.click(screen.getByTestId("btn-export-batch-xmp"));
    await waitFor(() => {
      expect(
        screen.getByTestId("catalog-backup-status").textContent
      ).toMatch(/Exported 2 of 2 XMP sidecars/i);
    });

    // 5. Escape closes modal cleanly
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("catalog-backup-modal")).toBeNull();
    });
  });
});
