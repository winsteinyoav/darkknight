/**
 * @vitest-environment jsdom
 */
import React, { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  EditSettings,
  PhotoRecord,
  createDefaultEditSettings,
} from "../../types/darkknight";
import { createBrowserBackend } from "../../services/backend";
import {
  DarkKnightProvider,
  useCatalog,
  useUi,
  useViewport,
} from "../../store/useDarkKnightStore";
import { TopBar } from "../TopBar";
import { useKeyboardShortcuts } from "../KeyboardShortcuts";
import { ShortcutsModal } from "../ShortcutsModal";
import { Lut3dPanel } from "../Lut3dPanel";
import {
  Lut3dSettingsLocal,
  generateCubeLut17,
  parseCubeLutText,
} from "../lut3dUiHelper";
import { IptcMetadataEditor } from "../IptcMetadataEditor";
import { BatchExportModal, SingleExportSubmitOptions } from "../BatchExportModal";
import { ExportBorderOptionsLocal } from "../ExportBorderSection";
import type { IptcMetadataLocal } from "../../store/storeTypes";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  key(index: number): string | null { return Array.from(this.map.keys())[index] ?? null; }
  removeItem(key: string): void { this.map.delete(key); }
  setItem(key: string, value: string): void { this.map.set(key, value); }
}

function makeTestPhoto(id: string, name = `${id}.CR3`): PhotoRecord {
  return {
    id,
    filePath: `demo://${id}`,
    fileName: name,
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
      cameraModel: "EOS R5",
      lens: "RF 50mm F1.2L",
      iso: 100,
      shutterSpeed: "1/250",
      aperture: 2.0,
      focalLength: 50,
    },
    edits: createDefaultEditSettings(),
  };
}

function buildValidCube2(title = "Test Warm 2"): string {
  const lines = [`TITLE "${title}"`, "LUT_3D_SIZE 2"];
  for (let b = 0; b < 2; b++) {
    for (let g = 0; g < 2; g++) {
      for (let r = 0; r < 2; r++) {
        lines.push(
          `${Math.min(1, r * 0.9 + 0.05).toFixed(4)} ${g.toFixed(4)} ${(b * 0.85).toFixed(4)}`
        );
      }
    }
  }
  return lines.join("\n");
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ARCH-069: Lights Out Mode (L / Shift+L / Escape / TopBar)", () => {
  const LightsOutHarness: React.FC = () => {
    useKeyboardShortcuts();
    const { lightsOutMode, openShortcutsModal } = useUi();
    const { toggleCropMode } = useViewport();
    return (
      <div data-testid="app-shell" data-lights-out={lightsOutMode}>
        <TopBar />
        <button type="button" data-testid="trigger-crop" onClick={toggleCropMode}>
          Crop
        </button>
        <button type="button" data-testid="trigger-shortcuts" onClick={openShortcutsModal}>
          Shortcuts
        </button>
        <ShortcutsModal />
      </div>
    );
  };

  it("cycles normal -> dimmed -> black -> normal via L, backward via Shift+L, button click, and resets via Escape", async () => {
    const backend = createBrowserBackend({ storage: new MemoryStorage() });
    render(
      <DarkKnightProvider backend={backend}>
        <LightsOutHarness />
      </DarkKnightProvider>
    );

    const shell = await screen.findByTestId("app-shell");
    const btn = screen.getByTestId("btn-lights-out");

    expect(shell.getAttribute("data-lights-out")).toBe("normal");
    expect(btn.getAttribute("aria-pressed")).toBe("false");

    // Forward cycle via L key
    fireEvent.keyDown(window, { key: "l" });
    expect(shell.getAttribute("data-lights-out")).toBe("dimmed");
    expect(btn.getAttribute("aria-pressed")).toBe("true");

    fireEvent.keyDown(window, { key: "l" });
    expect(shell.getAttribute("data-lights-out")).toBe("black");
    expect(btn.getAttribute("aria-pressed")).toBe("true");

    fireEvent.keyDown(window, { key: "l" });
    expect(shell.getAttribute("data-lights-out")).toBe("normal");
    expect(btn.getAttribute("aria-pressed")).toBe("false");

    // Backward cycle via Shift+L
    fireEvent.keyDown(window, { key: "L", shiftKey: true });
    expect(shell.getAttribute("data-lights-out")).toBe("black");

    fireEvent.keyDown(window, { key: "L", shiftKey: true });
    expect(shell.getAttribute("data-lights-out")).toBe("dimmed");

    // Escape exits Lights Out when no modal/overlay is open
    fireEvent.keyDown(window, { key: "Escape" });
    expect(shell.getAttribute("data-lights-out")).toBe("normal");

    // Clicking TopBar Lights Out button cycles forward
    fireEvent.click(btn);
    expect(shell.getAttribute("data-lights-out")).toBe("dimmed");

    // Opening ShortcutsModal shows L & Shift+L docs, and Escape closes modal BEFORE Lights Out
    fireEvent.click(screen.getByTestId("trigger-shortcuts"));
    expect(screen.getByTestId("shortcuts-modal")).toBeTruthy();
    expect(screen.getByText("Shift + L")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("shortcuts-modal")).toBeNull();
    expect(shell.getAttribute("data-lights-out")).toBe("dimmed");

    // Second Escape exits Lights Out
    fireEvent.keyDown(window, { key: "Escape" });
    expect(shell.getAttribute("data-lights-out")).toBe("normal");
  });
});

