import { useSyncExternalStore } from "react";

const GOOGLE_WEB_CLIENT_ID_KEY = "dk_google_web_client_id_v1";
const GIS_SCRIPT_URL = "https://accounts.google.com/gsi/client";

export const GOOGLE_PIPELINE_SCOPES = [
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/photoslibrary.appendonly",
  "https://www.googleapis.com/auth/photoslibrary.readonly.appcreateddata",
  "https://www.googleapis.com/auth/photospicker.mediaitems.readonly",
] as const;

export const GOOGLE_DRIVE_WRITE_SCOPE = "https://www.googleapis.com/auth/drive";

export interface GoogleWebAuthState {
  clientId: string;
  connected: boolean;
  expiresAtMs: number;
  grantedScopes: string[];
  error: string | null;
}

interface GisTokenResponse {
  access_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

interface GisTokenClient {
  requestAccessToken: (overrideConfig?: { prompt?: string; scope?: string }) => void;
}

interface GoogleOAuth2Global {
  accounts?: {
    oauth2?: {
      initTokenClient: (config: {
        client_id: string;
        scope: string;
        include_granted_scopes?: boolean;
        callback: (resp: GisTokenResponse) => void;
        error_callback?: (err: { type?: string; message?: string }) => void;
      }) => GisTokenClient;
      revoke?: (token: string, done?: () => void) => void;
    };
  };
}

// Access token lives STRICTLY in RAM (never localStorage or cookies!)
let ramAccessToken: string | null = null;
let ramExpiresAtMs = 0;
let ramGrantedScopes: string[] = [];
let lastError: string | null = null;
let gisLoadPromise: Promise<void> | null = null;
let inFlightSignInPromise: Promise<string> | null = null;
let authEpoch = 0;
let expiryTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function clearExpiryTimer(): void {
  if (expiryTimer !== null) {
    clearTimeout(expiryTimer);
    expiryTimer = null;
  }
}

function emit(): void {
  for (const fn of listeners) fn();
}

export function getGoogleWebClientId(): string {
  try {
    if (typeof localStorage !== "undefined") {
      const saved = localStorage.getItem(GOOGLE_WEB_CLIENT_ID_KEY);
      if (saved && saved.trim()) return saved.trim();
    }
  } catch {
    // ignore
  }
  const envVal =
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env
      ?.VITE_DARKKNIGHT_GOOGLE_CLIENT_ID ?? "";
  return envVal.trim();
}

export function setGoogleWebClientId(clientId: string): string {
  const clean = clientId.trim();
  try {
    if (typeof localStorage !== "undefined") {
      if (clean) localStorage.setItem(GOOGLE_WEB_CLIENT_ID_KEY, clean);
      else localStorage.removeItem(GOOGLE_WEB_CLIENT_ID_KEY);
    }
  } catch {
    // ignore
  }
  emit();
  return clean;
}

export function getValidGoogleAccessToken(minTtlMs = 30_000): string | null {
  if (!ramAccessToken) return null;
  if (Date.now() + minTtlMs >= ramExpiresAtMs) return null;
  return ramAccessToken;
}

/** Allows programmatic token injection (e.g. unit tests or verified OAuth callbacks). */
export function setGoogleAccessTokenInRam(
  token: string,
  expiresInSec = 3600,
  scopes: readonly string[] = GOOGLE_PIPELINE_SCOPES
): void {
  clearExpiryTimer();
  ramAccessToken = token.trim() || null;
  ramExpiresAtMs = ramAccessToken ? Date.now() + Math.max(60, expiresInSec) * 1000 : 0;
  ramGrantedScopes = ramAccessToken ? Array.from(scopes) : [];
  lastError = null;
  if (ramAccessToken && typeof setTimeout !== "undefined") {
    const delayMs = Math.max(1000, ramExpiresAtMs - Date.now() - 5_000);
    // Cap timer to max 32-bit signed int for JS timers
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      emit();
    }, Math.min(delayMs, 2_000_000_000));
  }
  emit();
}

