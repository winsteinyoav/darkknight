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

import { useSyncExternalStore } from "react";
import { detectTauriRuntime } from "./backend/types";
import { setGoogleSessionToken } from "./backend/tauriClient";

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

export interface AndroidAuthStatus {
  hasClientConfig: boolean;
  isBundledConfig?: boolean;
  clientId: string | null;
  connected: boolean;
  scopes: string[];
  tokenStorage: string;
  expiresAtMs?: number | null;
}

export interface AndroidSaveClientConfigResult {
  ok: boolean;
  clientId: string;
  hasClientSecret: boolean;
  error?: string;
}

export interface AndroidImportClientJsonResult {
  ok: boolean;
  clientId?: string;
  hasClientSecret?: boolean;
  clientType?: string;
  error?: string;
}

export interface AndroidOAuthFlowResult {
  ok: boolean;
  connected: boolean;
  clientId?: string;
  scopes?: string[];
  expiresAtMs?: number | null;
  error?: string;
}

export interface AndroidFreshTokenResult {
  ok: boolean;
  accessToken?: string;
  expiresInSec?: number;
  error?: string;
}

export interface AndroidNetworkState {
  isOnline: boolean;
  isUnmeteredWifi: boolean;
  isMetered: boolean;
  transport: string;
  isCharging: boolean;
}

export interface AndroidForegroundSyncResult {
  ok: boolean;
  active: boolean;
  warning?: string;
}

export interface AndroidScheduleWifiSyncResult {
  ok: boolean;
  scheduled: boolean;
}

export const ANDROID_DEFAULT_OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/photoslibrary.appendonly",
  "https://www.googleapis.com/auth/photoslibrary.readonly.appcreateddata",
  "https://www.googleapis.com/auth/photospicker.mediaitems.readonly",
].join(",");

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

interface RawAndroidAuthBridge {
  getAuthStatus(): string;
  saveClientConfig(clientId: string, clientSecret: string): string;
  importClientSecretJson(jsonStr: string): string;
  startOAuthFlow(reqId: string, scopesCsv: string): void;
  getFreshAccessToken(reqId: string, forceRefresh: boolean): void;
  signOut(): string;
  clearAll(): string;
}

interface RawAndroidWifiSyncBridge {
  getNetworkState(): string;
  startForegroundSync(title: string, detail: string, progress: number, max: number): string;
  updateForegroundSync(title: string, detail: string, progress: number, max: number): void;
  stopForegroundSync(): void;
  scheduleUnmeteredWifiSync(enabled: boolean, intervalMinutes: number): string;
}