describe("ARCH-066: 3D LUT Panel (.cube import/export, built-ins, intensity & reset)", () => {
  it("selects built-ins, scrubs intensity, imports .cube, exports 17³ .cube, and resets in 1 history step", async () => {
    const patches: Array<{ lut3d?: Lut3dSettingsLocal; label?: string; commit?: boolean }> = [];
    const commits: string[] = [];
    const notices: Array<{ message: string; type?: string }> = [];

    const createObjUrlSpy = vi.fn().mockReturnValue("blob:mock-cube");
    const revokeObjUrlSpy = vi.fn();
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjUrlSpy,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjUrlSpy,
      configurable: true,
      writable: true,
    });

    const Harness: React.FC = () => {
      const [edits, setEdits] = useState<EditSettings>(() => ({
        ...createDefaultEditSettings(),
        exposure: 0.4,
      }));
      return (
        <Lut3dPanel
          edits={edits}
          photoName="cinema_frame.CR3"
          onPatch={(patch, label, commit) => {
            patches.push({ lut3d: patch.lut3d, label, commit });
            setEdits((prev) => ({ ...prev, ...patch }));
          }}
          onCommit={(label) => commits.push(label ?? "")}
          onNotify={(message, _detail, type) => notices.push({ message, type })}
        />
      );
    };

    render(<Harness />);

    expect(screen.getByTestId("panel-lut3d")).toBeTruthy();
    const select = screen.getByTestId("select-lut3d-builtin") as HTMLSelectElement;
    const slider = screen.getByTestId("slider-lut3d-intensity") as HTMLInputElement;
    const valueEl = screen.getByTestId("slider-value-lut3d-intensity");
    const resetBtn = screen.getByTestId("btn-reset-lut3d") as HTMLButtonElement;

    expect(select.value).toBe("");
    expect(valueEl.textContent).toBe("100%");
    expect(resetBtn.disabled).toBe(true);

    // Select Kodak 2383 Print
    fireEvent.change(select, { target: { value: "lut-kodak-2383" } });
    expect(select.value).toBe("lut-kodak-2383");
    expect(patches[0]).toEqual({
      lut3d: { id: "lut-kodak-2383", name: "Kodak 2383 Print", intensity: 100 },
      label: "3D LUT: Kodak 2383 Print",
      commit: true,
    });
    expect(resetBtn.disabled).toBe(false);

    // Adjust intensity slider
    fireEvent.change(slider, { target: { value: "65" } });
    fireEvent.pointerUp(slider);
    expect(valueEl.textContent).toBe("65%");
    expect(commits).toContain("3D LUT Intensity");

    // Export 17³ .cube file
    fireEvent.click(screen.getByTestId("btn-export-cube-lut"));
    expect(createObjUrlSpy).toHaveBeenCalledTimes(1);
    expect(anchorClickSpy).toHaveBeenCalledTimes(1);
    expect(notices.some((n) => n.message.includes("Exported 3D LUT"))).toBe(true);

    // Verify generated .cube text directly is valid 17³ (4913 RGB triplets)
    const exportedText = generateCubeLut17(
      {
        ...createDefaultEditSettings(),
        lut3d: { id: "lut-silver-oxide", name: "Monochrome Silver Oxide", intensity: 100 },
      } as EditSettings,
      "Silver Test"
    );
    expect(exportedText).toContain("LUT_3D_SIZE 17");
    const roundTripped = parseCubeLutText(exportedText, "silver.cube");
    expect(roundTripped.ok).toBe(true);
    if (roundTripped.ok) {
      expect(roundTripped.lut.size).toBe(17);
      expect(roundTripped.lut.cubeData?.length).toBe(17 * 17 * 17 * 3);
    }

    // Import custom .cube file
    const fileInput = screen.getByTestId("input-import-cube-lut") as HTMLInputElement;
    const cubeFile = new File([buildValidCube2("Studio Warm")], "studio_warm.cube", {
      type: "text/plain",
    });
    fireEvent.change(fileInput, { target: { files: [cubeFile] } });

    await waitFor(() => {
      expect(select.value).toBe("custom:Studio Warm");
    });
    const lastImportPatch = patches[patches.length - 1];
    expect(lastImportPatch.commit).toBe(true);
    expect(lastImportPatch.lut3d?.size).toBe(2);
    expect(lastImportPatch.lut3d?.cubeData?.length).toBe(24);

    // Invalid .cube file emits error notice without mutating active LUT
    const invalidFile = new File(["LUT_1D_SIZE 32\n0 0 0\n"], "bad.cube", {
      type: "text/plain",
    });
    fireEvent.change(fileInput, { target: { files: [invalidFile] } });
    await waitFor(() => {
      expect(notices.some((n) => n.type === "error")).toBe(true);
    });
    expect(select.value).toBe("custom:Studio Warm");

    // Reset 3D LUT in 1 undoable step
    fireEvent.click(resetBtn);
    expect(select.value).toBe("");
    expect(valueEl.textContent).toBe("100%");
    const lastReset = patches[patches.length - 1];
    expect(lastReset).toEqual({
      lut3d: { id: null, name: null, intensity: 100 },
      label: "Reset 3D LUT",
      commit: true,
    });
  });
});

