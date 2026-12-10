import type { PhotoRecord } from "../types/darkknight";
import type { PipelineConfig, PipelineSourceConfig } from "../types/pipeline";
import type { BackendService } from "./backend/types";
import { applyDiscardMemoryToImportedPhotos } from "./discardMemory";
import { isSlowOrMeteredConnection } from "./driveFileMeta";
import {
  downloadDriveFileFast,
  formatDriveMd5ContentHash,
  listDriveImageFiles,
  sortDriveFilesChronologically,
  type DriveMediaFile,
} from "./googleDriveWebImport";
import {
  getValidGoogleAccessToken,
  invalidateGoogleAccessTokenInRam,
  signInWithGoogleWeb,
} from "./googleWebAuth";
import {
  getEffectiveMaxDriveCacheGb,
  getEffectiveWifiOnlyBackgroundSync,
  updatePipelineSourceSyncCursor,
} from "./pipelineConfig";
import {
  ensureAndroidMediaPermission,
  ensureRustGoogleSessionToken,
  getAndroidAuthStatus,
  getAndroidDeviceInfo,
  getAndroidNetworkState,
  hasAndroidAuthBridge,
  isAndroidNativeRuntime,
  scanAndroidGallery,
  startAndroidForegroundSync,
  startAndroidOAuthFlow,
  stopAndroidForegroundSync,
  updateAndroidForegroundSync,
} from "./androidNativeBridge";
import {
  listenDriveSyncProgress,
  syncGoogleDriveSource,
} from "./backend/tauriClient";
import { filterUnprocessedCloudItems, lookupProcessedPhoto } from "./processedLedger";
import { getMediaFormatRank, normalizeMediaStem } from "./rawPairDedupe";
import {
  beginSyncRun,
  finishSyncRun,
  getInFlightSyncPromise,
  setInFlightSyncPromise,
  updateSyncStatus,
} from "./syncStatusStore";

export interface PipelineSyncSummary {
  importedCount: number;
  skippedProcessedCount: number;
  upgradedToCr3Count: number;
  fastPreviewCount: number;
  triggeredDevicePicker: boolean;
  joinedExistingSync?: boolean;
  message: string;
}

const CONCURRENT_DRIVE_DOWNLOADS = 3;

/**
 * Single-flight unified pipeline sync across configured sources:
 * - Guaranteed at most ONE sync running at a time (concurrent triggers share the active run — zero duplicate work!).
 * - Queries live `backend.listPhotos()` (never stale React state) for exact dedupe by `sourceUid` + `fileName|fileSize`.
 * - Streams `.CR3` files via 3-way parallel 3 MB HTTP Range Smart Preview (off-thread Web Worker) and ingests
 *   each photo immediately into Swipe Review (~1-2s to first photo on slow travel Wi-Fi!).
 */
export async function syncPipelineSources(options: {
  config: PipelineConfig;
  isDesktop: boolean;
  backend: BackendService;
  existingPhotos?: readonly PhotoRecord[];
  importBrowserFiles: (files: File[]) => Promise<void>;
  refreshCatalog: () => Promise<void>;
  triggerDevicePicker: () => void;
  openGooglePhotosPicker?: () => void;
  onStatus?: (status: string) => void;
  allowInteractiveAuth?: boolean;
  reason?: "manual" | "background-wifi" | "startup";
}): Promise<PipelineSyncSummary> {
  const existing = getInFlightSyncPromise<PipelineSyncSummary>();
  if (existing) {
    const res = await existing;
    return { ...res, joinedExistingSync: true };
  }

  const runPromise = runPipelineSyncInternal(options).finally(() => {
    setInFlightSyncPromise(null);
  });
  setInFlightSyncPromise(runPromise);
  return runPromise;
}