/**
 * Drops a server-rejected (HTTP 401) RAM token immediately without bumping `authEpoch`
 * (so an in-flight Sign-In popup or freshly granted token is NEVER wiped by a stale 401!).
 */
export function invalidateGoogleAccessTokenInRam(reason?: string, failedToken?: string): void {
  if (failedToken && ramAccessToken && ramAccessToken !== failedToken) {
    return;
  }
  clearExpiryTimer();
  ramAccessToken = null;
  ramExpiresAtMs = 0;
  ramGrantedScopes = [];
  if (reason) lastError = reason;
  emit();
}

export function signOutGoogleWeb(): void {
  clearExpiryTimer();
  authEpoch += 1;
  inFlightSignInPromise = null;
  const prev = ramAccessToken;
  ramAccessToken = null;
  ramExpiresAtMs = 0;
  ramGrantedScopes = [];
  lastError = null;
  if (prev && typeof window !== "undefined") {
    const g = (window as unknown as { google?: GoogleOAuth2Global }).google;
    try {
      g?.accounts?.oauth2?.revoke?.(prev);
    } catch {
      // ignore
    }
  }
  emit();
}

function loadGisScriptLazy(): Promise<void> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.reject(new Error("Google Sign-In requires a browser environment"));
  }
  const existing = (window as unknown as { google?: GoogleOAuth2Global }).google;
  if (existing?.accounts?.oauth2?.initTokenClient) {
    return Promise.resolve();
  }
  if (!gisLoadPromise) {
    gisLoadPromise = new Promise<void>((resolve, reject) => {
      const script = document.createElement("script");
      script.src = GIS_SCRIPT_URL;
      script.async = true;
      script.defer = true;
      script.onload = () => {
        const g = (window as unknown as { google?: GoogleOAuth2Global }).google;
        if (g?.accounts?.oauth2?.initTokenClient) {
          resolve();
        } else {
          script.remove();
          gisLoadPromise = null;
          reject(new Error("Google Identity Services did not initialize cleanly"));
        }
      };
      script.onerror = () => {
        script.remove();
        gisLoadPromise = null;
        reject(new Error("Couldn't reach Google Sign-In. Check your connection or ad-blocker."));
      };
      document.head.appendChild(script);
    });
  }
  return gisLoadPromise;
}

/** Eagerly warms GIS in background so iOS Safari never popup-blocks the first Sign-In tap. */
export function preloadGisScript(): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (!getGoogleWebClientId()) return;
  void loadGisScriptLazy().catch(() => {});
}

/**
 * Triggers 1-tap Google Identity Services (GIS) OAuth sign-in on Web / iPhone PWA.
 * Zero server secrets — short-lived access token stays strictly in RAM (~60 min TTL).
 */
