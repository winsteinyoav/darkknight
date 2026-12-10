/**
 * DarkKnight Android Native Bridge (`v0.85.0`)
 *
 * Typed async wrapper over `window.DarkKnightAndroid` (`@JavascriptInterface` in
 * `MainActivity.kt` / `AndroidGalleryBridge.kt`) providing:
 * - Zero-permission Scoped Storage full-res Gallery export (`Pictures/DarkKnight`, unlimited batches)
 * - Native Android Gallery & RAW (`.CR3`/`.DNG`/`.ARW`/`.NEF`/`.RAF`/HEIC/JPEG) scan & SAF pickers
 * - Native Android 11+ `MediaStore.createTrashRequest()` 30-day recoverable Trash
 * - Android hardware / gesture Back button navigation hook
 */

import { detectTauriRuntime } from "./backend/types";

export interface AndroidDeviceInfo {
  platform: "android";
  sdkInt: number;
  model: string;
  manufacturer: string;
  importsDir: string;
  exportsDir: string;
  hasMediaReadPermission: boolean;
  hasFullMediaReadPermission: boolean;
  albumSubdir: string;
}

export interface AndroidMediaPermissionResult {
  granted: boolean;
  partial: boolean;
}

export interface AndroidScanGalleryResult {
  importsDir: string;
  stagedCount: number;
  skippedCount: number;
  totalFound: number;
  paths: string[];
}

export interface AndroidPickMediaResult {
  importsDir: string;
  folderName?: string;
  stagedCount: number;
  cancelled: boolean;
  paths: string[];
}

export interface AndroidGallerySaveResult {
  ok: boolean;
  contentUri: string;
  relativePath: string;
  displayName: string;
  bytesWritten: number;
}

export interface AndroidShareSheetResult {
  ok: boolean;
  contentUri: string;
  displayName: string;
}

export interface AndroidTrashResult {
  ok: boolean;
  cancelled: boolean;
  trashedPaths: string[];
  failedPaths: string[];
}

interface RawAndroidBridge {
  getDeviceInfo(): string;
  ensureMediaPermission(callId: string): void;
  scanDeviceGallery(callId: string, optionsJson: string): void;
  pickDevicePhotos(callId: string): void;
  pickDeviceFolder(callId: string): void;
  saveFileToGallery(
    callId: string,
    srcPath: string,
    displayName: string,
    mimeType: string,
    albumSubdir: string
  ): void;
  shareFileToSheet(
    callId: string,
    srcPath: string,
    displayName: string,
    mimeType: string
  ): void;
  requestTrashPhotos(callId: string, stagedPathsJson: string): void;
}

declare global {
  interface Window {
    DarkKnightAndroid?: RawAndroidBridge;
    __DK_ANDROID_RESOLVE__?: (callId: string, ok: boolean, jsonPayload: string) => void;
    __DK_ANDROID_ON_BACK__?: () => "consumed" | "exit";
  }
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingCalls = new Map<string, PendingCall>();
let callSeq = 1;
let resolverInstalled = false;

function ensureCallbackDispatcher(): void {
  if (resolverInstalled || typeof window === "undefined") return;
  resolverInstalled = true;
  window.__DK_ANDROID_RESOLVE__ = (callId: string, ok: boolean, jsonPayload: string) => {
    const entry = pendingCalls.get(callId);
    if (!entry) return;
    pendingCalls.delete(callId);
    clearTimeout(entry.timer);
    try {
      const parsed: unknown = jsonPayload ? JSON.parse(jsonPayload) : {};
      if (ok) {
        entry.resolve(parsed);
      } else {
        const msg =
          parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as { error?: unknown }).error === "string"
            ? (parsed as { error: string }).error
            : "Android bridge call failed";
        entry.reject(new Error(msg));
      }
    } catch (err) {
      entry.reject(err instanceof Error ? err : new Error(String(err)));
    }
  };
}

function getRawBridge(): RawAndroidBridge | null {
  if (typeof window === "undefined") return null;
  const b = window.DarkKnightAndroid;
  return b && typeof b.getDeviceInfo === "function" ? b : null;
}

/**
 * Returns `true` when running inside the native Android Tauri v2 APK (Android WebView + Rust backend).
 */
export function isAndroidNativeRuntime(): boolean {
  if (typeof window === "undefined") return false;
  if (getRawBridge() !== null) return true;
  if (document.documentElement?.getAttribute("data-android-native") === "1") return true;
  return (
    detectTauriRuntime() &&
    typeof navigator !== "undefined" &&
    /android/i.test(navigator.userAgent || "")
  );
}

export function getAndroidDeviceInfo(): AndroidDeviceInfo | null {
  const bridge = getRawBridge();
  if (!bridge) return null;
  try {
    return JSON.parse(bridge.getDeviceInfo()) as AndroidDeviceInfo;
  } catch {
    return null;
  }
}

