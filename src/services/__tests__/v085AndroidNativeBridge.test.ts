import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureAndroidMediaPermission,
  getAndroidDeviceInfo,
  getFriendlyAndroidPathLabel,
  isAndroidNativeRuntime,
  pickAndroidFolder,
  pickAndroidPhotos,
  registerAndroidBackHandler,
  requestTrashAndroidPhotos,
  saveFileToAndroidGallery,
  scanAndroidGallery,
  shareFileViaAndroidSheet,
} from "../androidNativeBridge";
import { defaultDestinationForPlatform, evaluatePipelineHealth } from "../pipelineConfig";
import { getOsTrashName } from "../trashExecution";
import { normalizeEditSettings } from "../../types/editSchema";

function installMockAndroidBridge() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const raw = {
    getDeviceInfo: vi.fn(() =>
      JSON.stringify({
        platform: "android",
        sdkInt: 36,
        model: "sdk_gphone64_x86_64",
        manufacturer: "Google",
        importsDir: "/data/user/0/com.darkknight.app/files/android-imports",
        exportsDir: "/data/user/0/com.darkknight.app/cache/android-exports",
        hasMediaReadPermission: true,
        hasFullMediaReadPermission: true,
        albumSubdir: "Pictures/DarkKnight",
      })
    ),
    ensureMediaPermission: vi.fn((callId: string) => {
      calls.push({ method: "ensureMediaPermission", args: [callId] });
      queueMicrotask(() =>
        window.__DK_ANDROID_RESOLVE__?.(
          callId,
          true,
          JSON.stringify({ granted: true, partial: false })
        )
      );
    }),
    scanDeviceGallery: vi.fn((callId: string, optionsJson: string) => {
      calls.push({ method: "scanDeviceGallery", args: [callId, optionsJson] });
      queueMicrotask(() =>
        window.__DK_ANDROID_RESOLVE__?.(
          callId,
          true,
          JSON.stringify({
            importsDir: "/data/user/0/com.darkknight.app/files/android-imports",
            stagedCount: 3,
            skippedCount: 0,
            totalFound: 3,
            paths: [
              "/data/user/0/com.darkknight.app/files/android-imports/ms_1_IMG_0001.CR3",
              "/data/user/0/com.darkknight.app/files/android-imports/ms_2_IMG_0002.jpg",
              "/data/user/0/com.darkknight.app/files/android-imports/ms_3_IMG_0003.jpg",
            ],
          })
        )
      );
    }),
    pickDevicePhotos: vi.fn((callId: string) => {
      calls.push({ method: "pickDevicePhotos", args: [callId] });
      queueMicrotask(() =>
        window.__DK_ANDROID_RESOLVE__?.(
          callId,
          true,
          JSON.stringify({
            importsDir: "/data/user/0/com.darkknight.app/files/android-imports",
            stagedCount: 1,
            cancelled: false,
            paths: ["/data/user/0/com.darkknight.app/files/android-imports/pick_abc_shot.CR3"],
          })
        )
      );
    }),
    pickDeviceFolder: vi.fn((callId: string) => {
      calls.push({ method: "pickDeviceFolder", args: [callId] });
      queueMicrotask(() =>
        window.__DK_ANDROID_RESOLVE__?.(
          callId,
          true,
          JSON.stringify({
            importsDir: "/data/user/0/com.darkknight.app/files/android-imports/tree_sd",
            folderName: "DCIM/100CANON",
            stagedCount: 12,
            cancelled: false,
            paths: [],
          })
        )
      );
    }),
    saveFileToGallery: vi.fn(
      (
        callId: string,
        srcPath: string,
        displayName: string,
        mimeType: string,
        albumSubdir: string
      ) => {
        calls.push({
          method: "saveFileToGallery",
          args: [srcPath, displayName, mimeType, albumSubdir],
        });
        queueMicrotask(() =>
          window.__DK_ANDROID_RESOLVE__?.(
            callId,
            true,
            JSON.stringify({
              ok: true,
              contentUri: "content://media/external_primary/images/media/42",
              relativePath: `Pictures/${albumSubdir}`,
              displayName,
              bytesWritten: 18_432_000,
            })
          )
        );
      }
    ),
    shareFileToSheet: vi.fn(
      (callId: string, srcPath: string, displayName: string, mimeType: string) => {
        calls.push({
          method: "shareFileToSheet",
          args: [srcPath, displayName, mimeType],
        });
        queueMicrotask(() =>
          window.__DK_ANDROID_RESOLVE__?.(
            callId,
            true,
            JSON.stringify({
              ok: true,
              contentUri: "content://com.darkknight.app.fileprovider/my_cache_images/shared-exports/" + displayName,
              displayName,
            })
          )
        );
      }
    ),
    requestTrashPhotos: vi.fn((callId: string, stagedPathsJson: string) => {
      calls.push({ method: "requestTrashPhotos", args: [stagedPathsJson] });
      const paths = JSON.parse(stagedPathsJson) as string[];
      queueMicrotask(() =>
        window.__DK_ANDROID_RESOLVE__?.(
          callId,
          true,
          JSON.stringify({
            ok: true,
            cancelled: false,
            trashedPaths: paths,
            failedPaths: [],
          })
        )
      );
    }),
  };
  window.DarkKnightAndroid = raw;
  return { raw, calls };
}

