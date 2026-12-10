import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureRustGoogleSessionToken,
  getAndroidAuthStatus,
  getAndroidFreshAccessToken,
  getAndroidNetworkState,
  importAndroidClientSecretJson,
  resetAndroidNativeBridgeCachesForTests,
  saveAndroidClientConfig,
  scheduleAndroidUnmeteredWifiSync,
  signOutAndroidAuth,
  startAndroidOAuthFlow,
} from "../androidNativeBridge";
import { runAndroidWifiBackgroundCycle, resetAndroidWifiBackgroundCycleForTests } from "../androidWifiBackgroundOrchestrator";
import {
  executeOutboxDelivery,
  getCloudUploadHoldReason,
} from "../outboxDelivery";
import {
  evaluatePipelineHealth,
  resetPipelineConfigForTests,
  savePipelineConfig,
} from "../pipelineConfig";
import { syncPipelineSources } from "../pipelineSync";
import {
  clearPendingAndroidDriveTrashForTests,
  executeSafePhotoTrash,
  flushPendingAndroidDriveTrash,
  getPendingAndroidDriveTrashIds,
  isDriveBackedPhoto,
} from "../trashExecution";
import { resetSyncStatusForTests } from "../syncStatusStore";
import type { BackendService } from "../backend/types";
import type { PhotoRecord } from "../../types/darkknight";
import type { OutboxItem, PipelineConfig } from "../../types/pipeline";
import { DEFAULT_EDIT_SETTINGS } from "../../types/editSchema";

function makePhoto(overrides: Partial<PhotoRecord> = {}): PhotoRecord {
  return {
    id: overrides.id ?? "photo-cr3-1",
    fileName: overrides.fileName ?? "IMG_1024.CR3",
    filePath:
      overrides.filePath ??
      "/data/user/0/com.darkknight.app/files/drive-sync/2026-12-10/IMG_1024.CR3",
    folderPath: overrides.folderPath ?? "/data/user/0/com.darkknight.app/files/drive-sync/2026-12-10",
    format: overrides.format ?? "CR3",
    fileSize: overrides.fileSize ?? 32_000_000,
    width: overrides.width ?? 6000,
    height: overrides.height ?? 4000,
    capturedAt: overrides.capturedAt ?? "2026-12-10T10:00:00Z",
    importedAt: overrides.importedAt ?? "2026-12-10T10:05:00Z",
    rating: overrides.rating ?? 0,
    flag: overrides.flag ?? "pick",
    colorLabel: overrides.colorLabel ?? "none",
    keywords: overrides.keywords ?? [],
    exif: overrides.exif ?? {
      cameraMake: "Canon",
      cameraModel: "Canon EOS R6m2",
      lens: "RF 50mm F1.8",
      iso: 200,
      aperture: 2.8,
      shutterSpeed: "1/500",
      focalLength: 50,
    },
    edits: overrides.edits ?? { ...DEFAULT_EDIT_SETTINGS },
    isVirtualCopy: overrides.isVirtualCopy ?? false,
    parentPhotoId: overrides.parentPhotoId ?? null,
    copyName: overrides.copyName ?? null,
    sourceUid: overrides.sourceUid ?? "gdrive:1AbCdEfGhIjKlMnOpQrStUvWx",
  };
}