function invokeAndroidAsync<T>(
  timeoutMs: number,
  dispatch: (bridge: RawAndroidBridge, callId: string) => void
): Promise<T> {
  const bridge = getRawBridge();
  if (!bridge) {
    return Promise.reject(new Error("Android native gallery bridge is unavailable"));
  }
  ensureCallbackDispatcher();
  const callId = `dk_and_${Date.now().toString(36)}_${callSeq++}`;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCalls.delete(callId);
      reject(new Error("Android native bridge request timed out"));
    }, timeoutMs);
    pendingCalls.set(callId, {
      resolve: (v) => resolve(v as T),
      reject,
      timer,
    });
    try {
      dispatch(bridge, callId);
    } catch (err) {
      pendingCalls.delete(callId);
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export function ensureAndroidMediaPermission(): Promise<AndroidMediaPermissionResult> {
  return invokeAndroidAsync<AndroidMediaPermissionResult>(120_000, (b, id) =>
    b.ensureMediaPermission(id)
  );
}

export function scanAndroidGallery(options?: {
  maxItems?: number;
  folderFilter?: string;
}): Promise<AndroidScanGalleryResult> {
  const payload = JSON.stringify(options ?? {});
  return invokeAndroidAsync<AndroidScanGalleryResult>(180_000, (b, id) =>
    b.scanDeviceGallery(id, payload)
  );
}

export function pickAndroidPhotos(): Promise<AndroidPickMediaResult> {
  return invokeAndroidAsync<AndroidPickMediaResult>(300_000, (b, id) =>
    b.pickDevicePhotos(id)
  );
}

const ANDROID_FOLDER_LABELS_KEY = "dk_android_folder_labels_v1";
const androidFolderLabelsCache = new Map<string, string>();
let folderLabelsHydrated = false;

function hydrateAndroidFolderLabels(): void {
  if (folderLabelsHydrated) return;
  folderLabelsHydrated = true;
  try {
    if (typeof localStorage === "undefined") return;
    const raw = localStorage.getItem(ANDROID_FOLDER_LABELS_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === "object") {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string" && v.trim()) {
          androidFolderLabelsCache.set(k, v.trim());
        }
      }
    }
  } catch {
    // ignore storage errors
  }
}

export function rememberAndroidFolderLabel(stagedDir: string, folderName?: string | null): void {
  const cleanDir = stagedDir.trim();
  const cleanName = folderName?.trim() ?? "";
  if (!cleanDir || !cleanName) return;
  hydrateAndroidFolderLabels();
  androidFolderLabelsCache.set(cleanDir, cleanName);
  try {
    if (typeof localStorage !== "undefined") {
      const obj: Record<string, string> = {};
      for (const [k, v] of androidFolderLabelsCache.entries()) obj[k] = v;
      localStorage.setItem(ANDROID_FOLDER_LABELS_KEY, JSON.stringify(obj));
    }
  } catch {
    // ignore storage errors
  }
}

/**
 * Maps internal Android app sandbox staging paths (e.g. `/data/user/0/com.darkknight.app/...`)
 * to user-friendly labels like `"Android Gallery · DCIM/Camera"`. Never leaks raw sandbox paths!
 */
export function getFriendlyAndroidPathLabel(
  path: string | null | undefined,
  fallbackLabel?: string | null
): string {
  const clean = path?.trim() ?? "";
  if (!clean) return fallbackLabel?.trim() || "Android Gallery (DCIM & RAWs)";
  hydrateAndroidFolderLabels();
  const known = androidFolderLabelsCache.get(clean);
  if (known) {
    return known.toLowerCase().startsWith("android gallery")
      ? known
      : `Android Gallery · ${known}`;
  }
  const isInternalSandboxPath =
    clean.startsWith("/data/user/") ||
    clean.startsWith("/data/data/") ||
    clean.includes("/android-imports") ||
    clean.includes("com.darkknight.app/");
  if (isInternalSandboxPath) {
    const fb = fallbackLabel?.trim();
    if (fb && !fb.includes("/data/") && !fb.includes("com.darkknight.app")) {
      return fb;
    }
    return "Android Gallery · Device Folder";
  }
  return clean;
}

export function pickAndroidFolder(): Promise<AndroidPickMediaResult> {
  return invokeAndroidAsync<AndroidPickMediaResult>(300_000, (b, id) =>
    b.pickDeviceFolder(id)
  ).then((res) => {
    if (!res.cancelled && res.importsDir && res.folderName) {
      rememberAndroidFolderLabel(res.importsDir, res.folderName);
    }
    return res;
  });
}

export function saveFileToAndroidGallery(params: {
  srcPath: string;
  displayName: string;
  mimeType?: string;
  albumSubdir?: string;
}): Promise<AndroidGallerySaveResult> {
  return invokeAndroidAsync<AndroidGallerySaveResult>(120_000, (b, id) =>
    b.saveFileToGallery(
      id,
      params.srcPath,
      params.displayName,
      params.mimeType ?? "image/jpeg",
      params.albumSubdir ?? "DarkKnight"
    )
  );
}

export function shareFileViaAndroidSheet(params: {
  srcPath: string;
  displayName: string;
  mimeType?: string;
}): Promise<AndroidShareSheetResult> {
  return invokeAndroidAsync<AndroidShareSheetResult>(60_000, (b, id) =>
    b.shareFileToSheet(
      id,
      params.srcPath,
      params.displayName,
      params.mimeType ?? "image/jpeg"
    )
  );
}

export function requestTrashAndroidPhotos(
  stagedPaths: readonly string[]
): Promise<AndroidTrashResult> {
  return invokeAndroidAsync<AndroidTrashResult>(180_000, (b, id) =>
    b.requestTrashPhotos(id, JSON.stringify(stagedPaths))
  );
}

/**
 * Registers the active Android Back button handler (`return true` to consume navigation in-app,
 * `return false` to allow Android to background the app cleanly).
 */
export function registerAndroidBackHandler(handler: () => boolean): () => void {
  if (typeof window === "undefined") return () => {};
  const wrapped = (): "consumed" | "exit" => (handler() ? "consumed" : "exit");
  window.__DK_ANDROID_ON_BACK__ = wrapped;
  return () => {
    if (window.__DK_ANDROID_ON_BACK__ === wrapped) {
      delete window.__DK_ANDROID_ON_BACK__;
    }
  };
}