declare global {
  interface Window {
    DarkKnightAndroid?: RawAndroidBridge;
    DarkKnightAuth?: RawAndroidAuthBridge;
    DarkKnightWifiSync?: RawAndroidWifiSyncBridge;
    __DK_ANDROID_RESOLVE__?: (callId: string, ok: boolean, jsonPayload: string) => void;
    __DK_ANDROID_AUTH_CB__?: (reqId: string, jsonPayload: string) => void;
    __DK_ANDROID_ON_BACK__?: () => "consumed" | "exit";
    __DK_ANDROID_NETWORK__?: AndroidNetworkState;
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

// ---------------------------------------------------------------------------
// Android Native OAuth Vault (`window.DarkKnightAuth`) — Encrypted Keystore
// ---------------------------------------------------------------------------

const pendingAuthCalls = new Map<string, PendingCall>();
let authCallSeq = 1;
let authDispatcherInstalled = false;

const authStatusListeners = new Set<() => void>();
let cachedAuthSnapshotRaw: string | null = null;
let cachedAuthSnapshot: AndroidAuthStatus | null = null;

function getRawAuthBridge(): RawAndroidAuthBridge | null {
  if (typeof window === "undefined") return null;
  const b = window.DarkKnightAuth;
  return b && typeof b.getAuthStatus === "function" ? b : null;
}

export function hasAndroidAuthBridge(): boolean {
  return getRawAuthBridge() !== null;
}

function ensureAuthCallbackDispatcher(): void {
  if (authDispatcherInstalled || typeof window === "undefined") return;
  authDispatcherInstalled = true;
  window.__DK_ANDROID_AUTH_CB__ = (reqId: string, jsonPayload: string) => {
    const entry = pendingAuthCalls.get(reqId);
    if (!entry) return;
    pendingAuthCalls.delete(reqId);
    clearTimeout(entry.timer);
    try {
      const parsed: unknown = jsonPayload ? JSON.parse(jsonPayload) : {};
      entry.resolve(parsed);
    } catch (err) {
      entry.reject(err instanceof Error ? err : new Error(String(err)));
    }
  };
}

function notifyAndroidAuthChanged(): void {
  cachedAuthSnapshotRaw = null;
  for (const fn of authStatusListeners) fn();
}

export function getAndroidAuthStatus(): AndroidAuthStatus | null {
  const bridge = getRawAuthBridge();
  if (!bridge) {
    cachedAuthSnapshotRaw = null;
    cachedAuthSnapshot = null;
    return null;
  }
  try {
    const raw = bridge.getAuthStatus();
    if (raw === cachedAuthSnapshotRaw && cachedAuthSnapshot !== null) {
      return cachedAuthSnapshot;
    }
    const parsed = JSON.parse(raw) as Partial<AndroidAuthStatus>;
    const normalized: AndroidAuthStatus = {
      hasClientConfig: Boolean(parsed.hasClientConfig),
      isBundledConfig: Boolean(parsed.isBundledConfig),
      clientId: typeof parsed.clientId === "string" && parsed.clientId.trim() ? parsed.clientId.trim() : null,
      connected: Boolean(parsed.connected),
      scopes: Array.isArray(parsed.scopes) ? parsed.scopes.map(String) : [],
      tokenStorage: typeof parsed.tokenStorage === "string" ? parsed.tokenStorage : "Android Keystore",
      expiresAtMs: typeof parsed.expiresAtMs === "number" ? parsed.expiresAtMs : null,
    };
    cachedAuthSnapshotRaw = raw;
    cachedAuthSnapshot = normalized;
    return normalized;
  } catch {
    return null;
  }
}

export function subscribeAndroidAuthStatus(cb: () => void): () => void {
  authStatusListeners.add(cb);
  return () => {
    authStatusListeners.delete(cb);
  };
}

export function useAndroidAuthStatus(): AndroidAuthStatus | null {
  return useSyncExternalStore(
    subscribeAndroidAuthStatus,
    getAndroidAuthStatus,
    () => null
  );
}

export function saveAndroidClientConfig(
  clientId: string,
  clientSecret = ""
): AndroidSaveClientConfigResult {
  const bridge = getRawAuthBridge();
  if (!bridge) {
    return {
      ok: false,
      clientId: clientId.trim(),
      hasClientSecret: Boolean(clientSecret.trim()),
      error: "Android native auth bridge is unavailable",
    };
  }
  try {
    const res = JSON.parse(
      bridge.saveClientConfig(clientId.trim(), clientSecret.trim())
    ) as AndroidSaveClientConfigResult;
    notifyAndroidAuthChanged();
    return res;
  } catch (err) {
    return {
      ok: false,
      clientId: clientId.trim(),
      hasClientSecret: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function importAndroidClientSecretJson(
  jsonStr: string
): AndroidImportClientJsonResult {
  const bridge = getRawAuthBridge();
  if (!bridge) {
    return {
      ok: false,
      error: "Android native auth bridge is unavailable",
    };
  }
  try {
    const res = JSON.parse(
      bridge.importClientSecretJson(jsonStr)
    ) as AndroidImportClientJsonResult;
    notifyAndroidAuthChanged();
    return res;
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function invokeAndroidAuthAsync<T>(
  timeoutMs: number,
  dispatch: (bridge: RawAndroidAuthBridge, reqId: string) => void
): Promise<T> {
  const bridge = getRawAuthBridge();
  if (!bridge) {
    return Promise.reject(new Error("Android native auth bridge is unavailable"));
  }
  ensureAuthCallbackDispatcher();
  const reqId = `dk_auth_${Date.now().toString(36)}_${authCallSeq++}`;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingAuthCalls.delete(reqId);
      reject(new Error("Android Google Sign-In request timed out"));
    }, timeoutMs);
    pendingAuthCalls.set(reqId, {
      resolve: (v) => resolve(v as T),
      reject,
      timer,
    });
    try {
      dispatch(bridge, reqId);
    } catch (err) {
      pendingAuthCalls.delete(reqId);
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export async function startAndroidOAuthFlow(
  scopesCsv: string = ANDROID_DEFAULT_OAUTH_SCOPES
): Promise<AndroidOAuthFlowResult> {
  const res = await invokeAndroidAuthAsync<AndroidOAuthFlowResult>(300_000, (b, reqId) =>
    b.startOAuthFlow(reqId, scopesCsv)
  );
  notifyAndroidAuthChanged();
  if (!res.ok) {
    throw new Error(res.error || "Google Sign-In was cancelled or failed");
  }
  return res;
}

export async function getAndroidFreshAccessToken(
  forceRefresh = false
): Promise<AndroidFreshTokenResult> {
  const res = await invokeAndroidAuthAsync<AndroidFreshTokenResult>(60_000, (b, reqId) =>
    b.getFreshAccessToken(reqId, forceRefresh)
  );
  notifyAndroidAuthChanged();
  return res;
}

export function signOutAndroidAuth(): { ok: boolean } {
  const bridge = getRawAuthBridge();
  if (!bridge) return { ok: false };
  try {
    const res = JSON.parse(bridge.signOut()) as { ok: boolean };
    notifyAndroidAuthChanged();
    return res;
  } catch {
    notifyAndroidAuthChanged();
    return { ok: false };
  }
}

export function clearAllAndroidAuth(): { ok: boolean } {
  const bridge = getRawAuthBridge();
  if (!bridge) return { ok: false };
  try {
    const res = JSON.parse(bridge.clearAll()) as { ok: boolean };
    notifyAndroidAuthChanged();
    return res;
  } catch {
    notifyAndroidAuthChanged();
    return { ok: false };
  }
}

/**
 * Fetches a fresh Google OAuth access token from Android's encrypted Keystore (`DarkKnightAuth`),
 * pushes it into the Rust backend via `set_google_session_token`, and returns the access token.
 */
export async function ensureRustGoogleSessionToken(
  forceRefresh = false,
  pushTokenFn?: (params: { accessToken: string; expiresInSec?: number }) => Promise<void>
): Promise<string> {
  const tokenRes = await getAndroidFreshAccessToken(forceRefresh);
  const accessToken = tokenRes.accessToken?.trim() ?? "";
  if (!tokenRes.ok || !accessToken) {
    throw new Error(
      tokenRes.error || "Google sign-in required — reconnect in Pipeline to sync"
    );
  }
  const expiresInSec =
    typeof tokenRes.expiresInSec === "number" && tokenRes.expiresInSec > 0
      ? tokenRes.expiresInSec
      : 3600;
  if (pushTokenFn) {
    await pushTokenFn({ accessToken, expiresInSec });
  } else if (detectTauriRuntime()) {
    await setGoogleSessionToken({ accessToken, expiresInSec });
  }
  return accessToken;
}

// ---------------------------------------------------------------------------
// Android Native Unmetered Wi-Fi & Foreground Sync (`window.DarkKnightWifiSync`)
// ---------------------------------------------------------------------------

const DEFAULT_FALLBACK_NETWORK_STATE: AndroidNetworkState = {
  isOnline: true,
  isUnmeteredWifi: true,
  isMetered: false,
  transport: "wifi",
  isCharging: false,
};

let cachedNetworkKey = "";
let cachedNetworkState: AndroidNetworkState = DEFAULT_FALLBACK_NETWORK_STATE;

function getRawWifiSyncBridge(): RawAndroidWifiSyncBridge | null {
  if (typeof window === "undefined") return null;
  const b = window.DarkKnightWifiSync;
  return b && typeof b.getNetworkState === "function" ? b : null;
}

export function hasAndroidWifiSyncBridge(): boolean {
  return getRawWifiSyncBridge() !== null;
}

function normalizeAndroidNetworkState(
  raw: Partial<AndroidNetworkState> | null | undefined
): AndroidNetworkState {
  const isOnline =
    typeof raw?.isOnline === "boolean"
      ? raw.isOnline
      : typeof navigator === "undefined" || navigator.onLine !== false;
  const isUnmeteredWifi =
    typeof raw?.isUnmeteredWifi === "boolean" ? raw.isUnmeteredWifi : isOnline;
  const isMetered =
    typeof raw?.isMetered === "boolean" ? raw.isMetered : isOnline && !isUnmeteredWifi;
  const transport =
    typeof raw?.transport === "string" && raw.transport.trim()
      ? raw.transport.trim()
      : !isOnline
        ? "none"
        : isUnmeteredWifi
          ? "wifi"
          : "cellular";
  const isCharging = Boolean(raw?.isCharging);
  const key = `${isOnline}|${isUnmeteredWifi}|${isMetered}|${transport}|${isCharging}`;
  if (key === cachedNetworkKey) return cachedNetworkState;
  cachedNetworkKey = key;
  cachedNetworkState = { isOnline, isUnmeteredWifi, isMetered, transport, isCharging };
  return cachedNetworkState;
}

export function getAndroidNetworkState(): AndroidNetworkState {
  if (typeof window === "undefined") return DEFAULT_FALLBACK_NETWORK_STATE;
  const bridge = getRawWifiSyncBridge();
  if (bridge) {
    try {
      const parsed = JSON.parse(bridge.getNetworkState()) as Partial<AndroidNetworkState>;
      return normalizeAndroidNetworkState(parsed);
    } catch {
      // Fall back to window.__DK_ANDROID_NETWORK__
    }
  }
  if (window.__DK_ANDROID_NETWORK__) {
    return normalizeAndroidNetworkState(window.__DK_ANDROID_NETWORK__);
  }
  const online = typeof navigator === "undefined" || navigator.onLine !== false;
  return normalizeAndroidNetworkState({
    isOnline: online,
    isUnmeteredWifi: online,
    isMetered: false,
    transport: online ? "wifi" : "none",
    isCharging: false,
  });
}

export function subscribeAndroidNetworkState(
  cb: (state: AndroidNetworkState) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const handleCustom = (ev: Event) => {
    const detail = (ev as CustomEvent<Partial<AndroidNetworkState> | undefined>).detail;
    const next = detail
      ? normalizeAndroidNetworkState(detail)
      : getAndroidNetworkState();
    cb(next);
  };
  const handleBrowserNet = () => {
    cb(getAndroidNetworkState());
  };
  window.addEventListener("dk-android-network-change", handleCustom);
  window.addEventListener("online", handleBrowserNet);
  window.addEventListener("offline", handleBrowserNet);
  return () => {
    window.removeEventListener("dk-android-network-change", handleCustom);
    window.removeEventListener("online", handleBrowserNet);
    window.removeEventListener("offline", handleBrowserNet);
  };
}

export function useAndroidNetworkState(): AndroidNetworkState {
  return useSyncExternalStore(
    (onStoreChange) => subscribeAndroidNetworkState(() => onStoreChange()),
    getAndroidNetworkState,
    () => DEFAULT_FALLBACK_NETWORK_STATE
  );
}

export function subscribeAndroidWifiSyncTrigger(
  cb: (detail: { reason: string }) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (ev: Event) => {
    const detail = (ev as CustomEvent<{ reason?: string } | undefined>).detail;
    cb({ reason: detail?.reason || "wifi-trigger" });
  };
  window.addEventListener("dk-android-wifi-sync-trigger", listener);
  return () => {
    window.removeEventListener("dk-android-wifi-sync-trigger", listener);
  };
}

export function startAndroidForegroundSync(
  title: string,
  detail: string,
  progress = 0,
  max = 0
): AndroidForegroundSyncResult {
  const bridge = getRawWifiSyncBridge();
  if (!bridge) return { ok: false, active: false };
  try {
    return JSON.parse(
      bridge.startForegroundSync(title, detail, Math.max(0, Math.round(progress)), Math.max(0, Math.round(max)))
    ) as AndroidForegroundSyncResult;
  } catch {
    return { ok: false, active: false };
  }
}

export function updateAndroidForegroundSync(
  title: string,
  detail: string,
  progress = 0,
  max = 0
): void {
  const bridge = getRawWifiSyncBridge();
  if (!bridge) return;
  try {
    bridge.updateForegroundSync(
      title,
      detail,
      Math.max(0, Math.round(progress)),
      Math.max(0, Math.round(max))
    );
  } catch {
    // ignore native notification update failure
  }
}

export function stopAndroidForegroundSync(): void {
  const bridge = getRawWifiSyncBridge();
  if (!bridge) return;
  try {
    bridge.stopForegroundSync();
  } catch {
    // ignore
  }
}

export function scheduleAndroidUnmeteredWifiSync(
  enabled: boolean,
  intervalMinutes = 30
): AndroidScheduleWifiSyncResult {
  const bridge = getRawWifiSyncBridge();
  if (!bridge) return { ok: false, scheduled: false };
  try {
    return JSON.parse(
      bridge.scheduleUnmeteredWifiSync(Boolean(enabled), Math.max(15, Math.round(intervalMinutes)))
    ) as AndroidScheduleWifiSyncResult;
  } catch {
    return { ok: false, scheduled: false };
  }
}

/** Resets module-level Android auth/network caches cleanly in unit tests. */
export function resetAndroidNativeBridgeCachesForTests(): void {
  cachedAuthSnapshotRaw = null;
  cachedAuthSnapshot = null;
  cachedNetworkKey = "";
  cachedNetworkState = DEFAULT_FALLBACK_NETWORK_STATE;
  authDispatcherInstalled = false;
  resolverInstalled = false;
  for (const [, p] of pendingAuthCalls) clearTimeout(p.timer);
  pendingAuthCalls.clear();
  for (const [, p] of pendingCalls) clearTimeout(p.timer);
  pendingCalls.clear();
}