function createAndroidMockHarness(initial?: {
  connected?: boolean;
  isOnline?: boolean;
  isUnmeteredWifi?: boolean;
}) {
  const state = {
    connected: initial?.connected ?? true,
    hasClientConfig: true,
    clientId: "99999.apps.googleusercontent.com",
    isOnline: initial?.isOnline ?? true,
    isUnmeteredWifi: initial?.isUnmeteredWifi ?? true,
  };

  window.DarkKnightAndroid = {
    getDeviceInfo: () =>
      JSON.stringify({
        platform: "android",
        sdkInt: 35,
        model: "Pixel 9",
        manufacturer: "Google",
        importsDir: "/data/user/0/com.darkknight.app/files/android-imports",
        exportsDir: "/data/user/0/com.darkknight.app/cache/android-exports",
        hasMediaReadPermission: true,
        hasFullMediaReadPermission: true,
        albumSubdir: "Pictures/DarkKnight",
      }),
    ensureMediaPermission: vi.fn(),
    scanDeviceGallery: vi.fn(),
    pickDevicePhotos: vi.fn(),
    pickDeviceFolder: vi.fn(),
    saveFileToGallery: vi.fn((callId, _src, displayName, _mime, albumSubdir) => {
      queueMicrotask(() =>
        window.__DK_ANDROID_RESOLVE__?.(
          callId,
          true,
          JSON.stringify({
            ok: true,
            contentUri: "content://media/external_primary/images/media/77",
            relativePath: `Pictures/${albumSubdir}`,
            displayName,
            bytesWritten: 9_500_000,
          })
        )
      );
    }),
    shareFileToSheet: vi.fn(),
    requestTrashPhotos: vi.fn(),
  };

  const authBridge = {
    getAuthStatus: vi.fn(() =>
      JSON.stringify({
        hasClientConfig: state.hasClientConfig,
        clientId: state.clientId,
        connected: state.connected,
        scopes: ["https://www.googleapis.com/auth/drive"],
        tokenStorage: "Android Keystore",
        expiresAtMs: state.connected ? Date.now() + 3600_000 : null,
      })
    ),
    saveClientConfig: vi.fn((cid: string, secret: string) => {
      state.clientId = cid;
      state.hasClientConfig = Boolean(cid);
      return JSON.stringify({
        ok: true,
        clientId: cid,
        hasClientSecret: Boolean(secret),
      });
    }),
    importClientSecretJson: vi.fn((jsonStr: string) => {
      const parsed = JSON.parse(jsonStr) as { installed?: { client_id?: string; client_secret?: string } };
      const cid = parsed.installed?.client_id ?? "";
      if (!cid) return JSON.stringify({ ok: false, error: "Missing client_id" });
      state.clientId = cid;
      state.hasClientConfig = true;
      return JSON.stringify({
        ok: true,
        clientId: cid,
        hasClientSecret: Boolean(parsed.installed?.client_secret),
        clientType: "installed",
      });
    }),
    startOAuthFlow: vi.fn((reqId: string, scopesCsv: string) => {
      state.connected = true;
      queueMicrotask(() =>
        window.__DK_ANDROID_AUTH_CB__?.(
          reqId,
          JSON.stringify({
            ok: true,
            connected: true,
            clientId: state.clientId,
            scopes: scopesCsv.split(","),
            expiresAtMs: Date.now() + 3600_000,
          })
        )
      );
    }),
    getFreshAccessToken: vi.fn((reqId: string) => {
      queueMicrotask(() =>
        window.__DK_ANDROID_AUTH_CB__?.(
          reqId,
          JSON.stringify(
            state.connected
              ? { ok: true, accessToken: "ya29.fresh-android-token", expiresInSec: 3500 }
              : { ok: false, error: "Not signed in" }
          )
        )
      );
    }),
    signOut: vi.fn(() => {
      state.connected = false;
      return JSON.stringify({ ok: true });
    }),
    clearAll: vi.fn(() => {
      state.connected = false;
      state.hasClientConfig = false;
      state.clientId = "";
      return JSON.stringify({ ok: true });
    }),
  };

  const wifiBridge = {
    getNetworkState: vi.fn(() =>
      JSON.stringify({
        isOnline: state.isOnline,
        isUnmeteredWifi: state.isUnmeteredWifi,
        isMetered: state.isOnline && !state.isUnmeteredWifi,
        transport: !state.isOnline ? "none" : state.isUnmeteredWifi ? "wifi" : "cellular",
        isCharging: false,
      })
    ),
    startForegroundSync: vi.fn(() => JSON.stringify({ ok: true, active: true })),
    updateForegroundSync: vi.fn(),
    stopForegroundSync: vi.fn(),
    scheduleUnmeteredWifiSync: vi.fn((enabled: boolean) =>
      JSON.stringify({ ok: true, scheduled: enabled })
    ),
  };

  window.DarkKnightAuth = authBridge;
  window.DarkKnightWifiSync = wifiBridge;

  return { state, authBridge, wifiBridge };
}

