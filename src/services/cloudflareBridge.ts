/**
 * Sprint v0.69.0 — Frontend Cloudflare Worker Bridge for iPhone / Web PWA.
 *
 * Connects DarkKnight PWA to a user-deployed stateless $0 Cloudflare Worker so iPhone Safari
 * and desktop browsers can run Google Photos Picker API imports & 1-click Publish cleanly.
 */

import { useSyncExternalStore } from "react";
import type { GooglePhotosPickerSession } from "../types/ipc";
import { attachDriveFileMeta } from "./driveFileMeta";

const CLOUDFLARE_PROXY_URL_KEY = "dk_cloudflare_proxy_url_v1";
const proxyListeners = new Set<() => void>();

function emitProxyChange(): void {
  for (const fn of proxyListeners) fn();
}

export function subscribeCloudflareProxyUrl(cb: () => void): () => void {
  proxyListeners.add(cb);
  return () => proxyListeners.delete(cb);
}

export function useCloudflareProxyUrl(): string {
  return useSyncExternalStore(
    subscribeCloudflareProxyUrl,
    getCloudflareProxyUrl,
    getCloudflareProxyUrl
  );
}

export interface WebPickerMediaItem {
  id: string;
  filename: string;
  mimeType: string;
  baseUrl: string;
  createTime: string | null;
}

export function normalizeCloudflareProxyUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const isLocalDev =
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
    if (parsed.protocol !== "https:" && !isLocalDev) {
      return null;
    }
    if (parsed.username || parsed.password) return null;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

export function getCloudflareProxyUrl(): string {
  try {
    const saved =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(CLOUDFLARE_PROXY_URL_KEY)
        : null;
    if (saved) {
      const clean = normalizeCloudflareProxyUrl(saved);
      if (clean) return clean;
    }
  } catch {
    // ignore
  }
  const envUrl =
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env
      ?.VITE_DARKKNIGHT_CLOUD_PROXY_URL ?? "";
  return normalizeCloudflareProxyUrl(envUrl) ?? "";
}

export function setCloudflareProxyUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem(CLOUDFLARE_PROXY_URL_KEY);
      }
    } catch {
      // ignore
    }
    emitProxyChange();
    return "";
  }
  const clean = normalizeCloudflareProxyUrl(trimmed);
  if (!clean) {
    throw new Error("Proxy URL must be an https:// Cloudflare Worker URL");
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(CLOUDFLARE_PROXY_URL_KEY, clean);
    }
  } catch {
    // ignore
  }
  emitProxyChange();
  return clean;
}

export async function checkCloudflareProxyHealth(
  proxyUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; version?: string; error?: string }> {
  const base = normalizeCloudflareProxyUrl(proxyUrl);
  if (!base) return { ok: false, error: "Invalid HTTPS proxy URL" };
  try {
    const resp = await fetchImpl(`${base}/api/health`, { method: "GET" });
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` };
    const data = (await resp.json()) as { ok?: boolean; version?: string };
    return { ok: Boolean(data?.ok), version: data?.version };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Network error",
    };
  }
}

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,160}$/;

/**
 * Strictly validates that a Google Photos Picker URI returned by a proxy belongs to
 * Google's official Picker domain (`https://photospicker.google.com` or `photos.google.com`),
 * blocking `javascript:`, `data:`, custom iOS schemes, or phishing domains.
 */
export function isAllowedGooglePickerUri(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "https:") return false;
    if (u.username || u.password || u.port) return false;
    const host = u.hostname.toLowerCase();
    return host === "photospicker.google.com" || host === "photos.google.com";
  } catch {
    return false;
  }
}

