import { useSyncExternalStore } from "react";
import type {
  PipelineConfig,
  PipelineDestinationConfig,
  PipelineSourceConfig,
} from "../types/pipeline";
import { normalizeCloudflareProxyUrl } from "./cloudflareBridge";
import { isAndroidNativeRuntime } from "./androidNativeBridge";

const PIPELINE_CONFIG_KEY = "dk_pipeline_config_v1";

export function defaultDestinationForPlatform(
  isDesktop: boolean,
  overrides?: Partial<PipelineDestinationConfig>
): PipelineDestinationConfig {
  const isAndroid = isAndroidNativeRuntime();
  return {
    kind: isDesktop && !isAndroid ? "google_photos" : "mobile_share",
    albumTitle: "DarkKnight",
    outputDir: null,
    format: isDesktop && !isAndroid ? "ultraHdrJpeg" : "jpeg",
    quality: 98,
    writeXmpSidecar: isDesktop && !isAndroid,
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

export const DEFAULT_ANDROID_DRIVE_CACHE_GB = 4;

export function getEffectiveWifiOnlyBackgroundSync(
  config?: Pick<PipelineConfig, "wifiOnlyBackgroundSync"> | null
): boolean {
  return config?.wifiOnlyBackgroundSync ?? true;
}

export function getEffectiveMaxDriveCacheGb(
  config?: Pick<PipelineConfig, "maxDriveCacheGb"> | null
): number {
  const v = config?.maxDriveCacheGb;
  return typeof v === "number" && Number.isFinite(v) && v >= 1 && v <= 64
    ? Math.round(v)
    : DEFAULT_ANDROID_DRIVE_CACHE_GB;
}

export function createDefaultPipelineConfig(isDesktop: boolean): PipelineConfig {
  const isAndroid = isAndroidNativeRuntime();
  return {
    schemaVersion: 1,
    setupCompleted: false,
    sources: [],
    destination: defaultDestinationForPlatform(isDesktop),
    autoEnhanceOnIngest: true,
    ...(isAndroid
      ? {
          wifiOnlyBackgroundSync: true,
          maxDriveCacheGb: DEFAULT_ANDROID_DRIVE_CACHE_GB,
        }
      : {}),
  };
}

export interface PipelineConfigSnapshot {
  config: PipelineConfig;
  isReady: boolean;
  isSandbox: boolean;
}

let cachedConfig: PipelineConfig | null = null;
let sampleSandboxActive = false;
let configVersion = 0;
let cachedDesktopSnapshot: { version: number; value: PipelineConfigSnapshot } | null = null;
let cachedWebSnapshot: { version: number; value: PipelineConfigSnapshot } | null = null;
const SERVER_DESKTOP_SNAPSHOT: PipelineConfigSnapshot = {
  config: createDefaultPipelineConfig(true),
  isReady: false,
  isSandbox: false,
};
const SERVER_WEB_SNAPSHOT: PipelineConfigSnapshot = {
  config: createDefaultPipelineConfig(false),
  isReady: false,
  isSandbox: false,
};
const listeners = new Set<() => void>();

function emit(): void {
  configVersion += 1;
  cachedDesktopSnapshot = null;
  cachedWebSnapshot = null;
  for (const fn of listeners) fn();
}

function isValidConfig(raw: unknown): raw is PipelineConfig {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Partial<PipelineConfig>;
  return obj.schemaVersion === 1 && Array.isArray(obj.sources);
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
  cachedConfig = createDefaultPipelineConfig(isDesktop);
  cachedIsDesktop = isDesktop;
  cachedFromStorage = false;
  return cachedConfig;
}

export function isPipelineReady(config: PipelineConfig): boolean {
  const hasEnabledSource = config.sources.some((s) => s.enabled);
  return config.setupCompleted && hasEnabledSource && config.destination !== null;
}

export interface PipelineHealth {
  /** True only when at least one source is enabled AND every enabled source is properly configured. */
  sourcesReady: boolean;
  /** True when the chosen destination has all required config/auth. */
  destinationReady: boolean;
  /** True only when setup is completed (not sandbox) and both sources & destination need zero attention. */
  overallReady: boolean;
}

export interface EvaluatePipelineHealthParams {
  sources: readonly PipelineSourceConfig[];
  destination: PipelineDestinationConfig | null;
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
 * across TopBar, PipelineStageHeader, and PipelineSetupView.
 */
export function evaluatePipelineHealth(params: EvaluatePipelineHealthParams): PipelineHealth {
  const {
    sources,
    destination,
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
        if (isDesktop && !isAndroidNativeRuntime()) {
          return Boolean(src.localPath?.trim() || vaultFolderFallback?.trim());
        }
        const folderName = (driveFolderNameOverride ?? src.driveFolderName ?? "").trim();
        return googleConnected && Boolean(folderName);
      }
      if (src.kind === "google_photos") {
        return googleConnected && (isDesktop || hasValidWebProxy);
      }
      if (src.kind === "local_folder") {
        return !isDesktop || isAndroidNativeRuntime() || Boolean(src.localPath?.trim());
      }
      return true;
    });

  const destinationReady =
    destination !== null &&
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
  const normalized: PipelineConfig = {
    ...next,
    schemaVersion: 1,
    setupCompleted: Boolean(next.setupCompleted && hasEnabledSource && next.destination !== null),
  };
  cachedConfig = normalized;
  cachedFromStorage = true;
  if (normalized.setupCompleted) {
    sampleSandboxActive = false;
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

export function enterSampleSandbox(): void {
  if (sampleSandboxActive) return;
  sampleSandboxActive = true;
  emit();
}

export function exitSampleSandbox(): void {
  if (!sampleSandboxActive) return;
  sampleSandboxActive = false;
  emit();
}

export function isSampleSandboxActive(): boolean {
  return sampleSandboxActive;
}

export function subscribePipelineConfig(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function getPipelineConfigSnapshot(isDesktop: boolean): PipelineConfigSnapshot {
  const slot = isDesktop ? cachedDesktopSnapshot : cachedWebSnapshot;
  if (slot && slot.version === configVersion) {
    return slot.value;
  }
  const config = loadPipelineConfig(isDesktop);
  const value: PipelineConfigSnapshot = {
    config,
    isReady: isPipelineReady(config),
    isSandbox: sampleSandboxActive,
  };
  if (isDesktop) {
    cachedDesktopSnapshot = { version: configVersion, value };
  } else {
    cachedWebSnapshot = { version: configVersion, value };
  }
  return value;
}

function getDesktopPipelineSnapshot(): PipelineConfigSnapshot {
  return getPipelineConfigSnapshot(true);
}

function getWebPipelineSnapshot(): PipelineConfigSnapshot {
  return getPipelineConfigSnapshot(false);
}

function getServerDesktopPipelineSnapshot(): PipelineConfigSnapshot {
  return SERVER_DESKTOP_SNAPSHOT;
}

function getServerWebPipelineSnapshot(): PipelineConfigSnapshot {
  return SERVER_WEB_SNAPSHOT;
}

export function usePipelineConfig(isDesktop = false): PipelineConfigSnapshot {
  return useSyncExternalStore(
    subscribePipelineConfig,
    isDesktop ? getDesktopPipelineSnapshot : getWebPipelineSnapshot,
    isDesktop ? getServerDesktopPipelineSnapshot : getServerWebPipelineSnapshot
  );
}

export function resetPipelineConfigForTests(): void {
  cachedConfig = null;
  cachedIsDesktop = null;
  cachedFromStorage = false;
  sampleSandboxActive = false;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(PIPELINE_CONFIG_KEY);
    }
  } catch {
    // ignore
  }
  emit();
}