function makeMockBackend(overrides: Partial<BackendService> = {}): BackendService {
  return {
    isDesktopRuntime: () => true,
    importFolder: vi.fn(async () => ({ importedCount: 0, skippedCount: 0, photos: [] })),
    importBrowserFiles: vi.fn(async () => ({ importedCount: 0, skippedCount: 0, photos: [] })),
    listPhotos: vi.fn(async () => []),
    getPhotoThumbnail: vi.fn(),
    getPhotoPreview: vi.fn(),
    updatePhotoMetadata: vi.fn(),
    updatePhotoEdits: vi.fn(),
    resetPhotoEdits: vi.fn(),
    exportPhoto: vi.fn(),
    exportPhotoToTemp: vi.fn(async (photoId: string) => ({
      photoId,
      outputPath: `/data/user/0/com.darkknight.app/cache/android-exports/${photoId}.jpg`,
      width: 6000,
      height: 4000,
      fileSize: 9_500_000,
      format: "jpeg",
    })),
    deletePhotoFromCatalog: vi.fn(async () => true),
    pickImportFolder: vi.fn(async () => null),
    pickExportPath: vi.fn(async () => null),
    pickExportDirectory: vi.fn(async () => null),
    loadDemoGallery: vi.fn(async () => ({ importedCount: 0, skippedCount: 0, photos: [] })),
    listPresets: vi.fn(async () => []),
    createPreset: vi.fn(),
    deletePreset: vi.fn(async () => true),
    listSnapshots: vi.fn(async () => []),
    createSnapshot: vi.fn(),
    deleteSnapshot: vi.fn(async () => true),
    createVirtualCopy: vi.fn(),
    exportBatch: vi.fn(),
    listCollections: vi.fn(async () => []),
    createCollection: vi.fn(),
    deleteCollection: vi.fn(async () => true),
    addToCollection: vi.fn(),
    removeFromCollection: vi.fn(),
    listKeywords: vi.fn(async () => []),
    addKeywords: vi.fn(),
    removeKeyword: vi.fn(),
    listSmartCollections: vi.fn(async () => []),
    createSmartCollection: vi.fn(),
    deleteSmartCollection: vi.fn(async () => true),
    exportXmpSidecar: vi.fn(),
    importXmpSidecar: vi.fn(),
    listExportPresets: vi.fn(async () => []),
    createExportPreset: vi.fn(),
    deleteExportPreset: vi.fn(async () => true),
    enhancePhotoSuperRes: vi.fn(),
    syncPhotoEditsBatch: vi.fn(),
    backupCatalog: vi.fn(),
    restoreCatalog: vi.fn(),
    exportXmpSidecarsBatch: vi.fn(),
    updatePhotoIptcBatch: vi.fn(),
    scanCatalogDuplicatesAndIntegrity: vi.fn(),
    exportContactSheet: vi.fn(),
    shiftCaptureTimeBatch: vi.fn(),
    stackPhotos: vi.fn(),
    unstackPhotos: vi.fn(),
    autoStackByCaptureTime: vi.fn(),
    mergeHdrBracket: vi.fn(),
    setGoogleSessionToken: vi.fn(async () => {}),
    syncGoogleDriveSource: vi.fn(async ({ folderName }) => ({
      folderId: "fld_image_canon",
      folderName,
      subfoldersScanned: 2,
      remoteFilesSeen: 3,
      downloadedCount: 2,
      skippedDuplicateCount: 1,
      failedCount: 0,
      bytesDownloaded: 64_000_000,
      cacheBytesTotal: 128_000_000,
      importedPhotoIds: ["photo-cr3-1", "photo-cr3-2"],
      warnings: [],
    })),
    trashGoogleDrivePhotos: vi.fn(async ({ photoIds }) => ({
      requestedCount: photoIds.length,
      trashedCount: photoIds.length,
      trashedTwinCount: 0,
      failedCount: 0,
      freedBytes: 32_000_000 * photoIds.length,
      trashedPhotoIds: photoIds,
      failedPhotoIds: [],
      errors: [],
    })),
    evictDriveCache: vi.fn(async () => ({
      evictedFiles: 1,
      freedBytes: 32_000_000,
      remainingBytes: 0,
      remainingFiles: 0,
    })),
    publishPhotosToGooglePhotos: vi.fn(async ({ photoIds }: { photoIds: string[] }) => ({
      totalCount: photoIds.length,
      publishedCount: photoIds.length,
      skippedCount: 0,
      failedCount: 0,
      albumId: "alb_1",
      albumTitle: "DarkKnight",
      albumUrl: "https://photos.google.com/album/alb_1",
      items: photoIds.map((id: string) => ({
        photoId: id,
        fileName: "IMG_1024.CR3",
        ok: true,
        skipped: false,
        mediaItemId: `gp_${id}`,
        productUrl: `https://photos.google.com/photo/gp_${id}`,
        prevProductUrl: null,
        xmpWritten: false,
        error: null,
      })),
    })),
    ...overrides,
  } as unknown as BackendService;
}

