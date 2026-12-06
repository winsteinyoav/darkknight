/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeHiDpiUploadMaxDim, MOBILE_MAX_UPLOAD_DIM, MAX_HIDPI_UPLOAD_DIM } from "../../engine/hidpi";
import { DecodedImageLruCache } from "../../engine/previewImageCache";
import { createMediaCache } from "../mediaCache";
import {
  canRegisterServiceWorker,
  getPwaInstallSnapshot,
  initPwaInstallListeners,
  resetPwaInstallStateForTests,
  triggerPwaInstall,
} from "../pwaInstall";

const originalUa = navigator.userAgent;

afterEach(() => {
  resetPwaInstallStateForTests();
  Object.defineProperty(navigator, "userAgent", {
    value: originalUa,
    configurable: true,
  });
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
});

describe("v0.64.0 PWA Installability & Service Worker Guards", () => {
  it("never registers Service Worker inside Tauri desktop or jsdom tests", () => {
    expect(canRegisterServiceWorker()).toBe(false);
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    expect(canRegisterServiceWorker()).toBe(false);
  });

  it("captures beforeinstallprompt on Chromium and transitions hidden after acceptance", async () => {
    initPwaInstallListeners();
    expect(getPwaInstallSnapshot().installMode).toBe("hidden");

    const promptMock = vi.fn().mockResolvedValue(undefined);
    const evt = new Event("beforeinstallprompt", { cancelable: true }) as Event & {
      prompt: () => Promise<void>;
      userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
    };
    evt.prompt = promptMock;
    evt.userChoice = Promise.resolve({ outcome: "accepted", platform: "web" });
    window.dispatchEvent(evt);

    expect(evt.defaultPrevented).toBe(true);
    expect(getPwaInstallSnapshot().installMode).toBe("native");
    expect(getPwaInstallSnapshot().isInstalled).toBe(false);

    const outcome = await triggerPwaInstall();
    expect(promptMock).toHaveBeenCalledTimes(1);
    expect(outcome).toBe("accepted");
    expect(getPwaInstallSnapshot().installMode).toBe("hidden");
    expect(getPwaInstallSnapshot().isInstalled).toBe(true);
  });

  it("marks isInstalled=true when launched in standalone display mode or on appinstalled event", () => {
    initPwaInstallListeners();
    expect(getPwaInstallSnapshot().isInstalled).toBe(false);

    window.dispatchEvent(new Event("appinstalled"));
    expect(getPwaInstallSnapshot().isInstalled).toBe(true);

    resetPwaInstallStateForTests();
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: q === "(display-mode: standalone)",
      media: q,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    try {
      initPwaInstallListeners();
      expect(getPwaInstallSnapshot().isStandalone).toBe(true);
      expect(getPwaInstallSnapshot().isInstalled).toBe(true);
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it("detects iPhone Safari and requests iOS Add-to-Home-Screen guide instead of native prompt", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      configurable: true,
    });
    initPwaInstallListeners();
    expect(getPwaInstallSnapshot().installMode).toBe("ios");
    expect(await triggerPwaInstall()).toBe("show-ios-guide");
  });

  it("hides PWA install completely when Tauri desktop runtime is present", () => {
    Object.defineProperty(navigator, "userAgent", {
      value:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15",
      configurable: true,
    });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    initPwaInstallListeners();
    expect(getPwaInstallSnapshot().installMode).toBe("hidden");
  });
});

describe("v0.64.0 iPhone Memory & WebGL2 Caps", () => {
  it("caps mobile WebGL2 upload dim to 2048px while preserving desktop 3200px", () => {
    expect(computeHiDpiUploadMaxDim(2, true)).toBe(MOBILE_MAX_UPLOAD_DIM);
    expect(computeHiDpiUploadMaxDim(3, true)).toBe(MOBILE_MAX_UPLOAD_DIM);
    expect(computeHiDpiUploadMaxDim(2, false)).toBe(MAX_HIDPI_UPLOAD_DIM);
  });

  it("sheds non-active previews and trims thumbnails cleanly for iOS backgrounding", () => {
    const cache = createMediaCache({ maxPreviews: 6, maxThumbnails: 20 });
    for (let i = 1; i <= 5; i++) {
      cache.setPreview(`p${i}`, {
        photoId: `p${i}`,
        dataUrl: `data:image/jpeg;base64,prev${i}`,
        width: 2000,
        height: 1333,
        mimeType: "image/jpeg",
      });
      cache.setThumbnail(`p${i}`, {
        photoId: `p${i}`,
        dataUrl: `data:image/jpeg;base64,thumb${i}`,
        width: 300,
        height: 200,
        mimeType: "image/jpeg",
      });
    }

    const res = cache.shedNonActive("p3", 2);
    expect(res.evictedPreviews).toBe(4);
    expect(cache.getPreview("p3")).toBeDefined();
    expect(cache.getPreview("p1")).toBeUndefined();
    expect(cache.getStats().thumbnailCount).toBeLessThanOrEqual(2);
    expect(cache.getThumbnail("p3")).toBeDefined();
  });

  it("prunes non-active decoded images from DecodedImageLruCache", () => {
    const lru = new DecodedImageLruCache(6);
    const dummyImg = document.createElement("img");
    lru.set("data:image/jpeg;base64,aaa", { img: dummyImg, sourceHistogram: null });
    lru.set("data:image/jpeg;base64,bbb", { img: dummyImg, sourceHistogram: null });
    lru.set("data:image/jpeg;base64,ccc", { img: dummyImg, sourceHistogram: null });

    const removed = lru.pruneKeeping("data:image/jpeg;base64,bbb");
    expect(removed).toBe(2);
    expect(lru.size).toBe(1);
    expect(lru.get("data:image/jpeg;base64,bbb")).toBeDefined();
  });
});