describe("ARCH-067: IPTC Metadata Batch Editor (Single & Multi-Selection)", () => {
  const IptcHarness: React.FC = () => {
    const { photos, selectAllPhotos } = useCatalog();
    const { toast } = useUi();
    return (
      <div>
        <button type="button" data-testid="select-all-btn" onClick={selectAllPhotos}>
          Select All
        </button>
        <IptcMetadataEditor />
        <div data-testid="iptc-summary">
          {photos
            .map((p) => {
              const iptc = (p as PhotoRecord & { iptc?: IptcMetadataLocal }).iptc;
              return `${p.id}:${iptc?.title ?? ""}|${iptc?.copyright ?? ""}`;
            })
            .join(";")}
        </div>
        {toast && <div data-testid="toast-msg">{toast.message}</div>}
      </div>
    );
  };

  it("saves IPTC on single photo and batch-applies across all selected photos", async () => {
    const baseBackend = createBrowserBackend({ storage: new MemoryStorage() });
    const iptcCalls: Array<{ photoIds: string[]; iptc: IptcMetadataLocal }> = [];
    const customBackend = Object.assign(Object.create(Object.getPrototypeOf(baseBackend)), baseBackend, {
      updatePhotoIptcBatch: async (photoIds: string[], iptc: IptcMetadataLocal) => {
        iptcCalls.push({ photoIds, iptc });
        const all = await baseBackend.listPhotos();
        const idSet = new Set(photoIds);
        return all
          .filter((p) => idSet.has(p.id))
          .map((p) => ({ ...p, iptc }) as PhotoRecord);
      },
    });

    render(
      <DarkKnightProvider backend={customBackend}>
        <IptcHarness />
      </DarkKnightProvider>
    );

    const titleInput = await screen.findByTestId("input-iptc-title");
    const captionInput = screen.getByTestId("input-iptc-caption");
    const creatorInput = screen.getByTestId("input-iptc-creator");
    const copyrightInput = screen.getByTestId("input-iptc-copyright");
    const saveBtn = screen.getByTestId("btn-save-iptc");
    const batchBtn = screen.getByTestId("btn-apply-iptc-batch") as HTMLButtonElement;

    // Single selection -> batch button disabled
    expect(batchBtn.disabled).toBe(true);

    fireEvent.change(titleInput, { target: { value: "Golden Dusk" } });
    fireEvent.change(captionInput, { target: { value: "Shot along the ridge." } });
    fireEvent.change(creatorInput, { target: { value: "Jane Doe" } });
    fireEvent.change(copyrightInput, { target: { value: "© 2026 Jane Doe" } });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(iptcCalls.length).toBe(1);
    });
    expect(iptcCalls[0].photoIds.length).toBe(1);
    expect(iptcCalls[0].iptc).toEqual({
      title: "Golden Dusk",
      caption: "Shot along the ridge.",
      creator: "Jane Doe",
      copyright: "© 2026 Jane Doe",
    });
    expect(screen.getByTestId("iptc-summary").textContent).toContain(
      "Golden Dusk|© 2026 Jane Doe"
    );

    // Multi-select all demo photos -> batch button enabled with count
    fireEvent.click(screen.getByTestId("select-all-btn"));
    await waitFor(() => {
      expect(batchBtn.disabled).toBe(false);
    });
    expect(batchBtn.textContent).toMatch(/Apply to \d+ Selected/);

    fireEvent.change(copyrightInput, { target: { value: "© 2026 DarkKnight Studio" } });
    fireEvent.click(batchBtn);

    await waitFor(() => {
      expect(iptcCalls.length).toBe(2);
    });
    expect(iptcCalls[1].photoIds.length).toBeGreaterThan(1);
    expect(iptcCalls[1].iptc.copyright).toBe("© 2026 DarkKnight Studio");
  });
});

