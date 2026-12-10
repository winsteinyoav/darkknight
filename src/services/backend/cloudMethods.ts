import type {
  CloudVaultSettings,
  DriveCacheEvictResult,
  DriveCacheStats,
  DriveSyncResult,
  DriveTrashResult,
  GoogleOAuthClientImportResult,
  GooglePhotosAuthStatus,
  GooglePhotosPickerImportResult,
  GooglePhotosPickerSession,
  GooglePhotosPublishOptions,
  GooglePhotosPublishResult,
  ImportFolderResult,
  PhotoPublishStatusItem,
  SmartRelinkResult,
} from "../../types/ipc";
import type { BrowserBackendState } from "./browserState";
import { renderEditedBlob } from "../../engine/blobExporter";
import { getCloudflareProxyUrl, publishBlobViaCloudflareProxy } from "../cloudflareBridge";
import { getValidGoogleAccessToken } from "../googleWebAuth";

const DEFAULT_CLOUD_SETTINGS: CloudVaultSettings = {
  vaultFolder: null,
  autoSyncVaultOnStartup: true,
  autoWriteXmpOnPublish: true,
  googleClientId: null,
  defaultAlbumTitle: "DarkKnight",
  defaultPublishFormat: "ultraHdrJpeg",
};

const BROWSER_CLOUD_SETTINGS_KEY = "darkknight_cloud_settings_v1";

