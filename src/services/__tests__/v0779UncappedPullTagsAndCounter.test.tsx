import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { assessPhotoQualityTs } from "../../engine/photoQualityScore";
import { listDriveImageFiles } from "../googleDriveWebImport";
import { syncPipelineSources } from "../pipelineSync";
import { setGoogleAccessTokenInRam, resetGoogleWebAuthForTests } from "../googleWebAuth";
import { createDefaultPipelineConfig, resetPipelineConfigForTests } from "../pipelineConfig";
import { clearProcessedLedger } from "../processedLedger";
import { resetSyncStatusForTests } from "../syncStatusStore";
import { InboxStageCanvas } from "../../components/InboxStageCanvas";
import { DEFAULT_EDIT_SETTINGS, type PhotoRecord } from "../../types/darkknight";
import type { BackendService } from "../backend/types";

vi.mock("../../engine/webglRenderer", () => ({
  DevelopRenderer: class {
    setImage() {}
    render() {}
    dispose() {}
  },
  loadCachedPreviewImage: vi.fn().mockResolvedValue({ img: {}, sourceHistogram: undefined }),
}));

vi.mock("../../store/useDarkKnightStore", () => ({
  useMediaCache: () => ({
    getPreview: () => null,
    getThumbnail: () => null,
    subscribe: () => () => {},
    subscribePreview: () => () => {},
    subscribeThumbnail: () => () => {},
  }),
}));

function makePhoto(overrides: Partial<PhotoRecord> = {}): PhotoRecord {
  return {
    id: "p-1",
    fileName: "IMG_1001.CR3",
    filePath: "browser://p-1",
    folderPath: "browser://",
    width: 6000,
    height: 4000,
    fileSize: 24_000_000,
    format: "CR3",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    keywords: [],
    capturedAt: "2026-10-01T10:00:00Z",
    importedAt: "2026-10-01T10:01:00Z",
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    stackId: null,
    edits: { ...DEFAULT_EDIT_SETTINGS },
    exif: {
      cameraMake: "Canon",
      cameraModel: "Canon EOS R6",
      lens: "RF 50mm F1.8",
      focalLength: 50,
      aperture: 2.8,
      shutterSpeed: "1/250s",
      iso: 200,
    },
    ...overrides,
  };
}

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
  0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00,
  0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function isFolderLookupUrl(url: string): boolean {
  const decoded = decodeURIComponent(url);
  return decoded.includes("mimeType = 'application/vnd.google-apps.folder'");
}

