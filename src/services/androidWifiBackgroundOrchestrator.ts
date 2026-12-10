import type { PhotoRecord } from "../types/darkknight";
import type { PipelineConfig } from "../types/pipeline";
import type { BackendService } from "./backend/types";
import {
  getAndroidAuthStatus,
  getAndroidNetworkState,
  hasAndroidAuthBridge,
  isAndroidNativeRuntime,
} from "./androidNativeBridge";
import { pumpOutboxWorker } from "./outboxStore";
import { getEffectiveWifiOnlyBackgroundSync, loadPipelineConfig } from "./pipelineConfig";
import { syncPipelineSources } from "./pipelineSync";
import {
  flushPendingAndroidDriveTrash,
  getPendingAndroidDriveTrashIds,
} from "./trashExecution";

export interface AndroidWifiBackgroundCycleOptions {
  backend: BackendService;
  getConfig?: () => PipelineConfig;
  getExistingPhotos?: () => readonly PhotoRecord[];
  importBrowserFiles?: (files: File[]) => Promise<void>;
  refreshCatalog: () => Promise<void>;
  reason?: string;
}

export interface AndroidWifiBackgroundCycleResult {
  ran: boolean;
  joinedExisting?: boolean;
  skippedReason?: "not-android" | "offline" | "metered";
  trashedDriveCount: number;
  pumpedOutbox: boolean;
  importedDriveCount: number;
}

let inFlightCycle: Promise<AndroidWifiBackgroundCycleResult> | null = null;

/**
 * Single-flight Android unmetered Wi-Fi background sync cycle:
 * 1. Flushes any queued Google Drive Trash items (`dk_pending_drive_trash_v1`).
 * 2. Flushes any queued cloud Outbox uploads (`google_photos`).
 * 3. Pulls new full-detail 14-bit `.CR3` RAWs from `image.canon` on Google Drive.
 */
export function runAndroidWifiBackgroundCycle(
  opts: AndroidWifiBackgroundCycleOptions
): Promise<AndroidWifiBackgroundCycleResult> {
  if (inFlightCycle) {
    return inFlightCycle.then((res) => ({ ...res, joinedExisting: true }));
  }

  const run = executeAndroidWifiBackgroundCycle(opts).finally(() => {
    inFlightCycle = null;
  });
  inFlightCycle = run;
  return run;
}

async function executeAndroidWifiBackgroundCycle(
  opts: AndroidWifiBackgroundCycleOptions
): Promise<AndroidWifiBackgroundCycleResult> {
  if (!isAndroidNativeRuntime()) {
    return {
      ran: false,
      skippedReason: "not-android",
      trashedDriveCount: 0,
      pumpedOutbox: false,
      importedDriveCount: 0,
    };
  }

  const cfg = opts.getConfig ? opts.getConfig() : loadPipelineConfig(true);
  const net = getAndroidNetworkState();
  if (!net.isOnline) {
    return {
      ran: false,
      skippedReason: "offline",
      trashedDriveCount: 0,
      pumpedOutbox: false,
      importedDriveCount: 0,
    };
  }
  const wifiOnly = getEffectiveWifiOnlyBackgroundSync(cfg);
  if (wifiOnly && !net.isUnmeteredWifi) {
    return {
      ran: false,
      skippedReason: "metered",
      trashedDriveCount: 0,
      pumpedOutbox: false,
      importedDriveCount: 0,
    };
  }

  let trashedDriveCount = 0;
  let pumpedOutbox = false;
  let importedDriveCount = 0;

  // Step 1: Flush queued Google Drive Trash
  if (getPendingAndroidDriveTrashIds().length > 0) {
    try {
      const trashRes = await flushPendingAndroidDriveTrash({
        backend: opts.backend,
        refreshCatalog: opts.refreshCatalog,
        force: false,
      });
      trashedDriveCount = trashRes.trashedIds.length;
    } catch {
      // Non-fatal: queued IDs remain persisted in localStorage for the next Wi-Fi wakeup
    }
  }

  // Step 2: Flush queued cloud Outbox uploads (Google Photos)
  try {
    await pumpOutboxWorker();
    pumpedOutbox = true;
  } catch {
    // Non-fatal
  }

  // Step 3: Pull new full-detail .CR3 RAWs from image.canon on Google Drive
  const hasEnabledDrive = cfg.sources.some((s) => s.enabled && s.kind === "google_drive");
  const authReady = !hasAndroidAuthBridge() || Boolean(getAndroidAuthStatus()?.connected);
  if (hasEnabledDrive && authReady) {
    try {
      const syncRes = await syncPipelineSources({
        config: cfg,
        isDesktop: true,
        backend: opts.backend,
        existingPhotos: opts.getExistingPhotos ? opts.getExistingPhotos() : [],
        importBrowserFiles: opts.importBrowserFiles ?? (async () => {}),
        refreshCatalog: opts.refreshCatalog,
        triggerDevicePicker: () => {},
        allowInteractiveAuth: false,
        reason: "background-wifi",
      });
      importedDriveCount = syncRes.importedCount;
    } catch {
      // Non-fatal in background cycle
    }
  }

  return {
    ran: true,
    trashedDriveCount,
    pumpedOutbox,
    importedDriveCount,
  };
}

export function resetAndroidWifiBackgroundCycleForTests(): void {
  inFlightCycle = null;
}
