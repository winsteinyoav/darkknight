import { useSyncExternalStore } from "react";
import type {
  AppWorkflowMode,
  PipelineConfig,
  PipelineDestinationConfig,
  PipelineSourceConfig,
  RejectedSourceAction,
} from "../types/pipeline";
import { normalizeCloudflareProxyUrl } from "./cloudflareBridge";

const PIPELINE_CONFIG_KEY = "dk_pipeline_config_v1";

/** Returns `"cleanup"` only when explicitly selected; all legacy/unspecified configs default to `"pipeline"`. */
export function getWorkflowMode(config: Pick<PipelineConfig, "workflowMode">): AppWorkflowMode {
  if (sampleSandboxActive) return sampleSandboxMode;
  return config.workflowMode === "cleanup" ? "cleanup" : "pipeline";
}

/**
 * Returns whether left-swiping stages source/RAW files for safe Trash (`"delete"`, default)
 * or only hides them in DarkKnight (`"skip"`). Cleanup Mode always uses `"delete"`.
 */
export function getRejectedSourceAction(
  config: Pick<PipelineConfig, "workflowMode" | "rejectedSourceAction">
): RejectedSourceAction {
  if (getWorkflowMode(config) === "cleanup") return "delete";
  return config.rejectedSourceAction === "skip" ? "skip" : "delete";
}

export function defaultDestinationForPlatform(
  isDesktop: boolean,
  overrides?: Partial<PipelineDestinationConfig>
): PipelineDestinationConfig {
  return {
    kind: isDesktop ? "google_photos" : "mobile_share",
    albumTitle: "DarkKnight",
    outputDir: null,
    format: isDesktop ? "ultraHdrJpeg" : "jpeg",
    quality: 92,
    writeXmpSidecar: isDesktop,
    autoDeliverOnApprove: true,
    ...overrides,
  };
}

export function hasAutoSyncPipelineSource(
  sources: readonly PipelineSourceConfig[],
  isDesktop: boolean
): boolean {
  return sources.some(
    (s) =>
      s.enabled &&
      (s.kind === "google_drive" || (isDesktop && s.kind === "local_folder" && Boolean(s.localPath)))
  );
}

export function buildSwitchedWorkflowModeConfig(
  config: PipelineConfig,
  nextMode: AppWorkflowMode,
  isDesktop: boolean
): PipelineConfig {
  const isCleanup = nextMode === "cleanup";
  const primaryKind = isDesktop ? "local_folder" : "device_picker";
  const hasUsableSource = isCleanup
    ? config.sources.some((s) => s.enabled && (s.kind === primaryKind || s.kind === "google_drive"))
    : config.sources.some((s) => s.enabled);

  const sources: PipelineSourceConfig[] = hasUsableSource
    ? config.sources
    : [
        {
          id: isDesktop ? "src-local-folder" : "src-device-picker",
          kind: primaryKind,
          enabled: true,
          label: isDesktop ? "Local Folder" : "iPhone Photos",
          preferCr3: true,
          localPath: null,
        },
      ];

  return {
    ...config,
    workflowMode: nextMode,
    rejectedSourceAction: isCleanup ? "delete" : (config.rejectedSourceAction ?? "delete"),
    sources,
    destination: isCleanup
      ? null
      : (config.destination ?? defaultDestinationForPlatform(isDesktop)),
    autoEnhanceOnIngest: isCleanup ? false : true,
  };
}

export function createDefaultPipelineConfig(isDesktop: boolean): PipelineConfig {
  return {
    schemaVersion: 1,
    workflowMode: "pipeline",
    rejectedSourceAction: "delete",
    setupCompleted: false,
    sources: [],
    destination: defaultDestinationForPlatform(isDesktop),
    autoEnhanceOnIngest: true,
  };
}

let cachedConfig: PipelineConfig | null = null;
let sampleSandboxActive = false;
let sampleSandboxMode: AppWorkflowMode = "pipeline";
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

function isValidConfig(raw: unknown): raw is PipelineConfig {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Partial<PipelineConfig>;
  return obj.schemaVersion === 1 && Array.isArray(obj.sources);
}

/**
 * Checks if this browser/desktop session already has real imported photos or legacy
 * cloud settings, so returning users migrate seamlessly without losing access.
 */