describe("v0.86 Android Auth Vault, Unmetered Wi-Fi Download/Upload & Drive Trash Sync", () => {
  beforeEach(() => {
    delete window.DarkKnightAndroid;
    delete window.DarkKnightAuth;
    delete window.DarkKnightWifiSync;
    delete window.__DK_ANDROID_NETWORK__;
    document.documentElement.removeAttribute("data-android-native");
    resetAndroidNativeBridgeCachesForTests();
    resetPipelineConfigForTests();
    resetSyncStatusForTests();
    clearPendingAndroidDriveTrashForTests();
    resetAndroidWifiBackgroundCycleForTests();
  });

  afterEach(() => {
    delete window.DarkKnightAndroid;
    delete window.DarkKnightAuth;
    delete window.DarkKnightWifiSync;
    delete window.__DK_ANDROID_NETWORK__;
    document.documentElement.removeAttribute("data-android-native");
    resetAndroidNativeBridgeCachesForTests();
    resetPipelineConfigForTests();
    resetSyncStatusForTests();
    clearPendingAndroidDriveTrashForTests();
    resetAndroidWifiBackgroundCycleForTests();
  });

  it("wraps DarkKnightAuth client_secret.json import, OAuth flow, fresh token push to Rust, and signOut", async () => {
    const { authBridge } = createAndroidMockHarness({ connected: false });

    const imported = importAndroidClientSecretJson(
      JSON.stringify({
        installed: {
          client_id: "imported-client.apps.googleusercontent.com",
          client_secret: "sec-123",
        },
      })
    );
    expect(imported.ok).toBe(true);
    expect(imported.clientId).toBe("imported-client.apps.googleusercontent.com");
    expect(imported.hasClientSecret).toBe(true);
    expect(authBridge.importClientSecretJson).toHaveBeenCalledTimes(1);

    const saved = saveAndroidClientConfig("manual.apps.googleusercontent.com", "my-secret");
    expect(saved.ok).toBe(true);

    const flow = await startAndroidOAuthFlow();
    expect(flow.connected).toBe(true);
    expect(getAndroidAuthStatus()?.connected).toBe(true);

    const tokenRes = await getAndroidFreshAccessToken(false);
    expect(tokenRes.accessToken).toBe("ya29.fresh-android-token");

    const pushSpy = vi.fn(async () => {});
    const token = await ensureRustGoogleSessionToken(false, pushSpy);
    expect(token).toBe("ya29.fresh-android-token");
    expect(pushSpy).toHaveBeenCalledWith({
      accessToken: "ya29.fresh-android-token",
      expiresInSec: 3500,
    });

    expect(signOutAndroidAuth().ok).toBe(true);
    expect(getAndroidAuthStatus()?.connected).toBe(false);
  });

  it("evaluates Android image.canon Drive health using Google Auth + folder name (NOT Desktop Vault path)", () => {
    createAndroidMockHarness({ connected: false });

    const driveConfig = {
      id: "src-google-drive",
      kind: "google_drive" as const,
      enabled: true,
      label: "image.canon (Google Drive)",
      preferCr3: true,
      driveFolderName: "image.canon",
      localPath: null,
    };

    const disconnected = evaluatePipelineHealth({
      sources: [driveConfig],
      destination: {
        kind: "mobile_share",
        albumTitle: "DarkKnight",
        outputDir: null,
        format: "jpeg",
        quality: 98,
        writeXmpSidecar: false,
        autoDeliverOnApprove: true,
      },
      isDesktop: true,
      googleConnected: false,
      setupCompleted: true,
    });
    expect(disconnected.sourcesReady).toBe(false);

    const connected = evaluatePipelineHealth({
      sources: [driveConfig],
      destination: {
        kind: "mobile_share",
        albumTitle: "DarkKnight",
        outputDir: null,
        format: "jpeg",
        quality: 98,
        writeXmpSidecar: false,
        autoDeliverOnApprove: true,
      },
      isDesktop: true,
      googleConnected: true,
      setupCompleted: true,
    });
    expect(connected.sourcesReady).toBe(true);
    expect(connected.overallReady).toBe(true);
  });

  it("gates background Drive download on cellular when wifiOnlyBackgroundSync is ON, and runs full-detail RAW sync on unmetered Wi-Fi", async () => {
    const { state, wifiBridge } = createAndroidMockHarness({
      connected: true,
      isOnline: true,
      isUnmeteredWifi: false, // cellular
    });
    const backend = makeMockBackend();
    const refreshCatalog = vi.fn(async () => {});

    const cfg: PipelineConfig = {
      schemaVersion: 1,
      setupCompleted: true,
      sources: [
        {
          id: "src-google-drive",
          kind: "google_drive",
          enabled: true,
          label: "image.canon (Google Drive)",
          preferCr3: true,
          driveFolderName: "image.canon",
        },
      ],
      destination: {
        kind: "mobile_share",
        albumTitle: "DarkKnight",
        outputDir: null,
        format: "jpeg",
        quality: 98,
        writeXmpSidecar: false,
        autoDeliverOnApprove: true,
      },
      autoEnhanceOnIngest: true,
      wifiOnlyBackgroundSync: true,
      maxDriveCacheGb: 4,
    };
    savePipelineConfig(cfg);

    // 1. Background trigger on cellular -> skips cleanly without calling Rust Drive sync
    const cellularRes = await syncPipelineSources({
      config: cfg,
      isDesktop: true,
      backend,
      importBrowserFiles: async () => {},
      refreshCatalog,
      triggerDevicePicker: () => {},
      allowInteractiveAuth: false,
      reason: "background-wifi",
    });
    expect(cellularRes.importedCount).toBe(0);
    expect(backend.syncGoogleDriveSource).not.toHaveBeenCalled();

    // 2. Switch to unmetered Wi-Fi -> downloads full-detail RAWs with foreground notification + reloads catalog
    state.isUnmeteredWifi = true;
    const wifiRes = await syncPipelineSources({
      config: cfg,
      isDesktop: true,
      backend,
      importBrowserFiles: async () => {},
      refreshCatalog,
      triggerDevicePicker: () => {},
      allowInteractiveAuth: false,
      reason: "background-wifi",
    });
    expect(wifiRes.importedCount).toBe(2);
    expect(backend.setGoogleSessionToken).toHaveBeenCalledWith({
      accessToken: "ya29.fresh-android-token",
      expiresInSec: 3500,
    });
    expect(backend.syncGoogleDriveSource).toHaveBeenCalledWith({
      folderName: "image.canon",
      accessToken: "ya29.fresh-android-token",
      maxCacheBytes: 4 * 1024 * 1024 * 1024,
    });
    expect(wifiBridge.startForegroundSync).toHaveBeenCalled();
    expect(wifiBridge.stopForegroundSync).toHaveBeenCalled();
    expect(refreshCatalog).toHaveBeenCalled();
  });

  it("holds Google Photos cloud upload on cellular, runs on Wi-Fi, and NEVER gates offline Android Gallery export", async () => {
    const { state, wifiBridge } = createAndroidMockHarness({
      connected: true,
      isOnline: false, // completely offline!
      isUnmeteredWifi: false,
    });
    const photo = makePhoto();
    const backend = makeMockBackend();

    savePipelineConfig({
      schemaVersion: 1,
      setupCompleted: true,
      sources: [],
      destination: {
        kind: "mobile_share",
        albumTitle: "DarkKnight",
        outputDir: null,
        format: "jpeg",
        quality: 98,
        writeXmpSidecar: false,
        autoDeliverOnApprove: true,
      },
      autoEnhanceOnIngest: true,
      wifiOnlyBackgroundSync: true,
    });

    // Local Gallery export (`mobile_share`) NEVER held even when completely offline
    expect(getCloudUploadHoldReason("mobile_share", true, false)).toBeNull();
    const galleryUpdates: Array<Partial<OutboxItem>> = [];
    const baseItem: OutboxItem = {
      id: "outbox-1",
      photoId: photo.id,
      fileName: photo.fileName,
      destinationKind: "mobile_share",
      editHash: "abc",
      status: "queued",
      attempts: 0,
      lastError: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      deliveredAt: null,
      deliveryRunId: 1,
    };
    await executeOutboxDelivery(
      baseItem,
      { backend, getPhoto: () => photo, isDesktop: true },
      (_id, patch) => galleryUpdates.push(patch),
      () => true,
      () => "abc"
    );
    expect(galleryUpdates.some((u) => u.status === "delivered")).toBe(true);

    // Switch destination to Google Photos cloud upload
    savePipelineConfig({
      schemaVersion: 1,
      setupCompleted: true,
      sources: [],
      destination: {
        kind: "google_photos",
        albumTitle: "DarkKnight",
        outputDir: null,
        format: "ultraHdrJpeg",
        quality: 98,
        writeXmpSidecar: false,
        autoDeliverOnApprove: true,
      },
      autoEnhanceOnIngest: true,
      wifiOnlyBackgroundSync: true,
    });

    // Offline -> held as "offline"
    expect(getCloudUploadHoldReason("google_photos", true, false)).toBe("offline");

    // Cellular -> held as "metered" ("Waiting for Wi-Fi") unless manually forced
    state.isOnline = true;
    state.isUnmeteredWifi = false;
    expect(getCloudUploadHoldReason("google_photos", true, false)).toBe("metered");
    expect(getCloudUploadHoldReason("google_photos", true, true)).toBeNull();

    // Unmetered Wi-Fi -> allowed & wraps upload in Foreground Sync + fresh Rust token
    state.isUnmeteredWifi = true;
    expect(getCloudUploadHoldReason("google_photos", true, false)).toBeNull();
    const cloudUpdates: Array<Partial<OutboxItem>> = [];
    await executeOutboxDelivery(
      { ...baseItem, destinationKind: "google_photos" },
      { backend, getPhoto: () => photo, isDesktop: true },
      (_id, patch) => cloudUpdates.push(patch),
      () => true,
      () => "abc"
    );
    expect(backend.setGoogleSessionToken).toHaveBeenCalled();
    expect(backend.publishPhotosToGooglePhotos).toHaveBeenCalledTimes(1);
    expect(wifiBridge.startForegroundSync).toHaveBeenCalled();
    expect(wifiBridge.stopForegroundSync).toHaveBeenCalled();
    expect(cloudUpdates.some((u) => u.status === "delivered")).toBe(true);
  });

  it("queues Drive Trash offline/cellular in dk_pending_drive_trash_v1 and flushes + evicts cache when Wi-Fi reconnects", async () => {
    const { state, wifiBridge } = createAndroidMockHarness({
      connected: true,
      isOnline: false,
      isUnmeteredWifi: false,
    });
    const backend = makeMockBackend();
    const refreshCatalog = vi.fn(async () => {});
    const drivePhoto = makePhoto({
      id: "drv-photo-99",
      filePath: "/data/user/0/com.darkknight.app/files/drive-sync/2026-12-10/IMG_99.CR3",
      sourceUid: "gdrive:99AbCdEfGhIjKlMnOpQr",
      flag: "reject",
    });

    expect(isDriveBackedPhoto(drivePhoto)).toBe(true);
    expect(
      isDriveBackedPhoto({
        sourceUid: null,
        filePath: "/data/user/0/com.darkknight.app/files/drive-sync/IMG_01.CR3",
      })
    ).toBe(true);

    // Offline delete -> queues in dk_pending_drive_trash_v1 cleanly
    const queuedOutcome = await executeSafePhotoTrash({
      photos: [drivePhoto],
      backend,
      refreshCatalog,
    });
    expect(queuedOutcome.ok).toBe(true);
    if (queuedOutcome.ok) {
      expect(queuedOutcome.queuedDriveTrashCount).toBe(1);
      expect(queuedOutcome.statusMessage).toBe("Queued for Drive Trash on Wi-Fi");
    }
    expect(getPendingAndroidDriveTrashIds()).toEqual(["drv-photo-99"]);
    expect(backend.trashGoogleDrivePhotos).not.toHaveBeenCalled();

    // Still on cellular -> background flush waits for Wi-Fi
    state.isOnline = true;
    state.isUnmeteredWifi = false;
    const stillWaiting = await flushPendingAndroidDriveTrash({
      backend,
      refreshCatalog,
      force: false,
    });
    expect(stillWaiting.waitingForWifi).toBe(true);
    expect(getPendingAndroidDriveTrashIds()).toEqual(["drv-photo-99"]);

    // Reconnect to unmetered Wi-Fi -> background Wi-Fi cycle flushes Drive Trash, evicts cache, and pulls new Drive RAWs!
    state.isUnmeteredWifi = true;
    savePipelineConfig({
      schemaVersion: 1,
      setupCompleted: true,
      sources: [
        {
          id: "src-google-drive",
          kind: "google_drive",
          enabled: true,
          label: "image.canon (Google Drive)",
          preferCr3: true,
          driveFolderName: "image.canon",
        },
      ],
      destination: {
        kind: "mobile_share",
        albumTitle: "DarkKnight",
        outputDir: null,
        format: "jpeg",
        quality: 98,
        writeXmpSidecar: false,
        autoDeliverOnApprove: true,
      },
      autoEnhanceOnIngest: true,
      wifiOnlyBackgroundSync: true,
      maxDriveCacheGb: 4,
    });

    const [cycle1, cycle2] = await Promise.all([
      runAndroidWifiBackgroundCycle({ backend, refreshCatalog, reason: "job-scheduler" }),
      runAndroidWifiBackgroundCycle({ backend, refreshCatalog, reason: "duplicate-trigger" }),
    ]);

    expect(cycle1.ran).toBe(true);
    expect(cycle2.joinedExisting).toBe(true);
    expect(cycle1.trashedDriveCount).toBe(1);
    expect(cycle1.importedDriveCount).toBe(2);
    expect(getPendingAndroidDriveTrashIds()).toEqual([]);
    expect(backend.trashGoogleDrivePhotos).toHaveBeenCalledTimes(1);
    expect(backend.evictDriveCache).toHaveBeenCalledTimes(1);
    expect(backend.syncGoogleDriveSource).toHaveBeenCalledTimes(1);
    expect(wifiBridge.stopForegroundSync).toHaveBeenCalled();

    // Schedule helper passes enabled + interval cleanly
    const sched = scheduleAndroidUnmeteredWifiSync(true, 30);
    expect(sched).toEqual({ ok: true, scheduled: true });
    expect(getAndroidNetworkState().isUnmeteredWifi).toBe(true);
  });
});
