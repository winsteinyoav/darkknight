// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import { DEFAULT_EDIT_SETTINGS, type PhotoRecord } from "../../types/darkknight";
import type { CatalogScanReport } from "../../types/ipc";
import { MediaCache } from "../../services/mediaCache";
import { InboxActionDock } from "../InboxSubControls";

const mockCache = new MediaCache();
const mockSelectPhoto = vi.fn();
const mockSetFlag = vi.fn().mockResolvedValue(undefined);
const mockSetFlagsBatch = vi.fn().mockResolvedValue(undefined);
const mockEnsureThumbnail = vi.fn();
const mockEnsurePreview = vi.fn();
const mockSetActiveModule = vi.fn();
const mockShowToast = vi.fn();
const mockScanCatalog = vi.fn<() => Promise<CatalogScanReport>>();

function makeAutoEnhancedPhoto(id: string, fileName: string): PhotoRecord {
  return {
    id,
    fileName,
    filePath: `/photos/${fileName}`,
    folderPath: "/photos",
    format: "JPEG",
    width: 4000,
    height: 3000,
    fileSize: 2_500_000,
    importedAt: "2026-12-08T00:00:00Z",
    capturedAt: "2026-12-08T00:00:00Z",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    edits: {
      ...DEFAULT_EDIT_SETTINGS,
      exposure: 0.35,
      contrast: 12,
      vibrance: 14,
    },
    exif: {
      cameraMake: "TestCam",
      cameraModel: "R6",
      lens: "35mm",
      focalLength: 35,
      aperture: 2.0,
      shutterSpeed: "1/250s",
      iso: 200,
    },
  };
}

let mockPhotos: PhotoRecord[] = [];

vi.mock("../../engine/webglRenderer", () => ({
  DevelopRenderer: class {
    setImage() {}
    render() {}
    dispose() {}
  },
  loadCachedPreviewImage: vi.fn().mockResolvedValue({
    img: { naturalWidth: 4000, naturalHeight: 3000 },
  }),
}));

vi.mock("../../store/useDarkKnightStore", () => ({
  useMediaCache: () => mockCache,
  useUi: () => ({
    isDesktop: false,
    setActiveModule: mockSetActiveModule,
    showToast: mockShowToast,
    shortcutsModalOpen: true,
    closeShortcutsModal: vi.fn(),
  }),
  useCatalog: () => ({
    isLoading: false,
    allPhotos: mockPhotos,
    selectPhoto: mockSelectPhoto,
    setFlag: mockSetFlag,
    setFlagsBatch: mockSetFlagsBatch,
    ensureThumbnail: mockEnsureThumbnail,
    ensurePreview: mockEnsurePreview,
  }),
}));

vi.mock("../../store/UiContext", () => ({
  useStoreInternals: () => ({
    backend: {
      scanCatalogDuplicatesAndIntegrity: mockScanCatalog,
    },
    bridgeRef: { current: { patchLocalPhoto: vi.fn() } },
    cache: mockCache,
  }),
}));