describe("v0.85 Android Native Bridge & Local-First Pipeline", () => {
  beforeEach(() => {
    delete window.DarkKnightAndroid;
    delete window.__DK_ANDROID_ON_BACK__;
    document.documentElement.removeAttribute("data-android-native");
  });

  afterEach(() => {
    delete window.DarkKnightAndroid;
    delete window.__DK_ANDROID_ON_BACK__;
    document.documentElement.removeAttribute("data-android-native");
  });

  it("detects Android Native runtime cleanly and stays false on desktop/browser", () => {
    expect(isAndroidNativeRuntime()).toBe(false);
    expect(getAndroidDeviceInfo()).toBeNull();

    installMockAndroidBridge();
    expect(isAndroidNativeRuntime()).toBe(true);
    const info = getAndroidDeviceInfo();
    expect(info?.platform).toBe("android");
    expect(info?.albumSubdir).toBe("Pictures/DarkKnight");
  });

  it("resolves MediaStore permission, Gallery scan, SAF pickers, unlimited Gallery save, and native Trash", async () => {
    const { calls } = installMockAndroidBridge();

    const perm = await ensureAndroidMediaPermission();
    expect(perm.granted).toBe(true);

    const scan = await scanAndroidGallery({ maxItems: 250 });
    expect(scan.stagedCount).toBe(3);
    expect(scan.paths[0]).toContain("IMG_0001.CR3");

    const picked = await pickAndroidPhotos();
    expect(picked.cancelled).toBe(false);
    expect(picked.stagedCount).toBe(1);

    const folder = await pickAndroidFolder();
    expect(folder.folderName).toBe("DCIM/100CANON");
    expect(folder.stagedCount).toBe(12);

    const saved = await saveFileToAndroidGallery({
      srcPath: "/data/user/0/com.darkknight.app/files/cache/android-exports/out.jpg",
      displayName: "IMG_0001_edited.jpg",
      mimeType: "image/jpeg",
      albumSubdir: "DarkKnight",
    });
    expect(saved.ok).toBe(true);
    expect(saved.relativePath).toBe("Pictures/DarkKnight");
    expect(saved.bytesWritten).toBe(18_432_000);

    const trashed = await requestTrashAndroidPhotos([
      "/data/user/0/com.darkknight.app/files/android-imports/ms_2_IMG_0002.jpg",
    ]);
    expect(trashed.ok).toBe(true);
    expect(trashed.cancelled).toBe(false);
    expect(trashed.trashedPaths).toHaveLength(1);

    const shared = await shareFileViaAndroidSheet({
      srcPath: "/data/user/0/com.darkknight.app/cache/android-exports/out.jpg",
      displayName: "IMG_0001_edited.jpg",
      mimeType: "image/jpeg",
    });
    expect(shared.ok).toBe(true);
    expect(shared.contentUri).toContain("com.darkknight.app.fileprovider");
    expect(shared.displayName).toBe("IMG_0001_edited.jpg");

    expect(calls.map((c) => c.method)).toContain("saveFileToGallery");
    expect(calls.map((c) => c.method)).toContain("shareFileToSheet");

    expect(getFriendlyAndroidPathLabel(folder.importsDir)).toBe("Android Gallery · DCIM/100CANON");
    expect(
      getFriendlyAndroidPathLabel("/data/user/0/com.darkknight.app/files/android-imports/tree_other")
    ).not.toContain("/data/user/");
    expect(getOsTrashName()).toBe("Android Trash");
  });

  it("P0-1 regression: treats Rust [0,0,0] inactive TCA & vignette polynomial sentinels as undefined (never 0.95 chromatic shift)", () => {
    const normalized = normalizeEditSettings({
      lensTcaRed: [0, 0, 0],
      lensTcaBlue: [0, 0, 0],
      lensVignettePoly: [0, 0, 0],
    });
    expect(normalized.lensTcaRed).toBeUndefined();
    expect(normalized.lensTcaBlue).toBeUndefined();
    expect(normalized.lensVignettePoly).toBeUndefined();

    // Identity [1, 0, 0] is also treated as inactive/undefined
    const identity = normalizeEditSettings({
      lensTcaRed: [1, 0, 0],
      lensTcaBlue: [1, 0, 0],
    });
    expect(identity.lensTcaRed).toBeUndefined();
    expect(identity.lensTcaBlue).toBeUndefined();

    // Real calibrated Lensfun polynomials are preserved and clamped
    const calibrated = normalizeEditSettings({
      lensTcaRed: [1.004, 0.002, 0],
      lensTcaBlue: [0.996, -0.001, 0.001],
      lensVignettePoly: [-0.4, 0.1, 0],
    });
    expect(calibrated.lensTcaRed).toEqual([1.004, 0.002, 0]);
    expect(calibrated.lensTcaBlue).toEqual([0.996, -0.001, 0.001]);
    expect(calibrated.lensVignettePoly).toEqual([-0.4, 0.1, 0]);
  });

  it("wires Android Back button handler cleanly and restores on cleanup", () => {
    let inDevelop = true;
    const unregister = registerAndroidBackHandler(() => {
      if (inDevelop) {
        inDevelop = false;
        return true;
      }
      return false;
    });

    expect(window.__DK_ANDROID_ON_BACK__?.()).toBe("consumed");
    expect(inDevelop).toBe(false);
    expect(window.__DK_ANDROID_ON_BACK__?.()).toBe("exit");

    unregister();
    expect(window.__DK_ANDROID_ON_BACK__).toBeUndefined();
  });

  it("defaults to Android-Local Gallery output and ready local source when Android Native bridge is active", () => {
    installMockAndroidBridge();
    const dest = defaultDestinationForPlatform(true);
    expect(dest.kind).toBe("mobile_share");
    expect(dest.albumTitle).toBe("DarkKnight");
    expect(dest.quality).toBe(98);

    const health = evaluatePipelineHealth({
      sources: [
        {
          id: "src-local-folder",
          kind: "local_folder",
          enabled: true,
          label: "Android Gallery & RAWs",
          preferCr3: true,
          localPath: null,
        },
      ],
      destination: dest,
      isDesktop: true,
      googleConnected: false,
      setupCompleted: true,
      isSandbox: false,
    });
    expect(health.sourcesReady).toBe(true);
    expect(health.destinationReady).toBe(true);
    expect(health.overallReady).toBe(true);
  });
});
