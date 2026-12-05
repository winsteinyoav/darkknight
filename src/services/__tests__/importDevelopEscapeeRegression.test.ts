/// <reference types="vite/client" />
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import cargoToml from "../../../src-tauri/Cargo.toml?raw";
import tauriConf from "../../../src-tauri/tauri.conf.json";
import {
  createBrowserBackend,
  resolveDesktopImageResponse,
  type BackendService,
} from "../backend";
import {
  createNeutralRawPlaceholderDataUrl,
  extractEmbeddedJpeg,
  resetImportedMediaCacheTelemetry,
  sniffImageDimensions,
  type ImportedMediaEntry,
} from "../backend/browserCr3Import";
import { createMediaCache } from "../mediaCache";
import { DarkKnightProvider } from "../../store/useDarkKnightStore";
import { DevelopView } from "../../components/DevelopView";
import { NavigatorPanel } from "../../components/NavigatorPanel";
import { Filmstrip } from "../../components/Filmstrip";
import { PhotoGridCard } from "../../components/PhotoGridCard";
import { DevelopRenderer } from "../../engine/webglRenderer";
import { STORAGE_CATALOG_KEY, STORAGE_IMPORTED_MEDIA_KEY } from "../backend/types";

class QuotaMemoryStorage implements Storage {
  private map = new Map<string, string>();
  constructor(private readonly maxBytes = Number.POSITIVE_INFINITY) {}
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
  keys(): string[] {
    return Array.from(this.map.keys());
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    let total = value.length;
    for (const [k, v] of this.map.entries()) {
      if (k !== key) total += v.length;
    }
    if (total > this.maxBytes) {
      throw new DOMException("Storage quota exceeded", "QuotaExceededError");
    }
    this.map.set(key, value);
  }
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function makeValidJpegStream(
  width: number,
  height: number,
  extraPayloadBytes = 8,
  includeApp1InnerEoi = false
): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array([0xff, 0xd8])];
  if (includeApp1InnerEoi) {
    // APP1 segment containing an inner fake FF D9 inside EXIF thumbnail area
    const app1Payload = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0xff, 0xd8, 0x01, 0xff, 0xd9]);
    const app1Len = app1Payload.length + 2;
    parts.push(new Uint8Array([0xff, 0xe1, (app1Len >> 8) & 0xff, app1Len & 0xff]), app1Payload);
  }
  const sof0 = new Uint8Array([
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
  ]);
  const sosHeader = new Uint8Array([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]);
  const scanData = new Uint8Array(extraPayloadBytes + 2);
  scanData.fill(0x5a);
  // Include byte-stuffed 0xFF 0x00 sequence inside entropy scan data
  scanData[0] = 0xff;
  scanData[1] = 0x00;
  parts.push(sof0, sosHeader, scanData, new Uint8Array([0xff, 0xd9]));
  return concatBytes(...parts);
}

function createMockIndexedDb() {
  const store = new Map<string, ImportedMediaEntry>();
  let getCount = 0;
  let putCount = 0;
  const original = (globalThis as { indexedDB?: IDBFactory }).indexedDB;

  const mockFactory = {
    open() {
      const req: Record<string, unknown> = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore: () => ({}),
        close: () => {},
        transaction(_name: string, _mode: string) {
          const tx: Record<string, unknown> = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore() {
              return {
                put(value: ImportedMediaEntry, key: string) {
                  const putReq: Record<string, unknown> = { error: null, onerror: null };
                  queueMicrotask(() => {
                    putCount++;
                    store.set(key, value);
                    (tx.oncomplete as (() => void) | null)?.();
                  });
                  return putReq;
                },
                get(key: string) {
                  const getReq: Record<string, unknown> = {
                    result: undefined,
                    error: null,
                    onsuccess: null,
                    onerror: null,
                  };
                  queueMicrotask(() => {
                    getCount++;
                    getReq.result = store.get(key);
                    (getReq.onsuccess as (() => void) | null)?.();
                  });
                  return getReq;
                },
                delete(key: string) {
                  queueMicrotask(() => {
                    store.delete(key);
                    (tx.oncomplete as (() => void) | null)?.();
                  });
                  return {};
                },
              };
            },
          };
          return tx;
        },
      };
      queueMicrotask(() => {
        req.result = db;
        (req.onsuccess as (() => void) | null)?.();
      });
      return req;
    },
  };

  return {
    store,
    get getCount() {
      return getCount;
    },
    get putCount() {
      return putCount;
    },
    install() {
      Object.defineProperty(globalThis, "indexedDB", {
        value: mockFactory,
        configurable: true,
        writable: true,
      });
    },
    restore() {
      Object.defineProperty(globalThis, "indexedDB", {
        value: original,
        configurable: true,
        writable: true,
      });
    },
  };
}