export async function signInWithGoogleWeb(options?: {
  clientId?: string;
  scopes?: readonly string[];
  prompt?: "" | "consent" | "select_account";
}): Promise<string> {
  // Single-flight guard: double-clicking Sign in / Reconnect shares the active popup cleanly!
  if (inFlightSignInPromise) return inFlightSignInPromise;

  const clientId = (options?.clientId ?? getGoogleWebClientId()).trim();
  if (!clientId) {
    const msg = "Paste your Google App ID below first, then tap Sign in.";
    lastError = msg;
    emit();
    throw new Error(msg);
  }
  setGoogleWebClientId(clientId);

  const scopes = options?.scopes ?? GOOGLE_PIPELINE_SCOPES;
  const myEpoch = authEpoch;

  const run = (async () => {
    await loadGisScriptLazy();
    const g = (window as unknown as { google?: GoogleOAuth2Global }).google;
    const oauth2 = g?.accounts?.oauth2;
    if (!oauth2?.initTokenClient) {
      throw new Error("Google Identity Services did not initialize cleanly");
    }

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const timeoutId = setTimeout(() => {
        finish(() => {
          if (myEpoch !== authEpoch) {
            reject(new Error("Sign-in cancelled"));
            return;
          }
          const msg = "Google Sign-In timed out — tap Sign in to try again.";
          lastError = msg;
          emit();
          reject(new Error(msg));
        });
      }, 90_000);
      const finish = (cb: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        cb();
      };
      try {
        const tokenClient = oauth2.initTokenClient({
          client_id: clientId,
          scope: scopes.join(" "),
          include_granted_scopes: true,
          callback: (resp) => {
            finish(() => {
              if (myEpoch !== authEpoch) {
                reject(new Error("Sign-in cancelled"));
                return;
              }
              if (resp.error || !resp.access_token) {
                const msg = resp.error_description || resp.error || "Google sign-in cancelled";
                lastError = msg;
                emit();
                reject(new Error(msg));
                return;
              }
              const ttl = typeof resp.expires_in === "number" ? resp.expires_in : 3500;
              const granted = resp.scope ? resp.scope.split(/\s+/).filter(Boolean) : Array.from(scopes);
              setGoogleAccessTokenInRam(resp.access_token, ttl, granted);
              resolve(resp.access_token);
            });
          },
          error_callback: (err) => {
            finish(() => {
              if (myEpoch !== authEpoch) {
                reject(new Error("Sign-in cancelled"));
                return;
              }
              const msg = err?.message || err?.type || "Google Sign-In window was closed or blocked. Try tapping Sign in again.";
              lastError = msg;
              emit();
              reject(new Error(msg));
            });
          },
        });
        tokenClient.requestAccessToken({ prompt: options?.prompt ?? "" });
      } catch (err) {
        finish(() => {
          const msg = err instanceof Error ? err.message : String(err);
          lastError = msg;
          emit();
          reject(new Error(msg));
        });
      }
    });
  })().finally(() => {
    if (inFlightSignInPromise === run) {
      inFlightSignInPromise = null;
    }
  });

  inFlightSignInPromise = run;
  return run;
}

export function hasGoogleDriveTrashScope(): boolean {
  return (
    getValidGoogleAccessToken(5_000) !== null &&
    ramGrantedScopes.includes(GOOGLE_DRIVE_WRITE_SCOPE)
  );
}

/**
 * Requests incremental Google Drive write scope (`drive`) strictly on user click when
 * moving Google Drive files to 30-day recoverable Drive Trash in Gallery Cleanup Mode.
 */
export async function signInForGoogleDriveTrash(clientId?: string): Promise<string> {
  return signInWithGoogleWeb({
    clientId,
    scopes: [...GOOGLE_PIPELINE_SCOPES, GOOGLE_DRIVE_WRITE_SCOPE],
    prompt: "consent",
  });
}

export function getGoogleWebAuthState(): GoogleWebAuthState {
  const connected = getValidGoogleAccessToken(5_000) !== null;
  return {
    clientId: getGoogleWebClientId(),
    connected,
    expiresAtMs: connected ? ramExpiresAtMs : 0,
    grantedScopes: connected ? ramGrantedScopes : [],
    error: lastError,
  };
}

export function useGoogleWebAuth(): GoogleWebAuthState {
  const key = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => {
      const st = getGoogleWebAuthState();
      return `${st.clientId}|${st.connected ? 1 : 0}|${st.expiresAtMs}|${st.grantedScopes.join(",")}|${st.error ?? ""}`;
    },
    () => "|0|0|"
  );
  void key;
  return getGoogleWebAuthState();
}

export function resetGoogleWebAuthForTests(): void {
  clearExpiryTimer();
  authEpoch += 1;
  inFlightSignInPromise = null;
  ramAccessToken = null;
  ramExpiresAtMs = 0;
  ramGrantedScopes = [];
  lastError = null;
  gisLoadPromise = null;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(GOOGLE_WEB_CLIENT_ID_KEY);
    }
  } catch {
    // ignore
  }
  emit();
}