import { clearInboxScanReportCacheForTests, InboxView } from "../InboxView";
import { ShortcutsModal } from "../ShortcutsModal";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  clearInboxScanReportCacheForTests();
  mockPhotos = [];
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("v0.78.6 Review Deck cleanup: remove 2-Up mode and Look blue dot", () => {
  it("InboxActionDock renders ONLY 4 buttons (Delete, Look, Edit, Keep), ZERO btn-inbox-two-up, and ZERO .dock-applied-dot", () => {
    const { container, rerender } = render(
      <InboxActionDock
        activeFlag="none"
        lookOpen={false}
        busy={false}
        onDiscard={() => {}}
        onToggleLook={() => {}}
        onKeep={() => {}}
        onOpenEdit={() => {}}
      />
    );

    const dock = screen.getByTestId("inbox-action-dock");
    const buttons = dock.querySelectorAll("button");
    expect(buttons.length).toBe(4);
    expect(Array.from(buttons).map((b) => b.textContent?.trim())).toEqual([
      "Delete",
      "Look",
      "Edit",
      "Keep",
    ]);

    expect(screen.queryByTestId("btn-inbox-two-up")).toBeNull();
    expect(container.querySelector(".dock-applied-dot")).toBeNull();

    const lookBtn = screen.getByTestId("btn-inbox-look-toggle");
    expect(lookBtn.className).not.toContain("is-active");
    expect(lookBtn.getAttribute("aria-expanded")).toBe("false");

    // Highlight is-active ONLY when lookOpen === true, still zero .dock-applied-dot
    rerender(
      <InboxActionDock
        activeFlag="none"
        lookOpen={true}
        busy={false}
        onDiscard={() => {}}
        onToggleLook={() => {}}
        onKeep={() => {}}
        onOpenEdit={() => {}}
      />
    );
    expect(screen.getByTestId("btn-inbox-look-toggle").className).toContain("is-active");
    expect(screen.getByTestId("btn-inbox-look-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".dock-applied-dot")).toBeNull();
  });

  it("InboxView on an auto-enhanced burst photo renders 4 dock buttons, no 2-Up button/shortcut, no blue dot, and keeps burst strip pinning working", async () => {
    const p1 = makeAutoEnhancedPhoto("burst-1", "IMG_1001.JPG");
    const p2 = makeAutoEnhancedPhoto("burst-2", "IMG_1002.JPG");
    mockPhotos = [p1, p2];
    mockScanCatalog.mockResolvedValue({
      scannedCount: 2,
      duplicateGroupCount: 0,
      burstGroupCount: 1,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 12,
      groups: [
        {
          id: "dup_group_1",
          kind: "burst",
          photoIds: ["burst-1", "burst-2"],
          bestPhotoId: "burst-1",
          similarityPct: 96,
          maxHammingDistance: 4,
          assessments: [],
        },
      ],
    });

    const { container } = render(<InboxView />);

    // Let burst scan promise resolve
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Burst strip is visible with both burst sibling thumbnails
    expect(screen.getByTestId("inbox-burst-strip")).toBeTruthy();
    const sib1 = screen.getByTestId("inbox-burst-thumb-burst-1");
    const sib2 = screen.getByTestId("inbox-burst-thumb-burst-2");
    expect(sib1).toBeTruthy();
    expect(sib2).toBeTruthy();

    // Dock still has ONLY 4 buttons, ZERO 2-Up button, ZERO blue dot even though photo is auto-enhanced
    const dock = screen.getByTestId("inbox-action-dock");
    expect(dock.querySelectorAll("button").length).toBe(4);
    expect(screen.queryByTestId("btn-inbox-two-up")).toBeNull();
    expect(container.querySelector(".dock-applied-dot")).toBeNull();
    expect(screen.getByTestId("btn-inbox-look-toggle").className).not.toContain("is-active");

    // Pressing 'c' does NOT toggle any 2-Up mode
    fireEvent.keyDown(window, { key: "c" });
    expect(screen.queryByTestId("inbox-two-up-grid")).toBeNull();
    expect(screen.getByTestId("inbox-single-pane")).toBeTruthy();
    expect(screen.getByTestId("inbox-stage-viewport").getAttribute("data-compare-mode")).toBeNull();

    // Clicking the second burst sibling thumbnail pins it cleanly
    expect(screen.getByTestId("inbox-canvas").getAttribute("data-photo-id")).toBe("burst-1");
    fireEvent.click(sib2);
    expect(screen.getByTestId("inbox-canvas").getAttribute("data-photo-id")).toBe("burst-2");

    // Opening Look highlights Look button; closing removes highlight with zero blue dot
    fireEvent.click(screen.getByTestId("btn-inbox-look-toggle"));
    expect(screen.getByTestId("btn-inbox-look-toggle").className).toContain("is-active");
    expect(screen.getByTestId("btn-inbox-toggle-auto").textContent).toContain("Auto On");
    fireEvent.click(screen.getByTestId("btn-inbox-look-toggle"));
    expect(screen.getByTestId("btn-inbox-look-toggle").className).not.toContain("is-active");
    expect(container.querySelector(".dock-applied-dot")).toBeNull();

    // v0.78.7: Zero visible prev/next arrows or mobile edge-hint chevrons on burst view
    expect(screen.queryByTestId("btn-inbox-prev")).toBeNull();
    expect(screen.queryByTestId("btn-inbox-next")).toBeNull();
    expect(screen.queryByTestId("inbox-edge-hint-left")).toBeNull();
    expect(screen.queryByTestId("inbox-edge-hint-right")).toBeNull();
  });

  it("InboxView on solo multi-photo queue renders zero prev/next stage arrows while preserving ArrowRight/ArrowLeft navigation", async () => {
    const p1 = makeAutoEnhancedPhoto("solo-1", "IMG_2001.JPG");
    const p2 = makeAutoEnhancedPhoto("solo-2", "IMG_2002.JPG");
    const p3 = makeAutoEnhancedPhoto("solo-3", "IMG_2003.JPG");
    mockPhotos = [p1, p2, p3];
    mockScanCatalog.mockResolvedValue({
      scannedCount: 3,
      duplicateGroupCount: 0,
      burstGroupCount: 0,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 8,
      groups: [],
    });

    render(<InboxView />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId("inbox-canvas").getAttribute("data-photo-id")).toBe("solo-1");
    expect(screen.queryByTestId("btn-inbox-prev")).toBeNull();
    expect(screen.queryByTestId("btn-inbox-next")).toBeNull();
    expect(screen.queryByTestId("inbox-edge-hint-left")).toBeNull();
    expect(screen.queryByTestId("inbox-edge-hint-right")).toBeNull();

    // ArrowRight moves to middle item (both hasPrev & hasNext true) -> still zero visible arrows
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("inbox-canvas").getAttribute("data-photo-id")).toBe("solo-2");
    expect(screen.queryByTestId("btn-inbox-prev")).toBeNull();
    expect(screen.queryByTestId("btn-inbox-next")).toBeNull();
    expect(screen.queryByTestId("inbox-edge-hint-left")).toBeNull();
    expect(screen.queryByTestId("inbox-edge-hint-right")).toBeNull();

    // ArrowLeft navigates cleanly back to solo-1
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByTestId("inbox-canvas").getAttribute("data-photo-id")).toBe("solo-1");
  });

  it("ShortcutsModal no longer advertises 2-Up Burst Compare shortcut and documents in-sequence Keep", () => {
    render(<ShortcutsModal />);
    const modal = screen.getByTestId("shortcuts-modal");
    expect(modal.textContent).not.toContain("2-Up Burst Compare");
    expect(modal.textContent).toContain("Keep photo & advance to next photo (send to Output)");
    expect(modal.textContent).not.toContain("stages similar burst shots");
  });
});