afterEach(() => {
  cleanup();
  resetImportedMediaCacheTelemetry();
  vi.restoreAllMocks();
});

describe("v0.28.1 Escapee #1 — Desktop Tauri Asset Protocol & CSP Contract", () => {
  it("enables protocol-asset feature on tauri in Cargo.toml and permits http/https asset.localhost in tauri.conf.json", () => {
    const tauriDepMatch = cargoToml.match(/^tauri\s*=\s*\{[^}]*\}/m);
    expect(tauriDepMatch).not.toBeNull();
    expect(tauriDepMatch![0]).toMatch(/["']protocol-asset["']/);

    const conf = tauriConf as {
      app?: {
        security?: {
          csp?: string;
          assetProtocol?: { enable?: boolean; scope?: string[] };
        };
      };
    };

    expect(conf.app?.security?.assetProtocol?.enable).toBe(true);
    expect(conf.app?.security?.assetProtocol?.scope).toContain("$APPLOCALDATA/cache/**");

    const csp = conf.app?.security?.csp ?? "";
    const imgSrcMatch = csp.match(/img-src\s+([^;]+)/i);
    expect(imgSrcMatch).not.toBeNull();
    const imgSrcTokens = imgSrcMatch![1].trim().split(/\s+/);
    expect(imgSrcTokens).toContain("http://asset.localhost");
    expect(imgSrcTokens).toContain("https://asset.localhost");
    expect(imgSrcTokens).toContain("asset:");
  });

  it("gates desktop Tauri dependencies behind default = [\"desktop\"] for zero-GUI headless SDK compilation", () => {
    const defaultFeatureMatch = cargoToml.match(/^default\s*=\s*\[[^\]]*\]/m);
    expect(defaultFeatureMatch).not.toBeNull();
    expect(defaultFeatureMatch![0]).toMatch(/["']desktop["']/);

    const desktopFeatureMatch = cargoToml.match(/^desktop\s*=\s*\[[^\]]*\]/m);
    expect(desktopFeatureMatch).not.toBeNull();
    expect(desktopFeatureMatch![0]).toMatch(/["']dep:tauri["']/);
    expect(desktopFeatureMatch![0]).toMatch(/["']dep:tauri-plugin-dialog["']/);

    const tauriDepMatch = cargoToml.match(/^tauri\s*=\s*\{[^}]*\}/m);
    expect(tauriDepMatch).not.toBeNull();
    expect(tauriDepMatch![0]).toMatch(/optional\s*=\s*true/);
    expect(tauriDepMatch![0]).toMatch(/["']protocol-asset["']/);

    const dialogDepMatch = cargoToml.match(/^tauri-plugin-dialog\s*=\s*\{[^}]*\}/m);
    expect(dialogDepMatch).not.toBeNull();
    expect(dialogDepMatch![0]).toMatch(/optional\s*=\s*true/);
  });
});

describe("v0.28.1 Escapee #2 — resolveDesktopImageResponse Unit Contract", () => {
  it("converts POSIX and Windows backslash cache paths even when dataUrl is empty, and falls back cleanly on error", async () => {
    const posix = await resolveDesktopImageResponse(
      {
        photoId: "p-posix",
        dataUrl: "",
        cachePath: "/home/user/.local/share/com.darkknight.app/cache/preview_1.jpg",
        width: 1600,
        height: 1067,
        mimeType: "image/jpeg",
      },
      (p) => `asset://localhost/${encodeURIComponent(p)}`
    );
    expect(posix.dataUrl).toBe(
      `asset://localhost/${encodeURIComponent("/home/user/.local/share/com.darkknight.app/cache/preview_1.jpg")}`
    );

    const winPath = "C:\\Users\\Studio\\AppData\\Local\\com.darkknight.app\\cache\\thumb_42.jpg";
    const winRes = await resolveDesktopImageResponse(
      {
        photoId: "p-win",
        dataUrl: "",
        cachePath: winPath,
        width: 400,
        height: 267,
        mimeType: "image/jpeg",
      },
      (p) => `http://asset.localhost/${encodeURIComponent(p)}`
    );
    expect(winRes.dataUrl).toBe(`http://asset.localhost/${encodeURIComponent(winPath)}`);

    const empty = await resolveDesktopImageResponse({
      photoId: "p-empty",
      dataUrl: "",
      cachePath: "   ",
      width: 400,
      height: 300,
      mimeType: "image/jpeg",
    });
    expect(empty.dataUrl).toBe("");

    const fallback = await resolveDesktopImageResponse(
      {
        photoId: "p-fallback",
        dataUrl: "data:image/jpeg;base64,QUJD",
        cachePath: winPath,
        width: 400,
        height: 300,
        mimeType: "image/jpeg",
      },
      () => {
        throw new Error("Tauri asset bridge unavailable");
      }
    );
    expect(fallback.dataUrl).toBe("data:image/jpeg;base64,QUJD");
  });
});

describe("v0.28.1 Escapee #3 — Marker-Aware Non-CR3 RAW JPEG Extraction & SVG XML Escaping", () => {
  it("extracts the largest complete valid JPEG stream without trailing sensor FF D9 corruption", () => {
    const tiffHeader = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
    const smallThumb = makeValidJpegStream(160, 120, 16, false);
    const fullPreview = makeValidJpegStream(1620, 1080, 128, true);
    // Trailing raw sensor data containing fake FF D8 / FF D9 bytes
    const trailingSensor = new Uint8Array([
      0x12, 0x34, 0xff, 0xd8, 0x00, 0x99, 0xaa, 0xbb, 0xff, 0xd9, 0x77, 0x88, 0xff, 0xd9,
    ]);
    const syntheticRaw = concatBytes(tiffHeader, smallThumb, new Uint8Array(24), fullPreview, trailingSensor);

    const extracted = extractEmbeddedJpeg(syntheticRaw);
    expect(extracted).not.toBeNull();
    expect(extracted!.length).toBe(fullPreview.length);
    expect(Array.from(extracted!)).toEqual(Array.from(fullPreview));
    expect(sniffImageDimensions(extracted!)).toEqual({ width: 1620, height: 1080 });
  });

  it("XML-escapes &, <, >, quotes, and apostrophes in SVG RAW placeholder labels", () => {
    const dataUrl = createNeutralRawPlaceholderDataUrl(`Mom & Dad <2026> "Best" 'Shot'.CR3`, 480, 320);
    expect(dataUrl.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    const decodedSvg = decodeURIComponent(dataUrl.slice("data:image/svg+xml;charset=utf-8,".length));
    expect(decodedSvg).toContain("Mom &amp; Dad &lt;2026&gt; &quot;Best&quot; &#39;Shot&#39;.CR3");
    expect(decodedSvg).not.toContain("Mom & Dad");
    expect(decodedSvg).not.toContain("<2026>");
  });
});

describe("v0.28.1 Escapee #4 — localStorage Quota Protection on Large Browser Imports", () => {
  it("never writes multi-MB base64 payloads into localStorage and keeps darkknight_catalog_v1 intact", async () => {
    const storage = new QuotaMemoryStorage(80_000);
    const backend = createBrowserBackend({ storage, autoSeed: false });

    const largeJpeg = makeValidJpegStream(2400, 1600, 96_000, false);
    const file = new File([largeJpeg.buffer as ArrayBuffer], "Large_24MP_Import.jpg", {
      type: "image/jpeg",
    });

    const res = await backend.importBrowserFiles([file]);
    expect(res.importedCount).toBe(1);

    const mediaKeys = storage.keys().filter((k) => k.startsWith(STORAGE_IMPORTED_MEDIA_KEY));
    expect(mediaKeys).toEqual([]);
    expect(storage.getItem(STORAGE_CATALOG_KEY)).not.toBeNull();

    // Reloading finds the catalog record intact (never lost to localStorage quota overflow)
    const reloaded = createBrowserBackend({ storage, autoSeed: false });
    const photos = await reloaded.listPhotos();
    expect(photos.length).toBe(1);
    expect(photos[0].fileName).toBe("Large_24MP_Import.jpg");
  });

  it("skips localStorage media writes completely whenever IndexedDB is available", async () => {
    const mockIdb = createMockIndexedDb();
    mockIdb.install();
    try {
      const storage = new QuotaMemoryStorage(80_000);
      const backend = createBrowserBackend({ storage, autoSeed: false });
      const smallJpeg = makeValidJpegStream(640, 480, 64, false);
      const file = new File([smallJpeg.buffer as ArrayBuffer], "Small_IDB_Photo.jpg", {
        type: "image/jpeg",
      });

      const res = await backend.importBrowserFiles([file]);
      expect(res.importedCount).toBe(1);
      expect(mockIdb.putCount).toBe(1);
      expect(storage.keys().filter((k) => k.startsWith(STORAGE_IMPORTED_MEDIA_KEY))).toEqual([]);
    } finally {
      mockIdb.restore();
    }
  });
});

describe("v0.28.1 Escapee #5 — Async IDB Export, SuperRes & Offline Error Guard", () => {
  it("loads evicted >8-photo & post-reload imports (and Virtual Copies) from IDB on export/SuperRes and throws offline error when missing", async () => {
    const mockIdb = createMockIndexedDb();
    mockIdb.install();
    try {
      const storage = new QuotaMemoryStorage();
      const backend = createBrowserBackend({ storage, autoSeed: false });

      const files: File[] = [];
      for (let i = 0; i < 10; i++) {
        const jpg = makeValidJpegStream(800 + i * 10, 600 + i * 10, 48, false);
        files.push(
          new File([jpg.buffer as ArrayBuffer], `Imported_${String(i).padStart(2, "0")}.jpg`, {
            type: "image/jpeg",
          })
        );
      }

      const imported = await backend.importBrowserFiles(files);
      expect(imported.importedCount).toBe(10);
      const evicted0 = imported.photos[0];
      const evicted1 = imported.photos[1];
      const vc0 = await backend.createVirtualCopy(evicted0.id, "B&W Print");

      // Simulate full reload: RAM LRU starts empty (0 entries)
      const reloaded = createBrowserBackend({ storage, autoSeed: false });
      await reloaded.listPhotos();

      const getsBeforeExport = mockIdb.getCount;
      const singleExport = await reloaded.exportPhoto(evicted0.id, {
        format: "jpeg",
        quality: 90,
        outputPath: "evicted0_out.jpg",
      });
      expect(mockIdb.getCount).toBeGreaterThan(getsBeforeExport);
      expect(singleExport.width).toBe(800);
      expect(singleExport.height).toBe(600);

      // Virtual Copy of evicted photo resolves parent photo's IDB media
      const batchRes = await reloaded.exportBatch({
        photoIds: [vc0.id],
        format: "png",
        quality: 95,
        outputDir: "Exports",
        namingTemplate: "{original}_{seq}",
        maxEdge: null,
      });
      expect(batchRes.succeededCount).toBe(1);
      expect(batchRes.failedCount).toBe(0);

      // SuperRes on post-reload evicted photo loads from IDB asynchronously
      const getsBeforeSr = mockIdb.getCount;
      const srRes = await reloaded.enhancePhotoSuperRes(evicted1.id, {
        scale: 2,
        denoiseStrength: 20,
        sharpenStrength: 50,
      });
      expect(mockIdb.getCount).toBeGreaterThan(getsBeforeSr);
      expect(srRes.photo.width).toBe(evicted1.width * 2);
      expect(srRes.photo.height).toBe(evicted1.height * 2);

      // If imported browser:// media is missing from both RAM & IDB, throw offline error (never Golden Alps!)
      mockIdb.store.delete(evicted0.id);
      const freshAfterLoss = createBrowserBackend({ storage, autoSeed: false });
      await expect(freshAfterLoss.getPhotoPreview(evicted0.id)).rejects.toThrow(
        /Source File Offline \/ Missing/i
      );
      await expect(freshAfterLoss.getPhotoThumbnail(evicted0.id)).rejects.toThrow(
        /Source File Offline \/ Missing/i
      );
      await expect(
        freshAfterLoss.exportPhoto(evicted0.id, {
          format: "jpeg",
          quality: 90,
          outputPath: "missing.jpg",
        })
      ).rejects.toThrow(/Source File Offline \/ Missing/i);
      await expect(
        freshAfterLoss.enhancePhotoSuperRes(evicted0.id, {
          scale: 2,
          denoiseStrength: 20,
          sharpenStrength: 50,
        })
      ).rejects.toThrow(/Source File Offline \/ Missing/i);
    } finally {
      mockIdb.restore();
    }
  });
});

describe("v0.28.1 Escapee #6 — DevelopView Surfaces getPhotoPreview Rejection + Retry", () => {
  it("displays preview-error-overlay with Retry Preview when getPhotoPreview rejects and recovers on Retry", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const storage = new QuotaMemoryStorage();
    const baseBackend = createBrowserBackend({ storage, autoSeed: true });
    let previewCalls = 0;

    const flakyBackend: BackendService = {
      ...baseBackend,
      async getPhotoPreview(photoId: string) {
        previewCalls += 1;
        if (previewCalls === 1) {
          throw new Error("Disk file offline");
        }
        return baseBackend.getPhotoPreview(photoId);
      },
    };

    const cache = createMediaCache();
    render(
      React.createElement(DarkKnightProvider, {
        backend: flakyBackend,
        cache,
        children: React.createElement(DevelopView),
      })
    );

    const overlay = await screen.findByTestId("preview-error-overlay");
    expect(overlay.textContent).toContain("Source File Offline / Missing");

    const retryBtn = screen.getByRole("button", { name: /Retry Preview/i });
    await act(async () => {
      fireEvent.click(retryBtn);
    });

    await waitFor(() => {
      expect(previewCalls).toBeGreaterThanOrEqual(2);
      expect(screen.queryByTestId("preview-error-overlay")).toBeNull();
    });
  });
});

describe("v0.28.1 Escapee #7 — Graceful Broken/Empty Image Fallbacks & MAX_TEXTURE_SIZE Clamp", () => {
  it("renders zero empty/broken <img> elements in NavigatorPanel, Filmstrip, and PhotoGridCard on empty dataUrl or img error", async () => {
    const storage = new QuotaMemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const photos = await backend.listPhotos();
    const target = photos[0];
    const cache = createMediaCache();

    // Case A: dataUrl: "" must NOT render <img src="">
    cache.setThumbnail(target.id, {
      photoId: target.id,
      dataUrl: "",
      width: target.width,
      height: target.height,
      mimeType: "image/jpeg",
    });
    cache.setPreview(target.id, {
      photoId: target.id,
      dataUrl: "",
      width: target.width,
      height: target.height,
      mimeType: "image/jpeg",
    });

    const noop = () => {};
    const { container } = render(
      React.createElement(DarkKnightProvider, {
        backend,
        cache,
        children: React.createElement(
          "div",
          null,
          React.createElement(NavigatorPanel),
          React.createElement(Filmstrip),
          React.createElement(PhotoGridCard, {
            photo: target,
            isSelected: true,
            isPrimarySelected: true,
            ensureThumbnail: noop,
            selectPhoto: noop,
            setLibraryView: noop,
            setRating: async () => {},
          })
        ),
      })
    );

    await waitFor(() => {
      expect(screen.getByTestId("navigator-panel")).toBeTruthy();
      expect(screen.getByTestId(`photo-card-${target.id}`)).toBeTruthy();
    });

    const emptyImgs = Array.from(container.querySelectorAll("img")).filter(
      (img) => !img.getAttribute("src")
    );
    expect(emptyImgs.length).toBe(0);

    // Case B: non-empty URL that fails to load -> onError switches all 3 components to placeholders
    await act(async () => {
      cache.setThumbnail(target.id, {
        photoId: target.id,
        dataUrl: "http://asset.localhost/nonexistent_thumb.jpg",
        width: target.width,
        height: target.height,
        mimeType: "image/jpeg",
      });
    });

    await waitFor(() => {
      expect(
        container.querySelectorAll('img[src="http://asset.localhost/nonexistent_thumb.jpg"]').length
      ).toBe(3);
    });

    const brokenImgs = Array.from(
      container.querySelectorAll('img[src="http://asset.localhost/nonexistent_thumb.jpg"]')
    );
    await act(async () => {
      for (const img of brokenImgs) {
        fireEvent.error(img);
      }
    });

    expect(
      container.querySelectorAll('img[src="http://asset.localhost/nonexistent_thumb.jpg"]').length
    ).toBe(0);
  });

  it("clamps DevelopRenderer texture upload dimension against gl.MAX_TEXTURE_SIZE", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const canvas = document.createElement("canvas");
    const renderer = new DevelopRenderer(canvas);
    const fakeGl = {
      MAX_TEXTURE_SIZE: 0x0d33,
      isContextLost: () => false,
      getParameter: (pname: number) => (pname === 0x0d33 ? 1024 : 0),
    };
    (renderer as unknown as { gl: unknown }).gl = fakeGl;

    const hugeImg = { naturalWidth: 6000, naturalHeight: 4000 } as HTMLImageElement;
    renderer.setImage(hugeImg, 3200, null);

    expect(renderer.imageWidth).toBeLessThanOrEqual(1024);
    expect(renderer.imageHeight).toBeLessThanOrEqual(1024);
    expect(renderer.imageWidth).toBe(1024);
    expect(renderer.imageHeight).toBe(683);
    renderer.dispose();
  });
});