function mapRawPickerSession(raw: {
  id: string;
  pickerUri: string;
  mediaItemsSet?: boolean;
  pollingConfig?: { pollInterval?: string };
  expireTime?: string;
}): GooglePhotosPickerSession {
  const sid = typeof raw?.id === "string" ? raw.id.trim() : "";
  if (!SESSION_ID_RE.test(sid)) {
    throw new Error("Invalid Google Photos Picker session ID returned by proxy");
  }
  const rawUri = typeof raw?.pickerUri === "string" ? raw.pickerUri.trim() : "";
  if (!isAllowedGooglePickerUri(rawUri)) {
    throw new Error("Refused untrusted Google Photos Picker URI");
  }
  const parsedUri = new URL(rawUri);
  if (!parsedUri.pathname.endsWith("/autoclose")) {
    parsedUri.pathname = `${parsedUri.pathname.replace(/\/+$/, "")}/autoclose`;
  }
  const pickerUri = parsedUri.toString();
  if (!isAllowedGooglePickerUri(pickerUri)) {
    throw new Error("Refused untrusted Google Photos Picker URI");
  }

  const pollStr = raw.pollingConfig?.pollInterval ?? "3s";
  const pollSec = Number.parseFloat(pollStr.replace(/s$/i, ""));
  const pollIntervalMs = Number.isFinite(pollSec)
    ? Math.max(1500, Math.min(15000, Math.round(pollSec * 1000)))
    : 3000;
  return {
    sessionId: sid,
    pickerUri,
    mediaItemsSet: Boolean(raw.mediaItemsSet),
    pollIntervalMs,
    expireTime: raw.expireTime ?? null,
  };
}

export async function createWebPickerSession(
  proxyUrl: string,
  accessToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<GooglePhotosPickerSession> {
  const base = normalizeCloudflareProxyUrl(proxyUrl);
  if (!base) throw new Error("Cloudflare proxy URL is not configured");
  const resp = await fetchImpl(`${base}/api/google-photos/picker/session`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken.trim()}`,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  if (!resp.ok) {
    throw new Error(`Failed creating Picker session (HTTP ${resp.status})`);
  }
  const raw = await resp.json();
  return mapRawPickerSession(raw);
}

export async function pollWebPickerSession(
  proxyUrl: string,
  accessToken: string,
  sessionId: string,
  fetchImpl: typeof fetch = fetch
): Promise<GooglePhotosPickerSession> {
  const base = normalizeCloudflareProxyUrl(proxyUrl);
  if (!base) throw new Error("Cloudflare proxy URL is not configured");
  const resp = await fetchImpl(
    `${base}/api/google-photos/picker/session/${encodeURIComponent(sessionId)}`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken.trim()}` },
    }
  );
  if (!resp.ok) {
    throw new Error(`Failed polling Picker session (HTTP ${resp.status})`);
  }
  const raw = await resp.json();
  return mapRawPickerSession(raw);
}

export async function listWebPickerItems(
  proxyUrl: string,
  accessToken: string,
  sessionId: string,
  fetchImpl: typeof fetch = fetch
): Promise<WebPickerMediaItem[]> {
  const base = normalizeCloudflareProxyUrl(proxyUrl);
  if (!base) throw new Error("Cloudflare proxy URL is not configured");
  const out: WebPickerMediaItem[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < 5; page += 1) {
    const qs = new URLSearchParams({ sessionId });
    if (pageToken) qs.set("pageToken", pageToken);
    const resp = await fetchImpl(
      `${base}/api/google-photos/picker/items?${qs.toString()}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${accessToken.trim()}` },
      }
    );
    if (!resp.ok) {
      throw new Error(`Failed listing picked photos (HTTP ${resp.status})`);
    }
    const json = (await resp.json()) as {
      mediaItems?: Array<{
        id?: string;
        type?: string;
        createTime?: string;
        mediaFile?: { baseUrl?: string; mimeType?: string; filename?: string };
      }>;
      nextPageToken?: string;
    };
    for (const item of json.mediaItems ?? []) {
      if (item.type && item.type.toUpperCase() !== "PHOTO") continue;
      const baseUrl = item.mediaFile?.baseUrl?.trim();
      if (!item.id || !baseUrl) continue;
      const mimeType = item.mediaFile?.mimeType || "image/jpeg";
      if (!mimeType.toLowerCase().startsWith("image/")) continue;
      out.push({
        id: item.id,
        filename: item.mediaFile?.filename?.trim() || `gphotos_${item.id.slice(0, 12)}.jpg`,
        mimeType,
        baseUrl,
        createTime: item.createTime ?? null,
      });
    }
    if (!json.nextPageToken) break;
    pageToken = json.nextPageToken;
  }
  return out;
}