describe("v0.77.9: Uncapped Drive pulls, quality tags & HUD pills", () => {
  beforeEach(() => {
    localStorage.clear();
    clearProcessedLedger();
    resetPipelineConfigForTests();
    resetGoogleWebAuthForTests();
    resetSyncStatusForTests();
  });

  it("paginates past 10 pages / 1,000 files in listDriveImageFiles without capping", async () => {
    const pages = 12;
    const perPage = 100;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isFolderLookupUrl(url)) {
        return new Response(JSON.stringify({ files: [{ id: "folder-canon" }] }), { status: 200 });
      }
      const match = url.match(/pageToken=p(\d+)/);
      const pageIdx = match ? Number(match[1]) : 0;
      const files = Array.from({ length: perPage }, (_, i) => {
        const n = pageIdx * perPage + i + 1;
        return {
          id: `drv-${n}`,
          name: `IMG_${String(n).padStart(4, "0")}.JPG`,
          mimeType: "image/jpeg",
          size: "100000",
          modifiedTime: new Date(Date.UTC(2026, 9, 1, 0, 0, n)).toISOString(),
        };
      });
      const nextPageToken = pageIdx + 1 < pages ? `p${pageIdx + 1}` : undefined;
      return new Response(JSON.stringify({ files, nextPageToken }), { status: 200 });
    });

    const listed = await listDriveImageFiles({
      accessToken: "ya29.test",
      folderName: "image.canon",
      pageSize: 1000,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(listed.truncated).toBe(false);
    expect(listed.files.length).toBe(1200);
  });

  it("pulls more than 150 new files from image.canon in a single sync pass (no 150-file cap)", async () => {
    setGoogleAccessTokenInRam("ya29.uncapped-test", 3600);
    const totalFiles = 165;
    const driveFiles = Array.from({ length: totalFiles }, (_, i) => ({
      id: `id-${i + 1}`,
      name: `IMG_${String(i + 1).padStart(4, "0")}.png`,
      mimeType: "image/png",
      size: String(TINY_PNG.byteLength),
      modifiedTime: new Date(Date.UTC(2026, 9, 1, 10, 0, i)).toISOString(),
    }));

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (isFolderLookupUrl(url)) {
        return new Response(JSON.stringify({ files: [{ id: "folder-canon" }] }), { status: 200 });
      }
      if (url.includes("/files?q=")) {
        return new Response(JSON.stringify({ files: driveFiles }), { status: 200 });
      }
      return new Response(TINY_PNG, { status: 200 });
    }) as unknown as typeof fetch;

    const importedNames: string[] = [];
    const fakeBackend = {
      listPhotos: vi.fn(async () => []),
      importBrowserFiles: vi.fn(async (files: File[]) => {
        for (const f of files) importedNames.push(f.name);
        return { importedCount: files.length, skippedCount: 0, photos: [] };
      }),
    } as unknown as BackendService;

    const cfg = createDefaultPipelineConfig(false);
    cfg.sources = [
      {
        id: "src-canon",
        kind: "google_drive",
        label: "image.canon",
        enabled: true,
        driveFolderName: "image.canon",
        preferCr3: true,
      },
    ];

    try {
      const summary = await syncPipelineSources({
        config: cfg,
        isDesktop: false,
        backend: fakeBackend,
        importBrowserFiles: async () => {},
        refreshCatalog: async () => {},
        triggerDevicePicker: () => {},
        allowInteractiveAuth: false,
      });
      expect(summary.importedCount).toBe(totalFiles);
      expect(importedNames.length).toBe(totalFiles);
      expect(importedNames[0]).toBe("IMG_0001.png");
      expect(importedNames[totalFiles - 1]).toBe("IMG_0165.png");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("emits High ISO (3200+), Blurry, and Blown Highlights tags on solo photos and renders HUD pills", () => {
    const highIsoPhoto = makePhoto({
      id: "p-iso",
      exif: { ...makePhoto().exif, iso: 3200 },
    });
    const isoAssessment = assessPhotoQualityTs(highIsoPhoto, null);
    expect(isoAssessment.tags.some((t) => t.id === "high_iso" && t.label === "High ISO 3200")).toBe(true);

    const w = 32;
    const h = 32;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = 255;
      rgba[i * 4 + 1] = 255;
      rgba[i * 4 + 2] = 255;
      rgba[i * 4 + 3] = 255;
    }
    const blurryPhoto = makePhoto({
      id: "p-blur",
      exif: { ...makePhoto().exif, iso: 6400 },
    });
    const blurAssessment = assessPhotoQualityTs(blurryPhoto, { rgba, width: w, height: h });
    const tagIds = blurAssessment.tags.map((t) => t.id);
    expect(tagIds).toContain("blurry");
    expect(tagIds).toContain("blown_highlights");
    expect(tagIds).toContain("high_iso");

    render(
      <InboxStageCanvas
        activePhoto={blurryPhoto}
        comparePartnerPhoto={null}
        compareMode={false}
        showBeforeExternal={false}
        activeAssessment={blurAssessment}
        isBestPick={false}
        partnerIsBestPick={false}
        hasPrev={false}
        hasNext={true}
        ensurePreview={async () => ""}
        onNavigate={() => {}}
        onSwipeKeep={() => {}}
        onSwipeDiscard={() => {}}
      />
    );

    const pills = screen.getAllByTestId("inbox-quality-tag");
    expect(pills.length).toBe(3);
    expect(pills.map((el) => el.textContent)).toEqual([
      "Blurry",
      "Blown Highlights",
      "High ISO 6400",
    ]);
    expect(pills[0].className).toContain("is-danger");
    expect(pills[2].className).toContain("is-warn");
  });
});
