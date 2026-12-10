import { hasEdits, type EditSettings, type PhotoRecord } from "../types/darkknight";
import type { OutboxItem, PipelineDestinationKind } from "../types/pipeline";
import { renderEditedBlob } from "../engine/blobExporter";
import {
  extractOriginalMetadataPacket,
  splicePreservedMetadataIntoJpegBlob,
  type OriginalMetadataPacket,
} from "../engine/metadataPreservation";
import type { BackendService } from "./backend/types";
import { reclaimProcessedPhotoCache } from "./backend/browserCacheHygiene";
import { readJpegExifOrientation, sniffImageDimensions } from "./backend/browserCr3Import";
import { deleteOutboxBlobFromIdb, saveOutboxBlobToIdb } from "./backend/browserOutboxBlobs";
import { getCloudflareProxyUrl, publishBlobViaCloudflareProxy } from "./cloudflareBridge";
import { isSlowOrMeteredConnection } from "./driveFileMeta";
import { getValidGoogleAccessToken, invalidateGoogleAccessTokenInRam } from "./googleWebAuth";
import {
  getEffectiveWifiOnlyBackgroundSync,
  isSampleSandboxActive,
  loadPipelineConfig,
} from "./pipelineConfig";
import {
  ensureRustGoogleSessionToken,
  getAndroidAuthStatus,
  getAndroidNetworkState,
  hasAndroidAuthBridge,
  isAndroidNativeRuntime,
  saveFileToAndroidGallery,
  startAndroidForegroundSync,
  stopAndroidForegroundSync,
} from "./androidNativeBridge";
import { recordProcessedPhoto } from "./processedLedger";
import { normalizeMediaStem } from "./rawPairDedupe";
import { removeOutboxItem } from "./outboxStore";

export interface OutboxWorkerContext {
  backend: BackendService;
  getPhoto: (id: string) => PhotoRecord | null;
  isCatalogReady?: () => boolean;
  isDesktop: boolean;
  onNotify?: (title: string, detail?: string, tone?: "info" | "success" | "error") => void;
}

export const FULL_QUALITY_OUTBOX_JPEG = 98;

/**
 * Returns `true` when `edits` contains any visual tone/color/crop/geometry/lens/denoise/bw/lut/mask/spot
 * change compared to `DEFAULT_EDIT_SETTINGS`. Returns `false` ONLY when completely unedited so
 * unedited full-resolution JPEGs can pass through untouched with zero recompression loss.
 */
export function hasVisualEditsForExport(edits?: Partial<EditSettings> | null): boolean {
  if (!edits) return false;
  return hasEdits(edits);
}

export async function resolveOriginalUrlToBlob(url: string, fallbackMime: string): Promise<Blob | null> {
  if (url.startsWith("data:")) {
    const comma = url.indexOf(",");
    if (comma < 0) return null;
    const header = url.slice(5, comma);
    const body = url.slice(comma + 1);
    const mimeMatch = header.match(/^([^;]+)/);
    const mime = mimeMatch?.[1] || fallbackMime;
    const isBase64 = /;base64$/i.test(header);
    try {
      if (isBase64) {
        const bin = atob(body);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) {
          bytes[i] = bin.charCodeAt(i);
        }
        return new Blob([bytes], { type: mime });
      }
      const decoded = decodeURIComponent(body);
      const bytes = new Uint8Array(decoded.length);
      for (let i = 0; i < decoded.length; i += 1) {
        bytes[i] = decoded.charCodeAt(i) & 0xff;
      }
      return new Blob([bytes], { type: mime });
    } catch {
      return null;
    }
  }
  try {
    const resp = await fetch(url);
    if (!resp.ok) return null;
    return await resp.blob();
  } catch {
    return null;
  }
}

function isCr3Photo(photo: PhotoRecord): boolean {
  return (
    (photo.format || "").trim().toLowerCase() === "cr3" ||
    /\.cr3$/i.test(photo.fileName || "")
  );
}

function isJpegPhoto(photo: PhotoRecord): boolean {
  const fmt = (photo.format || "").trim().toLowerCase();
  return fmt === "jpg" || fmt === "jpeg" || /\.jpe?g$/i.test(photo.fileName || "");
}

function hasMetadataPacketContent(packet: OriginalMetadataPacket | null): boolean {
  return Boolean(
    packet &&
      (packet.exifTiff || packet.xmpXml || packet.iccProfile || packet.iptcBlock)
  );
}

