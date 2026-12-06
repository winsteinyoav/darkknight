import { useSyncExternalStore } from "react";
import type {
  PipelineConfig,
  PipelineDestinationConfig,
  PipelineSourceConfig,
  RejectedSourceAction,
} from "../types/pipeline";
import { normalizeCloudflareProxyUrl } from "./cloudflareBridge";

const PIPELINE_CONFIG_KEY = "dk_pipeline_config_v1";

/**
 * Returns whether left-swiping stages source/RAW files for safe Trash (`"delete"`, default)
 * or only hides them in DarkKnight (`"skip"`).
 */
export function getRejectedSourceAction(
  config: Pick<PipelineConfig, "rejectedSourceAction">
): RejectedSourceAction {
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

export function createDefaultPipelineConfig(isDesktop: boolean): PipelineConfig {
  return {
    schemaVersion: 1,
    rejectedSourceAction: "delete",
    setupCompleted: false,
    sources: [],
    destination: defaultDestinationForPlatform(isDesktop),
    autoEnhanceOnIngest: true,
  };
}

let cachedConfig: PipelineConfig | null = null;
let sampleSandboxActive = false;
const listeners = new Set<() => void>();

function emit(): void {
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
  const rejectedAction: RejectedSourceAction =
    next.rejectedSourceAction === "skip" ? "skip" : "delete";
  const normalized: PipelineConfig = {
    ...next,
    schemaVersion: 1,
    rejectedSourceAction: rejectedAction,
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
  sampleSandboxActive = true;
  emit();
}

export function exitSampleSandbox(): void {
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

export function usePipelineConfig(isDesktop = false): {
  config: PipelineConfig;
  isReady: boolean;
  isSandbox: boolean;
} {
  const snapshot = useSyncExternalStore(
    subscribePipelineConfig,
    () => {
      const cfg = loadPipelineConfig(isDesktop);
      return `${cfg.setupCompleted ? 1 : 0}|${sampleSandboxActive ? 1 : 0}|${JSON.stringify(cfg)}`;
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
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(PIPELINE_CONFIG_KEY);
    }
  } catch {
    // ignore
  }
  emit();
}