describe("ARCH-068: Fine-Art Gallery Border Export Section", () => {
  it("selects border style & width and passes border options on single & batch export", async () => {
    const singleExports: SingleExportSubmitOptions[] = [];
    const batchExports: Array<{ border?: ExportBorderOptionsLocal | null }> = [];
    const photo1 = makeTestPhoto("p1", "gallery_print.CR3");
    const photo2 = makeTestPhoto("p2", "gallery_print_2.CR3");

    const { rerender } = render(
      <BatchExportModal
        isOpen={true}
        photos={[photo1]}
        onClose={() => {}}
        onExportSingle={(_id, opts) => {
          singleExports.push(opts);
        }}
        onExportBatch={(opts) => {
          batchExports.push(opts);
        }}
      />
    );

    expect(screen.getByTestId("export-border-section")).toBeTruthy();
    const styleSelect = screen.getByTestId(
      "select-export-border-style"
    ) as HTMLSelectElement;
    const widthSlider = screen.getByTestId(
      "slider-export-border-width"
    ) as HTMLInputElement;
    const widthValue = screen.getByTestId("slider-value-export-border-width");

    expect(styleSelect.value).toBe("none");
    expect(widthSlider.disabled).toBe(true);
    expect(widthValue.textContent).toBe("5%");

    // Select EXIF Mat and set width to 8%
    fireEvent.change(styleSelect, { target: { value: "exifMat" } });
    expect(styleSelect.value).toBe("exifMat");
    expect(widthSlider.disabled).toBe(false);

    fireEvent.change(widthSlider, { target: { value: "8" } });
    expect(widthValue.textContent).toBe("8%");

    fireEvent.click(screen.getByTestId("btn-confirm-export"));
    await waitFor(() => {
      expect(singleExports.length).toBe(1);
    });
    expect(singleExports[0].border).toEqual({ style: "exifMat", widthPct: 8 });

    // Switch to batch mode with Warm Rag & 10%
    rerender(
      <BatchExportModal
        isOpen={true}
        photos={[photo1, photo2]}
        onClose={() => {}}
        onExportSingle={(_id, opts) => {
          singleExports.push(opts);
        }}
        onExportBatch={(opts) => {
          batchExports.push(opts);
        }}
      />
    );

    fireEvent.change(styleSelect, { target: { value: "warmRag" } });
    fireEvent.change(widthSlider, { target: { value: "10" } });
    fireEvent.click(screen.getByTestId("btn-confirm-export"));

    await waitFor(() => {
      expect(batchExports.length).toBe(1);
    });
    expect(batchExports[0].border).toEqual({ style: "warmRag", widthPct: 10 });
  });
});