async function runPipelineSyncInternal(options: {
  config: PipelineConfig;
  isDesktop: boolean;
  backend: BackendService;
  existingPhotos?: readonly PhotoRecord[];
  importBrowserFiles: (files: File[]) => Promise<void>;
  refreshCatalog: () => Promise<void>;
  triggerDevicePicker: () => void;
  openGooglePhotosPicker?: () => void;
  onStatus?: (status: string) => void;
  allowInteractiveAuth?: boolean;
  reason?: "manual" | "background-wifi" | "startup";
}): Promise<PipelineSyncSummary> {
  const {
    config,
    isDesktop,
    backend,
    refreshCatalog,
    triggerDevicePicker,
    openGooglePhotosPicker,
    onStatus,
    allowInteractiveAuth = true,
    reason = "manual",
  } = options;

  const enabled = config.sources.filter((s) => s.enabled);
  const label =
    enabled.find((s) => s.kind === "google_drive")?.driveFolderName?.trim() ||
    enabled[0]?.label ||
    "Sources";

  let importedCount = 0;
  let skippedProcessedCount = 0;
  let upgradedToCr3Count = 0;
  let fastPreviewCount = 0;
  let triggeredDevicePicker = false;

  const applyLedgerFlags = async (photos: readonly PhotoRecord[]) => {
    await applyDiscardMemoryToImportedPhotos(photos, backend);
    const deliveredIds = photos
      .filter(
        (p) =>
          p.flag === "none" &&
          lookupProcessedPhoto(p, p.sourceUid ?? null, p.contentHash ?? null)?.disposition === "delivered"
      )
      .map((p) => p.id);
    if (deliveredIds.length > 0) {
      await Promise.all(
        deliveredIds.map((id) =>
          backend.updatePhotoMetadata(id, { flag: "pick" }).catch(() => null)
        )
      );
    }
  };

  beginSyncRun(label);

  try {
    // Always fetch fresh catalog directly from backend so dedupe never reads stale React state!
    const liveCatalog = await backend.listPhotos().catch(() => options.existingPhotos ?? []);

    for (const src of enabled) {
      if (src.kind === "google_drive") {
        const res = await syncDriveSource({
          src,
          config,
          isDesktop,
          backend,
          liveCatalog,
          refreshCatalog,
          applyLedgerFlags,
          onStatus,
          allowInteractiveAuth,
          reason,
        });
        importedCount += res.imported;
        skippedProcessedCount += res.skipped;
        upgradedToCr3Count += res.upgraded;
        fastPreviewCount += res.fastPreviews;
      } else if (src.kind === "local_folder" && isDesktop && (src.localPath || isAndroidNativeRuntime())) {
        let targetDir = src.localPath?.trim() || "";
        if (!targetDir && isAndroidNativeRuntime()) {
          if (!allowInteractiveAuth && !getAndroidDeviceInfo()?.hasMediaReadPermission) {
            continue;
          }
          const permMsg = "Requesting Android Gallery access…";
          onStatus?.(permMsg);
          updateSyncStatus({ phase: "listing", message: permMsg });
          const perm = await ensureAndroidMediaPermission();
          if (!perm.granted) {
            throw new Error("Android photo permission denied — grant Photos access or use Pick Photos / .CR3");
          }
          const scanMsg = "Scanning Android Gallery & RAWs (DCIM)…";
          onStatus?.(scanMsg);
          updateSyncStatus({ phase: "listing", message: scanMsg });
          const scanned = await scanAndroidGallery({ maxItems: 500 });
          targetDir = scanned.importsDir;
        }
        if (targetDir) {
          const msg = isAndroidNativeRuntime()
            ? "Importing Android photos & RAWs…"
            : `Scanning ${targetDir}…`;
          onStatus?.(msg);
          updateSyncStatus({ phase: "listing", message: msg });
          const res = await backend.importFolder(targetDir);
          if (res.photos.length > 0) {
            await applyLedgerFlags(res.photos);
            await refreshCatalog();
          }
          importedCount += res.importedCount;
          skippedProcessedCount += res.skippedCount;
          updatePipelineSourceSyncCursor(src.id, new Date().toISOString());
        }
      } else if (src.kind === "google_photos" && allowInteractiveAuth && openGooglePhotosPicker) {
        openGooglePhotosPicker();
        triggeredDevicePicker = true;
      }
    }

    const hasAutoSource = enabled.some(
      (s) =>
        s.kind === "google_drive" ||
        (isDesktop &&
          s.kind === "local_folder" &&
          (Boolean(s.localPath) || isAndroidNativeRuntime()))
    );
    if (
      !triggeredDevicePicker &&
      !hasAutoSource &&
      enabled.some((s) => s.kind === "device_picker" || s.kind === "local_folder")
    ) {
      triggerDevicePicker();
      triggeredDevicePicker = true;
    }

    const parts: string[] = [];
    if (importedCount > 0) parts.push(`${importedCount} new`);
    if (fastPreviewCount > 0) parts.push(`${fastPreviewCount} fast .CR3`);
    else if (upgradedToCr3Count > 0) parts.push(`${upgradedToCr3Count} .CR3`);
    if (skippedProcessedCount > 0) parts.push(`${skippedProcessedCount} already synced`);

    const message =
      parts.length > 0
        ? `Synced: ${parts.join(" · ")}`
        : triggeredDevicePicker
          ? "Choose photos to pull into Review"
          : "All photos are up to date";

    finishSyncRun({
      imported: importedCount,
      skippedExisting: skippedProcessedCount,
      upgradedToCr3: upgradedToCr3Count,
      fastPreviewCount,
      message,
    });

    return {
      importedCount,
      skippedProcessedCount,
      upgradedToCr3Count,
      fastPreviewCount,
      triggeredDevicePicker,
      message,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    finishSyncRun({
      imported: importedCount,
      skippedExisting: skippedProcessedCount,
      upgradedToCr3: upgradedToCr3Count,
      fastPreviewCount,
      message: `Sync failed: ${errMsg}`,
      error: errMsg,
    });
    throw err;
  }
}

async function syncDriveSource(opts: {
  src: PipelineSourceConfig;
  config: PipelineConfig;
  isDesktop: boolean;
  backend: BackendService;
  liveCatalog: readonly PhotoRecord[];
  refreshCatalog: () => Promise<void>;
  applyLedgerFlags: (photos: readonly PhotoRecord[]) => Promise<void>;
  onStatus?: (status: string) => void;
  allowInteractiveAuth: boolean;
  reason: "manual" | "background-wifi" | "startup";
}): Promise<{ imported: number; skipped: number; upgraded: number; fastPreviews: number }> {
  const {
    src,
    config,
    isDesktop,
    backend,
    liveCatalog,
    refreshCatalog,
    applyLedgerFlags,
    onStatus,
    allowInteractiveAuth,
    reason,
  } = opts;

  // Android Native: Full-detail original RAW download from Google Drive via native Rust + Wi-Fi background sync
  if (isAndroidNativeRuntime()) {
    const wifiOnly = getEffectiveWifiOnlyBackgroundSync(config);
    const net = getAndroidNetworkState();
    if (!net.isOnline) {
      if (reason === "background-wifi" || !allowInteractiveAuth) {
        return { imported: 0, skipped: 0, upgraded: 0, fastPreviews: 0 };
      }
      throw new Error("Offline — connect to Wi-Fi to sync image.canon from Google Drive");
    }
    if (reason === "background-wifi" && wifiOnly && !net.isUnmeteredWifi) {
      return { imported: 0, skipped: 0, upgraded: 0, fastPreviews: 0 };
    }

    const folderName = src.driveFolderName?.trim() || "image.canon";
    const maxCacheBytes = getEffectiveMaxDriveCacheGb(config) * 1024 * 1024 * 1024;
    const pushToken = backend.setGoogleSessionToken
      ? (p: { accessToken: string; expiresInSec?: number }) => backend.setGoogleSessionToken!(p)
      : undefined;

    let accessToken = "";
    try {
      const authStatus = getAndroidAuthStatus();
      if (hasAndroidAuthBridge() && !authStatus?.connected) {
        if (!allowInteractiveAuth) {
          return { imported: 0, skipped: 0, upgraded: 0, fastPreviews: 0 };
        }
        onStatus?.("Signing in to Google Drive…");
        updateSyncStatus({ phase: "listing", sourceLabel: folderName, message: "Signing in to Google Drive…" });
        await startAndroidOAuthFlow();
      }
      accessToken = await ensureRustGoogleSessionToken(false, pushToken);
    } catch (err) {
      if (!allowInteractiveAuth) {
        return { imported: 0, skipped: 0, upgraded: 0, fastPreviews: 0 };
      }
      throw err;
    }

    const startMsg = `Checking ${folderName} on Google Drive…`;
    onStatus?.(startMsg);
    updateSyncStatus({ phase: "listing", sourceLabel: folderName, message: startMsg });
    startAndroidForegroundSync("DarkKnight Wi-Fi Sync", startMsg, 0, 0);

    let unlisten: (() => void) | null = null;
    try {
      unlisten = await listenDriveSyncProgress((ev) => {
        const filePart = ev.currentFileName ? `: ${ev.currentFileName}` : "";
        const detail =
          ev.total > 0
            ? `Downloading ${ev.current}/${ev.total}${filePart}`
            : `Scanning ${ev.folderName || folderName}…`;
        onStatus?.(detail);
        updateSyncStatus({
          phase: ev.total > 0 ? "downloading" : "listing",
          sourceLabel: ev.folderName || folderName,
          completed: ev.current,
          total: ev.total,
          imported: ev.importedCount,
          currentFileName: ev.currentFileName ?? null,
          message: detail,
        });
        updateAndroidForegroundSync("DarkKnight Wi-Fi Sync", detail, ev.current, ev.total);
      });

      const syncFn = backend.syncGoogleDriveSource ?? syncGoogleDriveSource;
      const res = await syncFn({
        folderName,
        accessToken,
        maxCacheBytes,
      });

      if (res.downloadedCount > 0 || res.importedPhotoIds.length > 0) {
        const refreshedCatalog = await backend.listPhotos().catch(() => []);
        if (res.importedPhotoIds.length > 0 && refreshedCatalog.length > 0) {
          const importedSet = new Set(res.importedPhotoIds);
          const importedRecords = refreshedCatalog.filter((p) => importedSet.has(p.id));
          if (importedRecords.length > 0) {
            await applyLedgerFlags(importedRecords);
          }
        }
        await refreshCatalog();
      }

      if (res.failedCount === 0) {
        updatePipelineSourceSyncCursor(src.id, new Date().toISOString(), folderName);
      }

      return {
        imported: res.downloadedCount,
        skipped: res.skippedDuplicateCount,
        upgraded: 0,
        fastPreviews: 0,
      };
    } finally {
      if (unlisten) {
        try {
          unlisten();
        } catch {
          // ignore
        }
      }
      stopAndroidForegroundSync();
    }
  }

  if (isDesktop && !isAndroidNativeRuntime()) {
    if (src.localPath) {
      const displayFolder = src.localPath;
      onStatus?.(`Syncing Vault folder ${displayFolder}…`);
      const res = await backend.importFolder(src.localPath);
      if (res.photos.length > 0) {
        await applyLedgerFlags(res.photos);
        await refreshCatalog();
      }
      updatePipelineSourceSyncCursor(src.id, new Date().toISOString());
      return { imported: res.importedCount, skipped: res.skippedCount, upgraded: 0, fastPreviews: 0 };
    }
    if (typeof backend.syncDriveVaultFolder === "function") {
      onStatus?.("Syncing Google Drive / image.canon Vault…");
      const res = await backend.syncDriveVaultFolder();
      if (res.photos.length > 0) {
        await applyLedgerFlags(res.photos);
        await refreshCatalog();
      }
      updatePipelineSourceSyncCursor(src.id, new Date().toISOString());
      return { imported: res.importedCount, skipped: res.skippedCount, upgraded: 0, fastPreviews: 0 };
    }
  }

  let token = getValidGoogleAccessToken();
  if (!token) {
    if (!allowInteractiveAuth) return { imported: 0, skipped: 0, upgraded: 0, fastPreviews: 0 };
    onStatus?.("Signing in to Google Drive…");
    updateSyncStatus({ phase: "listing", message: "Signing in to Google Drive…" });
    token = await signInWithGoogleWeb();
  }

  const folderName = src.driveFolderName?.trim() || "image.canon";
  const listMsg = `Checking Drive "${folderName}" for new photos…`;
  onStatus?.(listMsg);
  updateSyncStatus({ phase: "listing", sourceLabel: folderName, message: listMsg });

  let listed: Awaited<ReturnType<typeof listDriveImageFiles>>;
  try {
    listed = await listDriveImageFiles({
      accessToken: token,
      folderName,
      preferRaw: src.preferCr3,
      pageSize: 1000,
      modifiedAfterIso: src.lastSyncedAt ?? null,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/HTTP 401|unauthorized|expired/i.test(msg)) {
      invalidateGoogleAccessTokenInRam("Google session expired — tap Reconnect", token);
    }
    throw err;
  }

  if (folderName && listed.folderMatched === false) {
    throw new Error(`Drive folder "${folderName}" not found — check the folder name in Pipeline`);
  }

  // Pre-download dedupe 1: skip already-processed (skipped/delivered) items BEFORE downloading
  // (uses EXIF capturedTime + Drive md5Checksum so renamed copies & cross-day twins never re-download)
  const { fresh: unprocessed, skippedCount: ledgerSkipped } = filterUnprocessedCloudItems(
    listed.files,
    "gdrive"
  );

  // Pre-download dedupe 2: skip files already present in live catalog by sourceUid, contentHash (md5),
  // fileName|fileSize, or same-day RAW sibling when preferCr3 is active (zero wasted bandwidth!)
  const catalogUids = new Set(liveCatalog.map((p) => p.sourceUid).filter(Boolean));
  const catalogContentHashes = new Set(
    liveCatalog
      .map((p) => p.contentHash?.trim().toLowerCase())
      .filter((h): h is string => Boolean(h))
  );
  const catalogNameSizes = new Set(
    liveCatalog.map((p) => `${p.fileName.trim().toLowerCase()}|${Math.round(p.fileSize || 0)}`)
  );
  const catalogRawStemDays = new Set<string>();
  if (src.preferCr3) {
    for (const p of liveCatalog) {
      if (p.isVirtualCopy) continue;
      if (getMediaFormatRank(p.fileName) < 2) continue;
      const stem = normalizeMediaStem(p.fileName);
      const day = (p.capturedAt ?? "").trim().slice(0, 10);
      if (stem && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
        catalogRawStemDays.add(`${stem}|${day}`);
      }
    }
  }
  const fresh = unprocessed.filter((f) => {
    if (catalogUids.has(`gdrive:${f.id}`)) return false;
    const md5Hash = formatDriveMd5ContentHash(f.md5Checksum);
    if (md5Hash && catalogContentHashes.has(md5Hash)) return false;
    if (catalogNameSizes.has(`${f.name.trim().toLowerCase()}|${Math.round(f.size || 0)}`)) {
      return false;
    }
    if (src.preferCr3 && !f.isRaw && catalogRawStemDays.size > 0) {
      const stem = normalizeMediaStem(f.name);
      const day = (f.capturedTime ?? f.modifiedTime ?? f.createdTime ?? "").trim().slice(0, 10);
      if (stem && /^\d{4}-\d{2}-\d{2}$/.test(day) && catalogRawStemDays.has(`${stem}|${day}`)) {
        return false;
      }
    }
    return true;
  });
  const totalSkipped = ledgerSkipped + (unprocessed.length - fresh.length);

  if (fresh.length === 0) {
    return { imported: 0, skipped: totalSkipped, upgraded: listed.upgradedCount, fastPreviews: 0 };
  }

  // Strictly oldest-to-newest chronological pull so earlier photos arrive first while viewing!
  const orderedFresh = sortDriveFilesChronologically(fresh);
  // Continuously pull all new files in chronological order (pausing cleanly if Wi-Fi drops)
  const batch = orderedFresh;
  let completed = 0;
  let imported = 0;
  let failedCount = 0;
  let authExpired = false;
  let fastPreviews = 0;
  let maxSeenMs = 0;
  let cursorIdx = 0;
  let pausedForNetwork = false;
  let lastRefreshAt = 0;
  let needsFinalRefresh = false;

  // Ordered commit queue: parallel workers prefetch ahead for speed, while catalog ingest
  // commits strictly in chronological index order (0, 1, 2, ...) so cards never jump around!
  let nextCommitIdx = 0;
  const readySlots = new Map<
    number,
    { file: File; usedFastPreview: boolean; item: DriveMediaFile } | null
  >();
  let commitDrainPromise: Promise<void> = Promise.resolve();

  const maybeRefreshCatalog = async (forceNow = false) => {
    const now = Date.now();
    const refreshIntervalMs = imported <= 3 ? 350 : 900;
    if (forceNow || imported === 1 || now - lastRefreshAt >= refreshIntervalMs) {
      lastRefreshAt = now;
      needsFinalRefresh = false;
      await refreshCatalog();
    } else {
      needsFinalRefresh = true;
    }
  };

  const drainOrderedCommits = (): Promise<void> => {
    commitDrainPromise = commitDrainPromise.then(async () => {
      while (readySlots.has(nextCommitIdx)) {
        const slot = readySlots.get(nextCommitIdx) ?? null;
        readySlots.delete(nextCommitIdx);
        nextCommitIdx += 1;
        if (!slot) continue;
        try {
          const res = await backend.importBrowserFiles([slot.file]);
          if (res.importedCount > 0) {
            imported += res.importedCount;
            if (slot.usedFastPreview) fastPreviews += 1;
            await maybeRefreshCatalog(false);
          }
          const modMs = Date.parse(slot.item.modifiedTime ?? "");
          if (Number.isFinite(modMs) && modMs > maxSeenMs) maxSeenMs = modMs;
        } catch {
          failedCount += 1;
        }
        updateSyncStatus({
          completed,
          imported,
          fastPreviewCount: fastPreviews,
          message: `Pulled ${completed}/${batch.length} (${imported} new${totalSkipped > 0 ? ` · ${totalSkipped} skipped` : ""})`,
        });
      }
    });
    return commitDrainPromise;
  };

  updateSyncStatus({
    phase: "downloading",
    completed: 0,
    total: batch.length,
    skippedExisting: totalSkipped,
    upgradedToCr3: listed.upgradedCount,
    message: `Importing 0/${batch.length} from ${folderName}…`,
  });

  // 3-way parallel chronological prefetch + strict oldest-to-newest 1-by-1 catalog ingest
  const workerLoop = async () => {
    while (true) {
      const liveToken = getValidGoogleAccessToken();
      if (
        (typeof navigator !== "undefined" && navigator.onLine === false) ||
        (!allowInteractiveAuth && isSlowOrMeteredConnection()) ||
        !liveToken
      ) {
        pausedForNetwork = true;
        break;
      }
      const idx = cursorIdx++;
      if (idx >= batch.length) break;
      const item = batch[idx];
      updateSyncStatus({
        currentFileName: item.name,
        message: `Pulling ${completed + 1}/${batch.length}: ${item.name}`,
      });
      onStatus?.(`Pulling ${completed + 1}/${batch.length}: ${item.name}…`);
      try {
        const { file, usedFastPreview } = await downloadDriveFileFast(item, liveToken);
        readySlots.set(idx, { file, usedFastPreview, item });
      } catch (err) {
        failedCount += 1;
        readySlots.set(idx, null);
        const msg = err instanceof Error ? err.message : String(err);
        if (/HTTP 401|unauthorized/i.test(msg)) {
          authExpired = true;
          invalidateGoogleAccessTokenInRam("Google session expired — tap Reconnect", liveToken);
          pausedForNetwork = true;
          break;
        }
      } finally {
        completed += 1;
        updateSyncStatus({
          completed,
          imported,
          fastPreviewCount: fastPreviews,
          message: `Pulled ${completed}/${batch.length} (${imported} new${totalSkipped > 0 ? ` · ${totalSkipped} skipped` : ""})`,
        });
        await drainOrderedCommits();
      }
    }
  };

  const workerCount = Math.min(CONCURRENT_DRIVE_DOWNLOADS, batch.length);
  await Promise.all(Array.from({ length: workerCount }, () => workerLoop()));
  await drainOrderedCommits();
  if (needsFinalRefresh) await maybeRefreshCatalog(true);

  if (authExpired) {
    throw new Error("Google session expired — tap Reconnect");
  }
  if (imported === 0 && failedCount > 0) {
    throw new Error(`Couldn't download ${failedCount} photo${failedCount === 1 ? "" : "s"} — check Wi-Fi`);
  }

  // Advance cursor ONLY when all fresh files succeeded, nothing was paused, and listing wasn't truncated!
  if (!pausedForNetwork && failedCount === 0 && !listed.truncated && fresh.length <= batch.length && maxSeenMs > 0) {
    updatePipelineSourceSyncCursor(src.id, new Date(maxSeenMs - 60_000).toISOString(), folderName);
  }

  return {
    imported,
    skipped: totalSkipped,
    upgraded: listed.upgradedCount,
    fastPreviews,
  };
}