function inferReturningUserConfig(isDesktop: boolean): PipelineConfig | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const rawCloud = localStorage.getItem("darkknight_cloud_settings_v1");
    if (rawCloud) {
      const c = JSON.parse(rawCloud) as {
        vaultFolder?: string | null;
        googleClientId?: string | null;
        defaultAlbumTitle?: string | null;
      };
      if (c.vaultFolder || c.googleClientId) {
        const sources: PipelineSourceConfig[] = [];
        if (c.vaultFolder) {
          sources.push({
            id: "src-drive-vault",
            kind: "google_drive",
            enabled: true,
            label: "image.canon / Drive Vault",
            preferCr3: true,
            localPath: c.vaultFolder,
            driveFolderName: "image.canon",
          });
        } else {
          sources.push({
            id: "src-local",
            kind: isDesktop ? "local_folder" : "device_picker",
            enabled: true,
            label: isDesktop ? "Local Folder" : "Device Photos",
            preferCr3: true,
          });
        }
        return {
          schemaVersion: 1,
          workflowMode: "pipeline",
          setupCompleted: true,
          sources,
          destination: {
            kind: "google_photos",
            albumTitle: c.defaultAlbumTitle ?? "DarkKnight",
            outputDir: null,
            format: isDesktop ? "ultraHdrJpeg" : "jpeg",
            quality: 92,
            writeXmpSidecar: isDesktop,
            autoDeliverOnApprove: true,
          },
          autoEnhanceOnIngest: true,
        };
      }
    }

    const rawCatalog = localStorage.getItem("darkknight_catalog_v1");
    if (rawCatalog) {
      const photos = JSON.parse(rawCatalog) as Array<{ filePath?: string }>;
      const hasRealPhotos =
        Array.isArray(photos) &&
        photos.some(
          (p) =>
            typeof p?.filePath === "string" &&
            (p.filePath.startsWith("browser://") || !p.filePath.startsWith("demo://"))
        );
      if (hasRealPhotos) {
        return {
          schemaVersion: 1,
          workflowMode: "pipeline",
          setupCompleted: true,
          sources: [
            {
              id: "src-device",
              kind: isDesktop ? "local_folder" : "device_picker",
              enabled: true,
              label: isDesktop ? "Local Folder" : "Device Photos",
              preferCr3: true,
            },
          ],
          destination: {
            kind: isDesktop ? "local_folder" : "mobile_share",
            albumTitle: "DarkKnight",
            outputDir: null,
            format: isDesktop ? "ultraHdrJpeg" : "jpeg",
            quality: 92,
            writeXmpSidecar: false,
            autoDeliverOnApprove: true,
          },
          autoEnhanceOnIngest: true,
        };
      }
    }
  } catch {
    // ignore parse errors
  }
  return null;
}

let cachedIsDesktop: boolean | null = null;
let cachedFromStorage = false;