async function readBlobToUint8Array(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(new Uint8Array(reader.result));
      } else {
        reject(new Error("Failed to read Blob bytes"));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("FileReader error"));
    reader.readAsArrayBuffer(blob);
  });
}

const ORIENTATION_STUB_PREFIX = [
  0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
  0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // Big-endian TIFF header
  0x00, 0x01, // 1 IFD0 entry
  0x01, 0x12, // Tag 0x0112 Orientation
];

/**
 * Returns `true` when `bytes` is a JPEG that already contains a non-stub `APP1 Exif` segment
 * (returns `false` for bare JPEGs and for the 36-byte Orientation-only stub injected onto CR3 `trak[0]`).
 */
export function hasRealExifSegment(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let pos = 2;
  while (pos + 1 < bytes.byteLength) {
    if (bytes[pos] !== 0xff) {
      pos += 1;
      continue;
    }
    while (pos < bytes.byteLength && bytes[pos] === 0xff) pos += 1;
    if (pos >= bytes.byteLength) break;
    const marker = bytes[pos++];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }
    if (pos + 2 > bytes.byteLength) break;
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    if (segLen < 2 || pos + segLen > bytes.byteLength) break;
    const payloadStart = pos + 2;
    const payloadLen = segLen - 2;
    if (
      marker === 0xe1 &&
      payloadLen >= 4 &&
      bytes[payloadStart] === 0x45 &&
      bytes[payloadStart + 1] === 0x78 &&
      bytes[payloadStart + 2] === 0x69 &&
      bytes[payloadStart + 3] === 0x66
    ) {
      // Detect the synthetic 36-byte (segLen = 0x22) Orientation-only CR3 stub
      if (segLen === 0x22 && payloadLen >= ORIENTATION_STUB_PREFIX.length) {
        let isStub = true;
        for (let i = 0; i < ORIENTATION_STUB_PREFIX.length; i += 1) {
          if (bytes[payloadStart + i] !== ORIENTATION_STUB_PREFIX[i]) {
            isStub = false;
            break;
          }
        }
        if (isStub) {
          pos += segLen;
          continue;
        }
      }
      return true;
    }
    pos += segLen;
  }
  return false;
}

