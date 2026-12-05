import React from "react";
import {
  CheckCircle2,
  Cloud,
  CloudDownload,
  FolderOpen,
  HardDrive,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import type { GooglePhotosPickerSession } from "../types/ipc";
import type { DriveMediaFile } from "../services/googleDriveWebImport";

export interface ImportSourceCardsProps {
  isDesktop: boolean;
  isConnected: boolean;
  vaultFolder: string | null;
  cfProxyUrl: string;
  webPhotosToken: string;
  onWebPhotosTokenChange: (val: string) => void;
  pickerSession: GooglePhotosPickerSession | null;
  importingPicker: boolean;
  busyCard: "photos" | "drive" | "local" | null;
  driveFolderName: string;
  onDriveFolderNameChange: (val: string) => void;
  driveAccessToken: string;
  onDriveAccessTokenChange: (val: string) => void;
  driveFiles: readonly DriveMediaFile[];
  onStartGooglePhotosPicker: () => void;
  onFinishPickerImport: () => void;
  onCancelPicker: () => void;
  onDesktopVaultSync: () => void;
  onWebDriveScan: () => void;
  onWebDriveImport: () => void;
  onLocalImport: () => void;
  onLoadDemo: () => void;
}

export const ImportSourceCards: React.FC<ImportSourceCardsProps> = ({
  isDesktop,
  isConnected,
  vaultFolder,
  cfProxyUrl,
  webPhotosToken,
  onWebPhotosTokenChange,
  pickerSession,
  importingPicker,
  busyCard,
  driveFolderName,
  onDriveFolderNameChange,
  driveAccessToken,
  onDriveAccessTokenChange,
  driveFiles,
  onStartGooglePhotosPicker,
  onFinishPickerImport,
  onCancelPicker,
  onDesktopVaultSync,
  onWebDriveScan,
  onWebDriveImport,
  onLocalImport,
  onLoadDemo,
}) => (
  <div className="import-hub-grid">
    <section
      className="import-source-card"
      data-testid="import-card-google-photos"
    >
      <div className="import-source-head">
        <Cloud size={18} className="import-source-icon is-photos" />
        <span className="import-source-badge">Auto .CR3 Upgrade</span>
      </div>
      <h4>Google Photos</h4>
      <p>
        Pick recent shots via the official Google Photos Picker. Matches against
        your Drive Vault to import 14-bit <code>.CR3</code> RAWs when present.
      </p>
      {!isDesktop && cfProxyUrl && (
        <div className="import-drive-inputs">
          <input
            type="password"
            className="dk-input"
            data-testid="input-web-photos-token"
            autoComplete="off"
            spellCheck={false}
            value={webPhotosToken}
            onChange={(e) => onWebPhotosTokenChange(e.target.value)}
            placeholder="Google Photos OAuth token (RAM only)"
            aria-label="Google Photos access token"
          />
        </div>
      )}
      <div className="import-source-actions">
        {pickerSession ? (
          <>
            {!isDesktop && pickerSession.pickerUri.startsWith("https://") && (
              <a
                href={pickerSession.pickerUri}
                target="_blank"
                rel="noopener noreferrer"
                className="dk-btn dk-btn-secondary"
                data-testid="link-open-picker-tab"
              >
                Open Picker
              </a>
            )}
            <button
              type="button"
              data-testid="btn-import-picker-now"
              className="dk-btn dk-btn-primary"
              disabled={importingPicker}
              onClick={onFinishPickerImport}
            >
              <CheckCircle2 size={14} />
              <span>{importingPicker ? "Importing..." : "Import Selected"}</span>
            </button>
            <button
              type="button"
              data-testid="btn-cancel-picker"
              className="dk-btn dk-btn-secondary"
              disabled={importingPicker}
              onClick={onCancelPicker}
            >
              Cancel
            </button>
          </>
        ) : (
          <button
            type="button"
            data-testid="btn-import-google-photos"
            className="dk-btn dk-btn-primary"
            disabled={busyCard !== null}
            onClick={onStartGooglePhotosPicker}
          >
            <CloudDownload size={14} />
            <span>
              {isDesktop
                ? isConnected
                  ? "Open Google Photos Picker"
                  : "Connect Google Photos"
                : cfProxyUrl
                  ? "Open Google Photos Picker"
                  : "Setup Cloudflare Proxy"}
            </span>
          </button>
        )}
      </div>
    </section>

    <section
      className="import-source-card"
      data-testid="import-card-google-drive"
    >
      <div className="import-source-head">
        <HardDrive size={18} className="import-source-icon is-drive" />
        <span className="import-source-badge is-raw">Prefers .CR3 RAW</span>
      </div>
      <h4>Google Drive / image.canon</h4>
      {isDesktop ? (
        <>
          <p>
            Pulls new 14-bit <code>.CR3</code> RAWs directly from your mounted
            Google Drive Negative Vault — originals stay untouched.
          </p>
          {vaultFolder && (
            <div className="import-vault-path truncate">{vaultFolder}</div>
          )}
          <div className="import-source-actions">
            <button
              type="button"
              data-testid="btn-import-drive-sync"
              className="dk-btn dk-btn-primary"
              disabled={busyCard !== null}
              onClick={onDesktopVaultSync}
            >
              <RefreshCw
                size={14}
                className={busyCard === "drive" ? "spin" : ""}
              />
              <span>
                {vaultFolder ? "Sync Drive Vault Now" : "Link Drive Vault Folder"}
              </span>
            </button>
          </div>
        </>
      ) : (
        <>
          <p>
            Direct browser-CORS Drive import (zero server). Deduplicates RAW+JPEG
            pairs to pull <code>.CR3</code> originals straight to iPhone/web.
          </p>
          <div className="import-drive-inputs">
            <input
              type="text"
              className="dk-input"
              data-testid="input-drive-folder"
              value={driveFolderName}
              onChange={(e) => onDriveFolderNameChange(e.target.value)}
              placeholder="Folder name (e.g. image.canon)"
              aria-label="Google Drive folder name"
            />
            <input
              type="password"
              className="dk-input"
              data-testid="input-drive-token"
              autoComplete="off"
              spellCheck={false}
              value={driveAccessToken}
              onChange={(e) => onDriveAccessTokenChange(e.target.value)}
              placeholder="Google Drive OAuth token (RAM only)"
              aria-label="Google Drive access token"
            />
          </div>
          <div className="import-source-actions">
            <button
              type="button"
              data-testid="btn-scan-web-drive"
              className="dk-btn dk-btn-secondary"
              disabled={busyCard !== null}
              onClick={onWebDriveScan}
            >
              <RefreshCw size={13} />
              <span>Scan Drive</span>
            </button>
            {driveFiles.length > 0 && (
              <button
                type="button"
                data-testid="btn-import-web-drive"
                className="dk-btn dk-btn-primary"
                disabled={busyCard !== null}
                onClick={onWebDriveImport}
              >
                <CloudDownload size={13} />
                <span>Import {Math.min(20, driveFiles.length)}</span>
              </button>
            )}
          </div>
        </>
      )}
    </section>

    <section className="import-source-card" data-testid="import-card-local">
      <div className="import-source-head">
        <FolderOpen size={18} className="import-source-icon is-local" />
        <span className="import-source-badge">Instant Offline</span>
      </div>
      <h4>{isDesktop ? "Local Folder / SD Card" : "Device / iPhone Photos"}</h4>
      <p>
        Import Canon <code>.CR3</code>, DNG, HEIC, or JPEG files directly from
        your {isDesktop ? "disk or camera card" : "iPhone Photos or Files app"}.
      </p>
      <div className="import-source-actions">
        <button
          type="button"
          data-testid="btn-import-local-source"
          className="dk-btn dk-btn-primary"
          disabled={busyCard !== null}
          onClick={onLocalImport}
        >
          <FolderOpen size={14} />
          <span>{isDesktop ? "Choose Folder" : "Pick Photos / .CR3"}</span>
        </button>
        {!isDesktop && (
          <button
            type="button"
            data-testid="btn-import-hub-demo"
            className="dk-btn dk-btn-secondary"
            disabled={busyCard !== null}
            onClick={onLoadDemo}
          >
            <Sparkles size={13} />
            <span>Demo</span>
          </button>
        )}
      </div>
    </section>
  </div>
);