export async function downloadWebPickerItemAsFile(
  proxyUrl: string,
  accessToken: string,
  item: WebPickerMediaItem,
  fetchImpl: typeof fetch = fetch
): Promise<File> {
  const base = normalizeCloudflareProxyUrl(proxyUrl);
  if (!base) throw new Error("Cloudflare proxy URL is not configured");
  const resp = await fetchImpl(`${base}/api/google-photos/picker/download`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken.trim()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ baseUrl: item.baseUrl }),
  });
  if (!resp.ok) {
    throw new Error(`Failed downloading ${item.filename} (HTTP ${resp.status})`);
  }
  const bytes = await resp.arrayBuffer();
  const lastModified = item.createTime ? Date.parse(item.createTime) : Date.now();
  const out = new File([bytes], item.filename, {
    type: item.mimeType || "image/jpeg",
    lastModified: Number.isFinite(lastModified) ? lastModified : Date.now(),
  });
  return attachDriveFileMeta(out, {
    sourceUid: `gphotos:${item.id}`,
    realFileSize: bytes.byteLength,
    isSmartPreview: false,
  });
}

export async function publishBlobViaCloudflareProxy(
  proxyUrl: string,
  accessToken: string,
  blob: Blob,
  fileName: string,
  description = "",
  fetchImpl: typeof fetch = fetch,
  albumTitle?: string | null,
  signal?: AbortSignal
): Promise<{ ok: boolean; mediaItemId: string | null; productUrl: string | null }> {
  const base = normalizeCloudflareProxyUrl(proxyUrl);
  if (!base) throw new Error("Cloudflare proxy URL is not configured");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken.trim()}`,
    "Content-Type": blob.type || "image/jpeg",
    "X-DarkKnight-Filename": encodeURIComponent(fileName),
    "X-DarkKnight-Description": encodeURIComponent(description),
  };
  if (albumTitle && albumTitle.trim()) {
    headers["X-DarkKnight-Album-Title"] = encodeURIComponent(albumTitle.trim());
  }
  const resp = await fetchImpl(`${base}/api/google-photos/publish`, {
    method: "POST",
    headers,
    body: blob,
    signal,
  });
  if (!resp.ok) {
    throw new Error(`Cloudflare publish failed (HTTP ${resp.status})`);
  }
  const data = (await resp.json()) as {
    newMediaItemResults?: Array<{
      status?: { code?: number; message?: string };
      mediaItem?: { id?: string; productUrl?: string };
    }>;
  };
  const firstResult = data.newMediaItemResults?.[0];
  const statusCode = firstResult?.status?.code ?? 0;
  if (statusCode !== 0) {
    throw new Error(
      firstResult?.status?.message ||
        `Google Photos rejected media item (code ${statusCode})`
    );
  }
  const first = firstResult?.mediaItem;
  if (!first?.id) {
    throw new Error("Google Photos publish did not return a created mediaItem");
  }
  let safeProductUrl: string | null = null;
  if (first.productUrl) {
    try {
      const parsed = new URL(first.productUrl);
      if (parsed.protocol === "https:" && parsed.hostname.toLowerCase() === "photos.google.com") {
        safeProductUrl = parsed.toString();
      }
    } catch {
      safeProductUrl = null;
    }
  }
  return {
    ok: true,
    mediaItemId: first.id,
    productUrl: safeProductUrl,
  };
}