export function loadPipelineConfig(isDesktop = false): PipelineConfig {
  if (cachedConfig && (cachedFromStorage || cachedIsDesktop === isDesktop)) {
    return cachedConfig;
  }
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(PIPELINE_CONFIG_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (isValidConfig(parsed)) {
          cachedConfig = parsed;
          cachedIsDesktop = isDesktop;
          cachedFromStorage = true;
          return cachedConfig;
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  const migrated = inferReturningUserConfig(isDesktop);
  cachedConfig = migrated ?? createDefaultPipelineConfig(isDesktop);
  cachedIsDesktop = isDesktop;
  cachedFromStorage = Boolean(migrated);
  return cachedConfig;
}

export function isPipelineReady(config: PipelineConfig): boolean {
  const hasEnabledSource = config.sources.some((s) => s.enabled);
  const isCleanup = getWorkflowMode(config) === "cleanup";
  return config.setupCompleted && hasEnabledSource && (isCleanup || config.destination !== null);
}

export interface PipelineHealth {
  /** True only when at least one source is enabled AND every enabled source is properly configured. */
  sourcesReady: boolean;
  /** True in Cleanup mode, or when the chosen Pipeline destination has all required config/auth. */
  destinationReady: boolean;
  /** True only when setup is completed (not sandbox) and both sources & destination need zero attention. */
  overallReady: boolean;
}

export interface EvaluatePipelineHealthParams {
  sources: readonly PipelineSourceConfig[];
  destination: PipelineDestinationConfig | null;
  workflowMode: AppWorkflowMode;
  isDesktop: boolean;
  googleConnected: boolean;
  vaultFolderFallback?: string | null;
  cloudflareProxyUrl?: string | null;
  cloudflareProxyInvalid?: boolean;
  driveFolderNameOverride?: string;
  setupCompleted?: boolean;
  isSandbox?: boolean;
}

/**
 * Single source of truth for Pipeline status indicators (green checkmark vs. orange attention dot)
 * across TopBar, PipelineStageHeader, PipelineSetupView, and CleanupSetupBody.
 */
export function evaluatePipelineHealth(params: EvaluatePipelineHealthParams): PipelineHealth {
  const {
    sources,
    destination,
    workflowMode,
    isDesktop,
    googleConnected,
    vaultFolderFallback,
    cloudflareProxyUrl,
    cloudflareProxyInvalid = false,
    driveFolderNameOverride,
    setupCompleted = true,
    isSandbox = false,
  } = params;

  const hasValidWebProxy =
    !cloudflareProxyInvalid && Boolean(normalizeCloudflareProxyUrl(cloudflareProxyUrl ?? ""));
  const enabledSources = sources.filter((s) => s.enabled);

  const sourcesReady =
    enabledSources.length > 0 &&
    enabledSources.every((src) => {
      if (src.kind === "google_drive") {
        if (isDesktop) {
          return Boolean(src.localPath?.trim() || vaultFolderFallback?.trim());
        }
        const folderName = (driveFolderNameOverride ?? src.driveFolderName ?? "").trim();
        return googleConnected && Boolean(folderName);
      }
      if (src.kind === "google_photos") {
        return googleConnected && (isDesktop || hasValidWebProxy);
      }
      if (src.kind === "local_folder") {
        return !isDesktop || Boolean(src.localPath?.trim());
      }
      return true;
    });

  const destinationReady =
    workflowMode === "cleanup"
      ? true
      : destination !== null &&
        (destination.kind === "mobile_share" ||
          (destination.kind === "local_folder" && Boolean(destination.outputDir?.trim())) ||
          (destination.kind === "google_photos" &&
            googleConnected &&
            (isDesktop || hasValidWebProxy)));

  const overallReady = Boolean(setupCompleted && !isSandbox && sourcesReady && destinationReady);
  return { sourcesReady, destinationReady, overallReady };
}

export function savePipelineConfig(next: PipelineConfig): PipelineConfig {
  const hasEnabledSource = next.sources.some((s) => s.enabled);
  const mode: AppWorkflowMode = next.workflowMode === "cleanup" ? "cleanup" : "pipeline";
  const isCleanup = mode === "cleanup";
  const rejectedAction: RejectedSourceAction = isCleanup
    ? "delete"
    : next.rejectedSourceAction === "skip"
      ? "skip"
      : "delete";
  const normalized: PipelineConfig = {
    ...next,
    schemaVersion: 1,
    workflowMode: mode,
    rejectedSourceAction: rejectedAction,
    destination: isCleanup ? null : next.destination,
    autoEnhanceOnIngest: isCleanup ? false : next.autoEnhanceOnIngest,
    setupCompleted: Boolean(
      next.setupCompleted && hasEnabledSource && (isCleanup || next.destination !== null)
    ),
  };
  cachedConfig = normalized;
  cachedFromStorage = true;
  if (normalized.setupCompleted) {
    sampleSandboxActive = false;
    sampleSandboxMode = mode;
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(PIPELINE_CONFIG_KEY, JSON.stringify(normalized));
    }
  } catch {
    // ignore quota errors
  }
  emit();
  return normalized;
}

export function updatePipelineSourceSyncCursor(
  sourceId: string,
  syncedAtIso: string | null,
  expectedFolderName?: string | null
): void {
  const cur = loadPipelineConfig(cachedIsDesktop ?? false);
  const idx = cur.sources.findIndex((s) => s.id === sourceId);
  if (idx < 0) return;
  if (
    expectedFolderName !== undefined &&
    (cur.sources[idx].driveFolderName?.trim() || "") !== (expectedFolderName?.trim() || "")
  ) {
    return;
  }
  const nextSources = cur.sources.slice();
  nextSources[idx] = { ...nextSources[idx], lastSyncedAt: syncedAtIso };
  savePipelineConfig({ ...cur, sources: nextSources });
}

export function clearAllPipelineSourceSyncCursors(): void {
  const cur = loadPipelineConfig(cachedIsDesktop ?? false);
  const nextSources = cur.sources.map((s) => ({ ...s, lastSyncedAt: null }));
  savePipelineConfig({ ...cur, sources: nextSources });
}

export function enterSampleSandbox(mode: AppWorkflowMode = "pipeline"): void {
  sampleSandboxActive = true;
  sampleSandboxMode = mode;
  emit();
}

export function exitSampleSandbox(): void {
  sampleSandboxActive = false;
  sampleSandboxMode = "pipeline";
  emit();
}

export function isSampleSandboxActive(): boolean {
  return sampleSandboxActive;
}

export function subscribePipelineConfig(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function usePipelineConfig(isDesktop = false): {
  config: PipelineConfig;
  isReady: boolean;
  isSandbox: boolean;
} {
  const snapshot = useSyncExternalStore(
    subscribePipelineConfig,
    () => {
      const cfg = loadPipelineConfig(isDesktop);
      return `${cfg.setupCompleted ? 1 : 0}|${sampleSandboxActive ? 1 : 0}|${sampleSandboxMode}|${JSON.stringify(cfg)}`;
    },
    () => "0|0|{}"
  );
  // Snapshot string ensures re-render whenever config or sandbox flips
  void snapshot;
  const config = loadPipelineConfig(isDesktop);
  return {
    config,
    isReady: isPipelineReady(config),
    isSandbox: sampleSandboxActive,
  };
}

export function resetPipelineConfigForTests(): void {
  cachedConfig = null;
  cachedIsDesktop = null;
  cachedFromStorage = false;
  sampleSandboxActive = false;
  sampleSandboxMode = "pipeline";
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(PIPELINE_CONFIG_KEY);
    }
  } catch {
    // ignore
  }
  emit();
}