export async function renderBrowserEditedJpeg(
  photo: PhotoRecord,
  backend: BackendService,
  quality: number = FULL_QUALITY_OUTBOX_JPEG
): Promise<Blob> {
  // 1. Prefer full-resolution original/hydrated source over the 2048px preview (export mode: no 4096px zoom cap!)
  const fullRes = backend.getPhotoFullResPreview
    ? await backend.getPhotoFullResPreview(photo.id, { forExport: true })
    : null;

  // 2. Auth-hold guard: online Google Drive photos must never silently downgrade to 2048px
  //    when the OAuth token expired.
  const isOnline = typeof navigator === "undefined" || navigator.onLine !== false;
  if (fullRes?.fullResStatus === "needs_google_auth" && isOnline) {
    throw new Error("Google sign-in expired — tap Reconnect Google & Retry for full-res export");
  }

  const hasValidFullRes = Boolean(
    fullRes?.dataUrl && !fullRes.dataUrl.startsWith("data:image/svg+xml")
  );

  // Load preserved full binary metadata packet (EXIF TIFF, XMP, ICC, IPTC)
  let metadataPacket: OriginalMetadataPacket | null = backend.getPhotoOriginalMetadata
    ? await backend.getPhotoOriginalMetadata(photo.id)
    : null;

  // 3. Zero-recompression passthrough for completely unedited full-resolution JPEGs / CR3 trak[0]:
  //    - Native camera JPEGs that already have full EXIF return 100% byte-for-byte untouched.
  //    - Bare Canon .CR3 trak[0] JPEGs (or JPEGs without full EXIF) splice full preserved
  //      EXIF/GPS/XMP/ICC with ZERO pixel re-encoding while keeping source orientation intact!
  if (
    hasValidFullRes &&
    fullRes!.mimeType === "image/jpeg" &&
    !hasVisualEditsForExport(photo.edits)
  ) {
    const rawBlob = await resolveOriginalUrlToBlob(fullRes!.dataUrl, "image/jpeg");
    if (rawBlob && rawBlob.size > 0) {
      const normalizedRawBlob =
        rawBlob.type === "image/jpeg" ? rawBlob : new Blob([rawBlob], { type: "image/jpeg" });
      const rawBytes = await readBlobToUint8Array(normalizedRawBlob);
      const isCr3 = isCr3Photo(photo);
      const hasRealExif = hasRealExifSegment(rawBytes);
      if (!isCr3 && hasRealExif) {
        return normalizedRawBlob;
      }
      // Only fall back to extracting from rawBytes when it carries a real EXIF segment
      // (ignore the 36-byte Orientation-only CR3 stub so it never suppresses minimal EXIF fallback).
      if (!hasMetadataPacketContent(metadataPacket) && hasRealExif) {
        const extracted = extractOriginalMetadataPacket(rawBytes, photo.fileName);
        if (hasMetadataPacketContent(extracted)) {
          metadataPacket = extracted;
        }
      }
      const preserveSourceOrientation = isCr3 || isJpegPhoto(photo);
      const codedDims = sniffImageDimensions(rawBytes);
      const fallbackOrientation = readJpegExifOrientation(rawBytes) ?? 1;
      return splicePreservedMetadataIntoJpegBlob(normalizedRawBlob, metadataPacket, {
        photo,
        outWidth: preserveSourceOrientation ? codedDims?.width : fullRes!.width || photo.width,
        outHeight: preserveSourceOrientation ? codedDims?.height : fullRes!.height || photo.height,
        forceOrientation1: !preserveSourceOrientation,
        fallbackOrientation,
        colorSpacePolicy: "preserve_source",
      });
    }
  }

  // 4. Full-res full-quality WebGL2 render for edited photos (or RAW/HEIC/PNG),
  //    falling back to getPhotoPreview only when no full-res source is available.
  let sourceUrl = hasValidFullRes ? fullRes!.dataUrl : "";
  let fallbackW = (hasValidFullRes ? fullRes?.width : undefined) || photo.width || 1200;
  let fallbackH = (hasValidFullRes ? fullRes?.height : undefined) || photo.height || 800;

  // If metadata packet wasn't persisted yet and fullRes is a JPEG, extract metadata directly from it
  if (!hasMetadataPacketContent(metadataPacket) && hasValidFullRes && fullRes!.mimeType === "image/jpeg") {
    const srcBlob = await resolveOriginalUrlToBlob(fullRes!.dataUrl, "image/jpeg");
    if (srcBlob && srcBlob.size > 4) {
      try {
        const srcBytes = await readBlobToUint8Array(srcBlob);
        if (hasRealExifSegment(srcBytes)) {
          const extracted = extractOriginalMetadataPacket(srcBytes, photo.fileName);
          if (hasMetadataPacketContent(extracted)) {
            metadataPacket = extracted;
          }
        }
      } catch {
        // ignore extraction errors
      }
    }
  }

  if (!sourceUrl) {
    const prev = await backend.getPhotoPreview(photo.id);
    if (!prev?.dataUrl || prev.dataUrl.startsWith("data:image/svg+xml")) {
      throw new Error("Preview image unavailable for export");
    }
    sourceUrl = prev.dataUrl;
    fallbackW = prev.width || fallbackW;
    fallbackH = prev.height || fallbackH;
  }

  const clampedQuality = Math.max(60, Math.min(100, quality || FULL_QUALITY_OUTBOX_JPEG));
  const rendered = await renderEditedBlob(
    sourceUrl,
    photo.edits,
    "jpeg",
    clampedQuality,
    null,
    { width: fallbackW, height: fallbackH }
  );
  return splicePreservedMetadataIntoJpegBlob(rendered.blob, metadataPacket, {
    photo,
    outWidth: rendered.width,
    outHeight: rendered.height,
    forceOrientation1: true,
    colorSpacePolicy: "srgb",
  });
}

