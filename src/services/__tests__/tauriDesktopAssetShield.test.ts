/// <reference types="vite/client" />
/**
 * @vitest-environment jsdom
 */
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import cargoToml from "../../../src-tauri/Cargo.toml?raw";
import cargoLock from "../../../src-tauri/Cargo.lock?raw";
import tauriConf from "../../../src-tauri/tauri.conf.json";
import libRs from "../../../src-tauri/src/lib.rs?raw";
import {
  createBrowserBackend,
  resolveDesktopImageResponse,
  type BackendService,
} from "../backend";
import { createMediaCache } from "../mediaCache";
import { DarkKnightProvider } from "../../store/useDarkKnightStore";
import { SafeImage } from "../../components/SafeImage";
import { DevelopView } from "../../components/DevelopView";
import * as webglRenderer from "../../engine/webglRenderer";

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

function parseCspDirective(csp: string, directive: string): string[] {
  const re = new RegExp(`(?:^|;)\\s*${directive}\\s+([^;]+)`, "i");
  const match = csp.match(re);
  if (!match) return [];
  return match[1].trim().split(/\s+/);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Tauri Desktop Asset-Protocol & WebView2 Build Shield", () => {
  it("locks src-tauri/Cargo.toml protocol-asset feature and default = [\"desktop\"]", () => {
    const defaultMatch = cargoToml.match(/^default\s*=\s*\[[^\]]*\]/m);
    expect(defaultMatch).not.toBeNull();
    expect(defaultMatch![0]).toMatch(/["']desktop["']/);

    const tauriDepMatch = cargoToml.match(/^tauri\s*=\s*\{[^}]*\}/m);
    expect(tauriDepMatch).not.toBeNull();
    expect(tauriDepMatch![0]).toMatch(/features\s*=\s*\[[^\]]*["']protocol-asset["'][^\]]*\]/);
  });

  it("locks src-tauri/Cargo.lock tauri package dependency on http-range (required by protocol-asset)", () => {
    const packageBlocks = cargoLock.split(/\r?\n\[\[package\]\]\r?\n/);
    const tauriBlock = packageBlocks.find((block) => /^name\s*=\s*"tauri"/m.test(block));
    expect(tauriBlock).toBeDefined();

    const depsMatch = tauriBlock!.match(/dependencies\s*=\s*\[([\s\S]*?)\]/);
    expect(depsMatch).not.toBeNull();
    expect(depsMatch![1]).toMatch(/"http-range(?:\s+[^"]*)?"/);
  });

  it("locks src-tauri/tauri.conf.json assetProtocol scope and CSP img-src / connect-src origins", () => {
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
    const imgSrc = parseCspDirective(csp, "img-src");
    expect(imgSrc).toEqual(
      expect.arrayContaining([
        "'self'",
        "data:",
        "blob:",
        "asset:",
        "http://asset.localhost",
        "https://asset.localhost",
      ])
    );

    const connectSrc = parseCspDirective(csp, "connect-src");
    expect(connectSrc).toEqual(
      expect.arrayContaining(["http://asset.localhost", "https://asset.localhost"])
    );
  });

  it("locks src-tauri/src/lib.rs runtime cache scope allowance and non-pub confirm_close_ready command", () => {
    expect(libRs).toMatch(
      /asset_protocol_scope\(\)\s*\.allow_directory\(\s*&cache_dir\s*,\s*true\s*\)/
    );

    // confirm_close_ready MUST be non-pub so #[tauri::command] macro never collides on desktop build
    expect(libRs).toMatch(/#\[tauri::command\]\s*\r?\n\s*fn\s+confirm_close_ready\s*\(/);
    expect(libRs).not.toMatch(/pub\s+(?:async\s+)?fn\s+confirm_close_ready\s*\(/);
  });
});

describe("resolveDesktopImageResponse Edge-Case Contract", () => {
  it("resolves Windows backslash and POSIX cache paths cleanly even when dataUrl is empty", async () => {
    const winPath = "C:\\Users\\Studio\\AppData\\Local\\com.darkknight.app\\cache\\thumbs\\p1.jpg";
    const winRes = await resolveDesktopImageResponse(
      {
        photoId: "p1",
        dataUrl: "",
        cachePath: winPath,
        width: 400,
        height: 267,
        mimeType: "image/jpeg",
      },
      (p) => `http://asset.localhost/${encodeURIComponent(p)}`
    );
    expect(winRes.dataUrl).toBe(`http://asset.localhost/${encodeURIComponent(winPath)}`);

    const posixPath = "/Users/studio/Library/Application Support/com.darkknight.app/cache/previews/p2.jpg";
    const posixRes = await resolveDesktopImageResponse(
      {
        photoId: "p2",
        dataUrl: "",
        cachePath: posixPath,
        width: 2048,
        height: 1365,
        mimeType: "image/jpeg",
      },
      (p) => `asset://localhost/${encodeURIComponent(p)}`
    );
    expect(posixRes.dataUrl).toBe(`asset://localhost/${encodeURIComponent(posixPath)}`);
  });

  it("handles empty dataUrl, whitespace cachePath, whitespace converter output, and converter exceptions safely", async () => {
    const emptyBoth = await resolveDesktopImageResponse({
      photoId: "p-empty",
      dataUrl: "   ",
      cachePath: "   \t\n ",
      width: 400,
      height: 300,
      mimeType: "image/jpeg",
    });
    expect(emptyBoth.dataUrl).toBe("");

    const blankConvert = await resolveDesktopImageResponse(
      {
        photoId: "p-blank-convert",
        dataUrl: "  data:image/jpeg;base64,QUJD  ",
        cachePath: "C:\\cache\\p3.jpg",
        width: 400,
        height: 300,
        mimeType: "image/jpeg",
      },
      () => "   "
    );
    expect(blankConvert.dataUrl).toBe("data:image/jpeg;base64,QUJD");

    const thrownWithFallback = await resolveDesktopImageResponse(
      {
        photoId: "p-throw-fb",
        dataUrl: "data:image/png;base64,iVBORw0KGgo=",
        cachePath: "C:\\cache\\p4.png",
        width: 400,
        height: 300,
        mimeType: "image/png",
      },
      () => {
        throw new Error("WebView2 convertFileSrc unavailable");
      }
    );
    expect(thrownWithFallback.dataUrl).toBe("data:image/png;base64,iVBORw0KGgo=");

    const thrownNoFallback = await resolveDesktopImageResponse(
      {
        photoId: "p-throw-empty",
        dataUrl: "",
        cachePath: "C:\\cache\\p5.jpg",
        width: 400,
        height: 300,
        mimeType: "image/jpeg",
      },
      () => {
        throw new Error("Bridge failed");
      }
    );
    expect(thrownNoFallback.dataUrl).toBe("");
  });
});

describe("SafeImage & Stale Tauri Asset Recovery Shield", () => {
  it("never leaves a broken <img> when http://asset.localhost/... fails and cascades asset:// thumb -> fallbackSrc -> placeholder", () => {
    const failedUrls: string[] = [];
    const { container } = render(
      React.createElement(SafeImage, {
        src: "http://asset.localhost/C%3A%5Ccache%5Cthumbs%5Cdeleted.jpg",
        fallbackSrc: "asset://localhost/cache/previews/deleted.jpg",
        alt: "stale desktop thumb",
        "data-testid": "desktop-safe-img",
        onError: (url: string) => failedUrls.push(url),
        renderFallback: () =>
          React.createElement("div", {
            "data-testid": "desktop-safe-placeholder",
            className: "photo-card-placeholder",
          }),
      })
    );

    const img1 = screen.getByTestId("desktop-safe-img") as HTMLImageElement;
    expect(img1.getAttribute("src")).toBe(
      "http://asset.localhost/C%3A%5Ccache%5Cthumbs%5Cdeleted.jpg"
    );

    fireEvent.error(img1);
    const img2 = screen.getByTestId("desktop-safe-img") as HTMLImageElement;
    expect(img2.getAttribute("src")).toBe("asset://localhost/cache/previews/deleted.jpg");

    fireEvent.error(img2);
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(screen.getByTestId("desktop-safe-placeholder")).toBeTruthy();
    expect(failedUrls).toEqual([
      "http://asset.localhost/C%3A%5Ccache%5Cthumbs%5Cdeleted.jpg",
      "asset://localhost/cache/previews/deleted.jpg",
    ]);
  });

  it("clears corrupt data:image/jpeg;base64,... payloads via onError so zero broken <img> remain", () => {
    const { container } = render(
      React.createElement(SafeImage, {
        src: "data:image/jpeg;base64,NOT_REAL_JPEG_BYTES!!!",
        alt: "corrupt jpeg",
        "data-testid": "corrupt-safe-img",
        renderFallback: () =>
          React.createElement("div", { "data-testid": "corrupt-placeholder" }, "Fallback"),
      })
    );

    const img = screen.getByTestId("corrupt-safe-img") as HTMLImageElement;
    expect(img.tagName).toBe("IMG");
    fireEvent.error(img);

    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(screen.getByTestId("corrupt-placeholder")).toBeTruthy();
  });

  it("evicts stale cached asset.localhost preview URL on Retry Preview so backend regenerates missing disk cache", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const baseBackend = createBrowserBackend({ storage: new MemoryStorage(), autoSeed: true });
    const seeded = await baseBackend.listPhotos();
    const target = seeded[0];

    const staleAssetUrl = "http://asset.localhost/C%3A%5Ccache%5Cpreviews%5Cdeleted_on_disk.jpg";
    const freshAssetUrl = "http://asset.localhost/C%3A%5Ccache%5Cpreviews%5Cregenerated.jpg";
    const fakeImg = { naturalWidth: 1200, naturalHeight: 800 } as HTMLImageElement;

    vi.spyOn(webglRenderer, "loadCachedPreviewImage").mockImplementation(async (url) => {
      if (url === staleAssetUrl) {
        throw new Error("404 Asset file deleted from disk cache");
      }
      return { img: fakeImg, sourceHistogram: null };
    });
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    let previewFetches = 0;
    const desktopLikeBackend: BackendService = {
      ...baseBackend,
      async getPhotoPreview(photoId: string) {
        if (photoId === target.id) {
          previewFetches += 1;
          return {
            photoId: target.id,
            dataUrl: freshAssetUrl,
            width: target.width,
            height: target.height,
            mimeType: "image/jpeg",
          };
        }
        return baseBackend.getPhotoPreview(photoId);
      },
    };

    const cache = createMediaCache();
    // Simulate a stale asset.localhost URL still sitting in RAM MediaCache after disk file deletion
    cache.setPreview(target.id, {
      photoId: target.id,
      dataUrl: staleAssetUrl,
      width: target.width,
      height: target.height,
      mimeType: "image/jpeg",
    });

    render(
      React.createElement(DarkKnightProvider, {
        backend: desktopLikeBackend,
        cache,
        children: React.createElement(DevelopView),
      })
    );

    // Initial load fails because staleAssetUrl 404s on disk -> error overlay appears
    const overlay = await screen.findByTestId("preview-error-overlay");
    expect(overlay.textContent).toContain("Source File Offline / Missing");

    // Clicking Retry Preview must evict stale preview from MediaCache and re-invoke backend
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Retry Preview/i }));
    });

    await waitFor(() => {
      expect(previewFetches).toBeGreaterThanOrEqual(1);
      expect(cache.getPreview(target.id)?.dataUrl).toBe(freshAssetUrl);
      expect(screen.queryByTestId("preview-error-overlay")).toBeNull();
    });
    consoleErrorSpy.mockRestore();
  });

  it("rejects empty/whitespace URLs cleanly in loadImageFromDataUrl", async () => {
    await expect(webglRenderer.loadImageFromDataUrl("")).rejects.toThrow(/empty/i);
    await expect(webglRenderer.loadImageFromDataUrl("   ")).rejects.toThrow(/empty/i);
  });
});