function simpleEditHash(edits: unknown): string {
  const raw = JSON.stringify(edits ?? {});
  let h = 2166136261 >>> 0;
  for (let i = 0; i < raw.length; i += 1) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function isAllowedGoogleUrl(url: string): boolean {
  const trimmed = url.trim();
  return (
    (trimmed.startsWith("https://accounts.google.com/") ||
      trimmed.startsWith("https://photos.google.com/") ||
      trimmed.startsWith("https://photospicker.google.com/")) &&
    !/["'\r\n]/.test(trimmed)
  );
}

export function createTauriCloudMethods(
  invokeCmd: <T>(command: string, args?: Record<string, unknown>) => Promise<T>
) {
  return {
    async getCloudSettings(): Promise<CloudVaultSettings> {
      return invokeCmd<CloudVaultSettings>("get_cloud_settings");
    },

    async saveCloudSettings(settings: CloudVaultSettings): Promise<CloudVaultSettings> {
      return invokeCmd<CloudVaultSettings>("save_cloud_settings", { settings });
    },

    async listPhotoPublishStates(): Promise<PhotoPublishStatusItem[]> {
      return invokeCmd<PhotoPublishStatusItem[]>("list_photo_publish_states");
    },

    async getGooglePhotosAuthStatus(): Promise<GooglePhotosAuthStatus> {
      return invokeCmd<GooglePhotosAuthStatus>("get_google_photos_auth_status");
    },

    async saveGooglePhotosCredentials(
      clientId: string,
      clientSecret?: string | null
    ): Promise<GooglePhotosAuthStatus> {
      return invokeCmd<GooglePhotosAuthStatus>("save_google_photos_credentials", {
        clientId,
        clientSecret: clientSecret ?? null,
      });
    },

    async connectGooglePhotos(
      clientId: string,
      clientSecret?: string | null
    ): Promise<GooglePhotosAuthStatus> {
      return invokeCmd<GooglePhotosAuthStatus>("connect_google_photos", {
        clientId,
        clientSecret: clientSecret ?? null,
      });
    },

    async disconnectGooglePhotos(): Promise<GooglePhotosAuthStatus> {
      return invokeCmd<GooglePhotosAuthStatus>("disconnect_google_photos");
    },

    async publishPhotosToGooglePhotos(
      options: GooglePhotosPublishOptions
    ): Promise<GooglePhotosPublishResult> {
      return invokeCmd<GooglePhotosPublishResult>("publish_photos_to_google_photos", {
        options,
      });
    },

    async syncDriveVaultFolder(): Promise<ImportFolderResult> {
      return invokeCmd<ImportFolderResult>("sync_drive_vault_folder");
    },

    async relinkExportedFile(filePath: string): Promise<SmartRelinkResult> {
      return invokeCmd<SmartRelinkResult>("relink_exported_file", { filePath });
    },

    async pickRelinkFile(): Promise<string | null> {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({
        directory: false,
        multiple: false,
        title: "Pick Exported JPEG / Image to Relink to RAW Master",
        filters: [
          {
            name: "Images",
            extensions: ["jpg", "jpeg", "avif", "png", "webp"],
          },
        ],
      });
      return typeof selected === "string" && selected.length > 0 ? selected : null;
    },

    async openGoogleUrl(url: string): Promise<void> {
      if (!isAllowedGoogleUrl(url)) {
        throw new Error("Refused to open non-Google external URL");
      }
      await invokeCmd<void>("open_google_url", { url });
    },

    async createGooglePhotosPickerSession(
      openBrowser = true
    ): Promise<GooglePhotosPickerSession> {
      return invokeCmd<GooglePhotosPickerSession>(
        "create_google_photos_picker_session",
        { openBrowser }
      );
    },

    async pollGooglePhotosPickerSession(
      sessionId: string
    ): Promise<GooglePhotosPickerSession> {
      return invokeCmd<GooglePhotosPickerSession>(
        "poll_google_photos_picker_session",
        { sessionId }
      );
    },

    async importGooglePhotosPickerSession(
      sessionId: string
    ): Promise<GooglePhotosPickerImportResult> {
      return invokeCmd<GooglePhotosPickerImportResult>(
        "import_google_photos_picker_session",
        { sessionId }
      );
    },

    async setGoogleSessionToken(params: {
      accessToken: string;
      expiresInSec?: number;
    }): Promise<void> {
      await invokeCmd<void>("set_google_session_token", {
        accessToken: params.accessToken,
        expiresInSec: params.expiresInSec ?? 3600,
      });
    },

    async importGoogleOAuthClientJson(
      jsonContent: string
    ): Promise<GoogleOAuthClientImportResult> {
      return invokeCmd<GoogleOAuthClientImportResult>(
        "import_google_oauth_client_json",
        { jsonContent }
      );
    },

    async syncGoogleDriveSource(params: {
      folderName: string;
      accessToken: string;
      maxFiles?: number;
      maxCacheBytes?: number;
    }): Promise<DriveSyncResult> {
      return invokeCmd<DriveSyncResult>("sync_google_drive_source", {
        folderName: params.folderName,
        accessToken: params.accessToken,
        maxFiles: params.maxFiles ?? null,
        maxCacheBytes: params.maxCacheBytes ?? null,
      });
    },

    async trashGoogleDrivePhotos(params: {
      photoIds: string[];
      accessToken: string;
    }): Promise<DriveTrashResult> {
      return invokeCmd<DriveTrashResult>("trash_google_drive_photos", {
        photoIds: params.photoIds,
        accessToken: params.accessToken,
      });
    },

    async getDriveCacheStats(): Promise<DriveCacheStats> {
      return invokeCmd<DriveCacheStats>("get_drive_cache_stats");
    },

    async evictDriveCache(targetMaxBytes: number): Promise<DriveCacheEvictResult> {
      return invokeCmd<DriveCacheEvictResult>("evict_drive_cache", {
        targetMaxBytes: Math.max(0, Math.floor(targetMaxBytes)),
      });
    },
  };
}

export function createBrowserCloudMethods(state: BrowserBackendState) {
  let settings: CloudVaultSettings = { ...DEFAULT_CLOUD_SETTINGS };
  try {
    const raw =
      typeof window !== "undefined"
        ? window.localStorage?.getItem(BROWSER_CLOUD_SETTINGS_KEY)
        : null;
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CloudVaultSettings>;
      settings = { ...DEFAULT_CLOUD_SETTINGS, ...parsed };
    }
  } catch {
    // Ignore storage read issues in restricted browser contexts
  }

  let connected = false;
  let hasSecret = false;
  const publishMap = new Map<string, PhotoPublishStatusItem>();

  const persistSettings = () => {
    try {
      if (typeof window !== "undefined") {
        window.localStorage?.setItem(
          BROWSER_CLOUD_SETTINGS_KEY,
          JSON.stringify(settings)
        );
      }
    } catch {
      // Ignore quota errors for optional browser preview settings
    }
  };

  const makeAuthStatus = (): GooglePhotosAuthStatus => ({
    connected,
    hasClientConfig: Boolean(settings.googleClientId && hasSecret),
    clientId: settings.googleClientId,
    scopes: [
      "https://www.googleapis.com/auth/photoslibrary.appendonly",
      "https://www.googleapis.com/auth/photoslibrary.readonly.appcreateddata",
      "https://www.googleapis.com/auth/photospicker.mediaitems.readonly",
    ],
    tokenStorage: connected ? "Browser Session Preview" : "Not Connected",
  });

  return {
    async getCloudSettings(): Promise<CloudVaultSettings> {
      return { ...settings };
    },

    async saveCloudSettings(next: CloudVaultSettings): Promise<CloudVaultSettings> {
      settings = {
        vaultFolder: next.vaultFolder?.trim() ? next.vaultFolder.trim() : null,
        autoSyncVaultOnStartup: Boolean(next.autoSyncVaultOnStartup),
        autoWriteXmpOnPublish: Boolean(next.autoWriteXmpOnPublish),
        googleClientId: next.googleClientId?.trim() ? next.googleClientId.trim() : null,
        defaultAlbumTitle: next.defaultAlbumTitle?.trim()
          ? next.defaultAlbumTitle.trim()
          : null,
        defaultPublishFormat: next.defaultPublishFormat || "ultraHdrJpeg",
      };
      persistSettings();
      return { ...settings };
    },

    async listPhotoPublishStates(): Promise<PhotoPublishStatusItem[]> {
      await state.ensureInitialized();
      const byId = new Map(state.catalog.map((p) => [p.id, p]));
      const out: PhotoPublishStatusItem[] = [];
      for (const rec of publishMap.values()) {
        const photo = byId.get(rec.photoId);
        if (!photo) continue;
        out.push({
          ...rec,
          isModified: simpleEditHash(photo.edits) !== rec.editHash,
        });
      }
      return out;
    },

    async getGooglePhotosAuthStatus(): Promise<GooglePhotosAuthStatus> {
      return makeAuthStatus();
    },

    async saveGooglePhotosCredentials(
      clientId: string,
      clientSecret?: string | null
    ): Promise<GooglePhotosAuthStatus> {
      settings.googleClientId = clientId.trim() || null;
      if (clientSecret && clientSecret.trim().length > 0) {
        hasSecret = true;
      }
      persistSettings();
      return makeAuthStatus();
    },

    async connectGooglePhotos(
      clientId: string,
      clientSecret?: string | null
    ): Promise<GooglePhotosAuthStatus> {
      const cid = clientId.trim();
      if (!cid) throw new Error("Google OAuth Client ID is required");
      settings.googleClientId = cid;
      if (clientSecret && clientSecret.trim().length > 0) {
        hasSecret = true;
      }
      connected = true;
      persistSettings();
      return makeAuthStatus();
    },

    async disconnectGooglePhotos(): Promise<GooglePhotosAuthStatus> {
      connected = false;
      return makeAuthStatus();
    },

    async publishPhotosToGooglePhotos(
      options: GooglePhotosPublishOptions
    ): Promise<GooglePhotosPublishResult> {
      await state.ensureInitialized();
      const cfProxyUrl = getCloudflareProxyUrl();
      const gisToken = getValidGoogleAccessToken();
      const useRealCloudflare = Boolean(cfProxyUrl && gisToken);
      if (!connected && !useRealCloudflare) {
        throw new Error("Google Photos is not connected — sign in first");
      }
      const skipUnchanged = options.skipUnchanged ?? true;
      const fmt = options.format ?? "ultraHdrJpeg";
      const albumTitle = options.albumTitle?.trim() || null;
      const items: GooglePhotosPublishResult["items"] = [];
      let publishedCount = 0;
      let skippedCount = 0;
      let failedCount = 0;

      for (const pid of options.photoIds) {
        const photo = state.catalog.find((p) => p.id === pid);
        if (!photo) {
          failedCount += 1;
          items.push({
            photoId: pid,
            fileName: pid,
            ok: false,
            skipped: false,
            mediaItemId: null,
            productUrl: null,
            prevProductUrl: null,
            xmpWritten: false,
            error: "Photo not found in catalog",
          });
          continue;
        }
        const editHash = simpleEditHash(photo.edits);
        const prev = publishMap.get(pid);
        if (skipUnchanged && prev && prev.editHash === editHash) {
          skippedCount += 1;
          items.push({
            photoId: pid,
            fileName: photo.fileName,
            ok: true,
            skipped: true,
            mediaItemId: prev.mediaItemId,
            productUrl: prev.productUrl,
            prevProductUrl: prev.prevProductUrl,
            xmpWritten: false,
            error: null,
          });
          continue;
        }
        let mediaId = `gp_${pid}_${Date.now()}`;
        let productUrl = `https://photos.google.com/lr/photo/${mediaId}`;
        if (useRealCloudflare) {
          try {
            const media = await state.getImportedMediaAsync(pid);
            if (!media?.previewDataUrl) {
              throw new Error("Preview unavailable for browser publish");
            }
            const rendered = await renderEditedBlob(
              media.previewDataUrl,
              photo.edits,
              "jpeg",
              options.quality ?? 92
            );
            const stem = photo.fileName.replace(/\.[^.]+$/, "");
            const pub = await publishBlobViaCloudflareProxy(
              cfProxyUrl,
              gisToken!,
              rendered.blob,
              `${stem}_edited.jpg`,
              "Edited with DarkKnight",
              fetch,
              albumTitle
            );
            mediaId = pub.mediaItemId ?? mediaId;
            productUrl = pub.productUrl ?? productUrl;
          } catch (err) {
            failedCount += 1;
            items.push({
              photoId: pid,
              fileName: photo.fileName,
              ok: false,
              skipped: false,
              mediaItemId: null,
              productUrl: null,
              prevProductUrl: prev ? prev.productUrl : null,
              xmpWritten: false,
              error: err instanceof Error ? err.message : String(err),
            });
            continue;
          }
        }
        const prevUrl = prev ? prev.productUrl : null;
        publishMap.set(pid, {
          photoId: pid,
          provider: "google_photos",
          mediaItemId: mediaId,
          productUrl,
          albumId: albumTitle ? "alb_browser" : null,
          albumTitle,
          publishedFormat: fmt,
          editHash,
          masterUid: `dk:${pid.slice(0, 12)}`,
          publishedAt: new Date().toISOString(),
          prevProductUrl: prevUrl,
          isModified: false,
        });
        publishedCount += 1;
        items.push({
          photoId: pid,
          fileName: photo.fileName,
          ok: true,
          skipped: false,
          mediaItemId: mediaId,
          productUrl,
          prevProductUrl: prevUrl,
          xmpWritten: Boolean(options.writeXmpSidecars ?? settings.autoWriteXmpOnPublish),
          error: null,
        });
      }

      return {
        totalCount: options.photoIds.length,
        publishedCount,
        skippedCount,
        failedCount,
        albumId: albumTitle ? "alb_browser" : null,
        albumTitle,
        albumUrl: albumTitle ? "https://photos.google.com/lr/album/alb_browser" : null,
        items,
      };
    },

    async syncDriveVaultFolder(): Promise<ImportFolderResult> {
      if (!settings.vaultFolder) {
        throw new Error("Google Drive Vault folder is not configured yet");
      }
      return { importedCount: 0, skippedCount: 0, photos: [] };
    },

    async relinkExportedFile(filePath: string): Promise<SmartRelinkResult> {
      await state.ensureInitialized();
      const base = filePath.split(/[\\/]/).pop() ?? filePath;
      const stem = base
        .replace(/\.[^.]+$/, "")
        .replace(/_(edited|uhdr|hdr)$/i, "")
        .toLowerCase();
      const found = state.catalog.find((p) => {
        const pStem = p.fileName.replace(/\.[^.]+$/, "").toLowerCase();
        return pStem === stem;
      });
      if (found) {
        return {
          matched: true,
          matchedPhotoId: found.id,
          matchedFileName: found.fileName,
          matchedIsRaw: /\.(cr3|cr2|dng|nef|arw|raf|orf|rw2)$/i.test(found.fileName),
          matchTier: "exif_metadata",
          detail: `Matched filename stem to ${found.fileName}`,
        };
      }
      return {
        matched: false,
        matchedPhotoId: null,
        matchedFileName: null,
        matchedIsRaw: false,
        matchTier: "none",
        detail: "No matching master photo found in this catalog",
      };
    },

    async pickRelinkFile(): Promise<string | null> {
      return null;
    },

    async openGoogleUrl(url: string): Promise<void> {
      if (!isAllowedGoogleUrl(url)) {
        throw new Error("Refused to open non-Google external URL");
      }
      if (typeof window !== "undefined") {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    },
  };
}