export function classifyTransientOutboxError(
  message: string
): "offline" | "auth" | null {
  if (/no longer in catalog|cloudflare worker url|local export folder|preview image unavailable|unsupported/i.test(message)) {
    return null;
  }
  if (/401|unauthorized|token.*expired|sign-in.*expired|reconnect google/i.test(message)) {
    return "auth";
  }
  if (/failed to fetch|networkerror|load failed|net::err|timeout|econnreset|offline|HTTP 429|HTTP 50[0234]/i.test(message)) {
    return "offline";
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "offline";
  return null;
}

export function getCloudUploadHoldReason(
  destKind: PipelineDestinationKind,
  isDesktop: boolean,
  force?: boolean
): "offline" | "metered" | "auth" | null {
  if (destKind !== "google_photos" || isSampleSandboxActive()) return null;
  if (isAndroidNativeRuntime()) {
    const net = getAndroidNetworkState();
    if (!net.isOnline) return "offline";
    const cfg = loadPipelineConfig(true);
    if (!force && getEffectiveWifiOnlyBackgroundSync(cfg) && !net.isUnmeteredWifi) {
      return "metered";
    }
    if (hasAndroidAuthBridge() && !getAndroidAuthStatus()?.connected) {
      return "auth";
    }
    return null;
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "offline";
  if (!force && isSlowOrMeteredConnection()) return "metered";
  if (!isDesktop && !getValidGoogleAccessToken()) return "auth";
  return null;
}

export async function executeOutboxDelivery(
  item: OutboxItem,
  ctx: OutboxWorkerContext,
  updateItem: (photoId: string, patch: Partial<OutboxItem>) => void,
  isStillActive: (photoId: string, runId: number) => boolean,
  computeEditHash: (edits: unknown) => string,
  opts?: { force?: boolean; runId?: number; signal?: AbortSignal }
): Promise<void> {
  const runId = opts?.runId ?? item.deliveryRunId ?? 0;
  if (!isStillActive(item.photoId, runId)) return;
  const photo = ctx.getPhoto(item.photoId);
  if (!photo) {
    updateItem(item.photoId, { status: "failed", lastError: "Photo no longer in catalog" });
    return;
  }
  // P0-4 safety invariant: rejected or unflagged photos must NEVER upload or export!
  if (photo.flag !== "pick") {
    if (item.status !== "delivered") {
      removeOutboxItem(item.photoId);
    }
    return;
  }

  const renderedHash = computeEditHash(photo.edits);
  const cfg = loadPipelineConfig(ctx.isDesktop);
  const destKind: PipelineDestinationKind = cfg.destination?.kind ?? item.destinationKind;
  const destAlbum = cfg.destination?.albumTitle ?? "DarkKnight";
  const destQuality =
    !cfg.destination?.quality || cfg.destination.quality === 92
      ? FULL_QUALITY_OUTBOX_JPEG
      : cfg.destination.quality;

  // Hold cloud deliveries cleanly offline / on metered cellular / when Google auth expired —
  // never burn battery rendering JPEGs or turn offline travel keepers into red failures!
  const holdReason = getCloudUploadHoldReason(destKind, ctx.isDesktop, opts?.force);
  if (holdReason) {
    updateItem(item.photoId, {
      status: "queued",
      waitingReason: holdReason,
      lastError: null,
      editHash: renderedHash,
    });
    return;
  }

  // Sample sandbox mode: simulate instant clean delivery without touching cloud or disk
  if (isSampleSandboxActive()) {
    updateItem(item.photoId, { status: "rendering", attempts: item.attempts + 1, editHash: renderedHash });
    await new Promise((r) => setTimeout(r, 250));
    if (!isStillActive(item.photoId, runId)) return;
    const latestSandbox = ctx.getPhoto(item.photoId);
    if (!latestSandbox || latestSandbox.flag !== "pick") {
      removeOutboxItem(item.photoId);
      return;
    }
    updateItem(item.photoId, {
      status: "delivered",
      deliveredAt: new Date().toISOString(),
      editHash: renderedHash,
      lastError: null,
    });
    return;
  }

  updateItem(item.photoId, {
    status: "rendering",
    waitingReason: null,
    attempts: item.attempts + 1,
    editHash: renderedHash,
    lastError: null,
  });

  try {
    if (ctx.isDesktop && destKind === "google_photos") {
      if (typeof ctx.backend.publishPhotosToGooglePhotos !== "function") {
        throw new Error("Google Photos publisher unavailable");
      }
      const androidNative = isAndroidNativeRuntime();
      if (androidNative) {
        startAndroidForegroundSync(
          "DarkKnight Wi-Fi Sync",
          `Uploading ${photo.fileName}…`,
          0,
          1
        );
      }
      try {
        if (androidNative && hasAndroidAuthBridge()) {
          const pushToken = ctx.backend.setGoogleSessionToken
            ? (p: { accessToken: string; expiresInSec?: number }) =>
                ctx.backend.setGoogleSessionToken!(p)
            : undefined;
          await ensureRustGoogleSessionToken(false, pushToken);
        }
        updateItem(item.photoId, { status: "uploading" });
        const res = await ctx.backend.publishPhotosToGooglePhotos({
          photoIds: [photo.id],
          format: cfg.destination?.format ?? "ultraHdrJpeg",
          quality: destQuality,
          albumTitle: destAlbum,
          writeXmpSidecars: cfg.destination?.writeXmpSidecar ?? true,
          skipUnchanged: false,
        });
        if (!isStillActive(item.photoId, runId)) return;
        const first = res.items?.[0];
        if (!first?.ok) {
          throw new Error(first?.error || "Google Photos upload failed");
        }
        updateItem(item.photoId, {
          status: "delivered",
          deliveredAt: new Date().toISOString(),
          editHash: renderedHash,
          remoteMediaId: first.mediaItemId ?? null,
          remoteUrl: first.productUrl ?? null,
          lastError: null,
        });
        recordProcessedPhoto(photo, "delivered", {
          destinationKind: "google_photos",
          editHash: renderedHash,
          sourceUid: photo.sourceUid ?? null,
        });
        return;
      } finally {
        if (androidNative) {
          stopAndroidForegroundSync();
        }
      }
    }

    // Android Native Tauri path: render full-res 4:4:4 JPEG / Ultra HDR JPEG + full EXIF/GPS/XMP/ICC
    // in native Rust and stream directly into Android MediaStore (`Pictures/DarkKnight`) — UNLIMITED batch, zero share-sheet cap!
    if (
      ctx.isDesktop &&
      isAndroidNativeRuntime() &&
      (destKind === "mobile_share" || destKind === "local_folder") &&
      typeof ctx.backend.exportPhotoToTemp === "function"
    ) {
      updateItem(item.photoId, { status: "uploading" });
      const stem = normalizeMediaStem(photo.fileName) || photo.id.slice(0, 8);
      const fmt = cfg.destination?.format ?? "jpeg";
      const ext = fmt === "webp" ? "webp" : fmt === "hdrAvif" ? "avif" : "jpg";
      const mime = fmt === "webp" ? "image/webp" : fmt === "hdrAvif" ? "image/avif" : "image/jpeg";
      const tempRes = await ctx.backend.exportPhotoToTemp(photo.id, {
        format: fmt,
        quality: destQuality,
        includeExif: true,
        colorSpace: "srgb",
      });
      if (!isStillActive(item.photoId, runId)) return;
      const saved = await saveFileToAndroidGallery({
        srcPath: tempRes.outputPath,
        displayName: `${stem}_edited.${ext}`,
        mimeType: mime,
        albumSubdir: destAlbum || "DarkKnight",
      });
      if (!isStillActive(item.photoId, runId)) return;
      updateItem(item.photoId, {
        status: "delivered",
        waitingReason: null,
        deliveredAt: new Date().toISOString(),
        editHash: renderedHash,
        exportedPath: `${saved.relativePath}/${saved.displayName}`,
        lastError: null,
      });
      recordProcessedPhoto(photo, "delivered", {
        destinationKind: destKind,
        editHash: renderedHash,
        sourceUid: photo.sourceUid ?? null,
      });
      return;
    }

    if (ctx.isDesktop && destKind === "local_folder") {
      const outputDir = cfg.destination?.outputDir?.trim();
      if (!outputDir) {
        throw new Error("Pick a Local Export Folder in Pipeline settings first");
      }
      updateItem(item.photoId, { status: "uploading" });
      const stem = normalizeMediaStem(photo.fileName) || photo.id.slice(0, 8);
      const fmt = cfg.destination?.format ?? "ultraHdrJpeg";
      const ext = fmt === "webp" ? "webp" : fmt === "hdrAvif" ? "avif" : "jpg";
      const sep = outputDir.includes("\\") ? "\\" : "/";
      const cleanDir = outputDir.replace(/[\\/]+$/, "");
      const outPath = `${cleanDir}${sep}${stem}_edited.${ext}`;
      const res = await ctx.backend.exportPhoto(photo.id, {
        format: fmt,
        quality: destQuality,
        outputPath: outPath,
        includeExif: true,
      });
      if (!isStillActive(item.photoId, runId)) return;
      updateItem(item.photoId, {
        status: "delivered",
        deliveredAt: new Date().toISOString(),
        editHash: renderedHash,
        exportedPath: res.outputPath,
        lastError: null,
      });
      recordProcessedPhoto(photo, "delivered", {
        destinationKind: "local_folder",
        editHash: renderedHash,
        sourceUid: photo.sourceUid ?? null,
      });
      return;
    }

    // Browser / iPhone PWA path: render edited JPEG via WebGL/WASM
    const jpegBlob = await renderBrowserEditedJpeg(photo, ctx.backend, destQuality);
    if (!isStillActive(item.photoId, runId)) return;
    // Check if user rejected/unflagged or edited the photo while it was rendering!
    const latest = ctx.getPhoto(item.photoId);
    if (!latest || latest.flag !== "pick") {
      removeOutboxItem(item.photoId);
      return;
    }
    if (computeEditHash(latest.edits) !== renderedHash) {
      updateItem(item.photoId, {
        status: "queued",
        waitingReason: null,
        editHash: computeEditHash(latest.edits),
        renderedBlobKey: null,
      });
      return;
    }

    const stem = normalizeMediaStem(photo.fileName) || photo.id.slice(0, 8);
    const exportName = `${stem}_edited.jpg`;

    if (destKind === "google_photos") {
      const proxyUrl = getCloudflareProxyUrl();
      if (!proxyUrl) {
        throw new Error("Set your Cloudflare Worker URL in Pipeline → Destination");
      }
      const token = getValidGoogleAccessToken();
      if (!token) {
        throw new Error("Google sign-in expired — tap Reconnect Google & Retry in Outbox");
      }
      updateItem(item.photoId, { status: "uploading" });
      const pub = await publishBlobViaCloudflareProxy(
        proxyUrl,
        token,
        jpegBlob,
        exportName,
        "Edited with DarkKnight",
        fetch,
        destAlbum,
        opts?.signal
      );
      if (!isStillActive(item.photoId, runId)) return;
      updateItem(item.photoId, {
        status: "delivered",
        waitingReason: null,
        deliveredAt: new Date().toISOString(),
        editHash: renderedHash,
        remoteMediaId: pub.mediaItemId,
        remoteUrl: pub.productUrl,
        lastError: null,
      });
      recordProcessedPhoto(photo, "delivered", {
        destinationKind: "google_photos",
        editHash: renderedHash,
        sourceUid: photo.sourceUid ?? null,
      });
      // Free 30 MB RAW original from IDB once safely uploaded (ONLY for cloud-backed Drive photos!)
      const postPhoto = ctx.getPhoto(item.photoId);
      if (!postPhoto || computeEditHash(postPhoto.edits) === renderedHash) {
        void reclaimProcessedPhotoCache(photo.id, {
          isCloudBacked: Boolean(photo.sourceUid?.startsWith("gdrive:")),
        });
      }
      return;
    }

    // Mobile PWA local delivery (`mobile_share`): store pre-rendered JPEG in IDB + RAM LRU for 0ms 1-tap Share Sheet!
    const blobKey = `outbox:${photo.id}`;
    await saveOutboxBlobToIdb(blobKey, jpegBlob);
    if (!isStillActive(item.photoId, runId)) {
      void deleteOutboxBlobFromIdb(blobKey);
      return;
    }
    updateItem(item.photoId, {
      status: "ready_to_share",
      waitingReason: null,
      editHash: renderedHash,
      renderedBlobKey: blobKey,
      lastError: null,
    });
  } catch (err) {
    const isAbort = err instanceof DOMException && err.name === "AbortError";
    if (isAbort && (opts?.signal?.aborted || !isStillActive(item.photoId, runId))) return;
    if (!isStillActive(item.photoId, runId)) return;
    const message = isAbort ? "Upload interrupted — will retry on Wi-Fi" : err instanceof Error ? err.message : String(err);
    const classified = classifyTransientOutboxError(message);
    const transient =
      destKind === "google_photos"
        ? isAbort
          ? "offline"
          : classified
        : classified === "auth"
          ? "auth"
          : null;
    if (transient === "auth") {
      invalidateGoogleAccessTokenInRam("Google session expired — tap Reconnect", getValidGoogleAccessToken() ?? undefined);
    }
    if (transient) {
      updateItem(item.photoId, {
        status: "queued",
        waitingReason: transient,
        lastError: null,
      });
      return;
    }
    updateItem(item.photoId, {
      status: "failed",
      waitingReason: null,
      lastError: message,
    });
  }
}
