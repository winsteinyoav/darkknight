import type { PhotoRecord } from "../types/darkknight";
import type { PipelineConfig, PipelineSourceConfig } from "../types/pipeline";
import type { BackendService } from "./backend/types";
import { applyDiscardMemoryToImportedPhotos } from "./discardMemory";
import {
  downloadDriveFileAsFile,
  listDriveImageFiles,
} from "./googleDriveWebImport";
import { getValidGoogleAccessToken, signInWithGoogleWeb } from "./googleWebAuth";
import { updatePipelineSourceSyncCursor } from "./pipelineConfig";
import { filterUnprocessedCloudItems, lookupProcessedPhoto } from "./processedLedger";

export interface PipelineSyncSummary {
  importedCount: number;
  skippedProcessedCount: number;
  upgradedToCr3Count: number;
  triggeredDevicePicker: boolean;
  message: string;
}

/**
 * Runs a unified pipeline sync across configured sources (`.CR3` preferred, pre-download
 * Processed Ledger + in-catalog dedupe so untriaged or already-processed 30 MB RAWs are
 * never re-downloaded, overlap-safe `modifiedTime` cursor on Google Drive).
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
}): Promise<PipelineSyncSummary> {
  const {
    config,
    isDesktop,
    backend,
    existingPhotos = [],
    importBrowserFiles,
    refreshCatalog,
    triggerDevicePicker,
    openGooglePhotosPicker,
    onStatus,
    allowInteractiveAuth = true,
  } = options;

  const enabled = config.sources.filter((s) => s.enabled);
  let importedCount = 0;
  let skippedProcessedCount = 0;
  let upgradedToCr3Count = 0;
  let triggeredDevicePicker = false;

  const applyLedgerFlags = async (photos: readonly PhotoRecord[]) => {
    await applyDiscardMemoryToImportedPhotos(photos, backend);
    const deliveredIds = photos
      .filter((p) => p.flag === "none" && lookupProcessedPhoto(p)?.disposition === "delivered")
      .map((p) => p.id);
    if (deliveredIds.length > 0) {
      await Promise.all(
        deliveredIds.map((id) =>
          backend.updatePhotoMetadata(id, { flag: "pick" }).catch(() => null)
        )
      );
    }
  };

  for (const src of enabled) {
    if (src.kind === "google_drive") {
      const res = await syncDriveSource(
        src,
        isDesktop,
        backend,
        existingPhotos,
        importBrowserFiles,
        refreshCatalog,
        applyLedgerFlags,
        onStatus,
        allowInteractiveAuth
      );
      importedCount += res.imported;
      skippedProcessedCount += res.skipped;
      upgradedToCr3Count += res.upgraded;
    } else if (src.kind === "local_folder" && isDesktop && src.localPath) {
      onStatus?.(`Scanning ${src.localPath}…`);
      const res = await backend.importFolder(src.localPath);
      if (res.photos.length > 0) {
        await applyLedgerFlags(res.photos);
        await refreshCatalog();
      }
      importedCount += res.importedCount;
      updatePipelineSourceSyncCursor(src.id, new Date().toISOString());
    } else if (src.kind === "google_photos" && allowInteractiveAuth && openGooglePhotosPicker) {
      openGooglePhotosPicker();
      triggeredDevicePicker = true;
    }
  }

  const hasAutoSource = enabled.some(
    (s) => s.kind === "google_drive" || (isDesktop && s.kind === "local_folder" && Boolean(s.localPath))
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
  if (upgradedToCr3Count > 0) parts.push(`${upgradedToCr3Count} .CR3`);
  if (skippedProcessedCount > 0) parts.push(`${skippedProcessedCount} already triaged`);

  return {
    importedCount,
    skippedProcessedCount,
    upgradedToCr3Count,
    triggeredDevicePicker,
    message:
      parts.length > 0
        ? `Synced: ${parts.join(" · ")}`
        : triggeredDevicePicker
          ? "Choose photos to pull into Review"
          : "All sources are up to date",
  };
}

async function syncDriveSource(
  src: PipelineSourceConfig,
  isDesktop: boolean,
  backend: BackendService,
  existingPhotos: readonly PhotoRecord[],
  importBrowserFiles: (files: File[]) => Promise<void>,
  refreshCatalog: () => Promise<void>,
  applyLedgerFlags: (photos: readonly PhotoRecord[]) => Promise<void>,
  onStatus?: (status: string) => void,
  allowInteractiveAuth = true
): Promise<{ imported: number; skipped: number; upgraded: number }> {
  if (isDesktop) {
    if (src.localPath) {
      onStatus?.(`Syncing Vault folder ${src.localPath}…`);
      const res = await backend.importFolder(src.localPath);
      if (res.photos.length > 0) {
        await applyLedgerFlags(res.photos);
        await refreshCatalog();
      }
      updatePipelineSourceSyncCursor(src.id, new Date().toISOString());
      return { imported: res.importedCount, skipped: res.skippedCount, upgraded: 0 };
    }
    if (typeof backend.syncDriveVaultFolder === "function") {
      onStatus?.("Syncing Google Drive / image.canon Vault…");
      const res = await backend.syncDriveVaultFolder();
      if (res.photos.length > 0) {
        await applyLedgerFlags(res.photos);
        await refreshCatalog();
      }
      updatePipelineSourceSyncCursor(src.id, new Date().toISOString());
      return { imported: res.importedCount, skipped: res.skippedCount, upgraded: 0 };
    }
  }

  let token = getValidGoogleAccessToken();
  if (!token) {
    if (!allowInteractiveAuth) return { imported: 0, skipped: 0, upgraded: 0 };
    onStatus?.("Signing in to Google Drive…");
    token = await signInWithGoogleWeb();
  }

  const folderName = src.driveFolderName?.trim() || "image.canon";
  onStatus?.(`Checking Drive "${folderName}" for new .CR3 photos…`);
  const listed = await listDriveImageFiles({
    accessToken: token,
    folderName,
    preferRaw: src.preferCr3,
    pageSize: 100,
    modifiedAfterIso: src.lastSyncedAt ?? null,
  });

  // Pre-download filter 1: skip already-processed (skipped/delivered) items BEFORE fetching 30 MB RAWs
  const { fresh: unprocessed, skippedCount } = filterUnprocessedCloudItems(listed.files, "gdrive");

  // Pre-download filter 2: skip files already sitting untriaged in Review catalog (prevents infinite 600MB loop!)
  const catalogNameSizes = new Set(
    existingPhotos.map((p) => `${p.fileName.trim().toLowerCase()}|${Math.round(p.fileSize || 0)}`)
  );
  const fresh = unprocessed.filter(
    (f) => !catalogNameSizes.has(`${f.name.trim().toLowerCase()}|${Math.round(f.size || 0)}`)
  );

  const batch = fresh.slice(0, 20);
  const downloaded: File[] = [];
  let maxSeenMs = 0;
  for (let i = 0; i < batch.length; i += 1) {
    onStatus?.(`Pulling ${i + 1}/${batch.length}: ${batch[i].name}…`);
    const file = await downloadDriveFileAsFile(batch[i], token);
    downloaded.push(file);
    const modMs = Date.parse(batch[i].modifiedTime ?? "");
    if (Number.isFinite(modMs) && modMs > maxSeenMs) maxSeenMs = modMs;
  }
  if (downloaded.length > 0) {
    await importBrowserFiles(downloaded);
  }
  // Advance cursor using max server modifiedTime minus 60s overlap buffer (never client wall clock!)
  if (fresh.length <= batch.length && maxSeenMs > 0) {
    const safeCursor = new Date(maxSeenMs - 60_000).toISOString();
    updatePipelineSourceSyncCursor(src.id, safeCursor);
  }
  return {
    imported: downloaded.length,
    skipped: skippedCount + (unprocessed.length - fresh.length),
    upgraded: listed.upgradedCount,
  };
}
