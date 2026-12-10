import React, { useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  Cloud,
  CloudUpload,
  FileJson,
  FolderOpen,
  HardDrive,
  HelpCircle,
  Loader2,
  Share2,
  Sparkles,
  Trash2,
  Wifi,
  WifiOff,
} from "lucide-react";
import { DriveSourceGuideModal } from "./DriveSourceGuideModal";
import { GoogleAppSetupGuideModal } from "./GoogleAppSetupGuideModal";
import {
  getFriendlyAndroidPathLabel,
  isAndroidNativeRuntime,
  useAndroidNetworkState,
} from "../services/androidNativeBridge";
import type { DriveCacheStats } from "../types/ipc";
import type {
  PipelineDestinationConfig,
  PipelineDestinationKind,
  PipelineSourceConfig,
  PipelineSourceKind,
} from "../types/pipeline";
import {
  BURST_SENSITIVITY_OPTIONS,
  BurstSensitivity,
  INBOX_AUTO_LOOKS,
  InboxAutoLook,
} from "../services/triageAutoEnhance";

function formatCacheMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${Math.max(1, Math.round(mb))} MB`;
}

const LOOK_DESCRIPTIONS: Record<InboxAutoLook, string> = {
  balanced: "True-to-life color, recovered highlights, and clean contrast.",
  natural: "Subtle tonal lift that preserves original camera rendering.",
  vivid: "Richer saturation and punchier midtone contrast.",
  filmic: "Soft highlight roll-off with warm cinema undertones.",
  bw: "High-acutance monochrome with deep obsidian shadows.",
};

interface GoogleAccountRowProps {
  isDesktop: boolean;
  isAndroid?: boolean;
  connected: boolean;
  googleClientId: string;
  googleClientSecret?: string;
  hasAndroidClientConfig?: boolean;
  isBundledAndroidOAuth?: boolean;
  authBusy: boolean;
  onChangeClientId: (v: string) => void;
  onBlurClientId: () => void;
  onChangeClientSecret?: (v: string) => void;
  onSaveAndroidClientConfig?: () => void;
  onImportClientSecretJson?: (jsonContent: string) => void;
  onSignIn: () => void;
  onSignOut: () => void;
}

const PipelineGoogleAccountRow: React.FC<GoogleAccountRowProps> = ({
  isDesktop,
  isAndroid = false,
  connected,
  googleClientId,
  googleClientSecret = "",
  hasAndroidClientConfig = false,
  isBundledAndroidOAuth = false,
  authBusy,
  onChangeClientId,
  onBlurClientId,
  onChangeClientSecret,
  onSaveAndroidClientConfig,
  onImportClientSecretJson,
  onSignIn,
  onSignOut,
}) => {
  const [guideOpen, setGuideOpen] = useState(false);
  const jsonInputRef = useRef<HTMLInputElement | null>(null);

  const handleJsonFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !onImportClientSecretJson) return;
    try {
      const text = await file.text();
      onImportClientSecretJson(text);
    } catch {
      // handled in parent callback
    }
  };

  const statusText = isAndroid
    ? connected
      ? "Connected · Encrypted Keystore"
      : isBundledAndroidOAuth
        ? "Tap to sign in via Chrome"
        : "Sign-in required for Drive & Photos"
    : connected
      ? isDesktop
        ? "Connected · Keychain"
        : "Connected · 60m session"
      : "Sign-in required for cloud sync";

  return (
    <div className="pipeline-subpanel pipeline-auth-panel" data-testid="pipeline-google-account-panel">
      <div className="pipeline-account-row">
        <div className="pipeline-account-meta">
          <strong>Google Account</strong>
          <span
            className={`pipeline-account-status ${connected ? "is-ok" : "is-warn"}`}
            data-testid="pipeline-google-account-status"
          >
            {connected ? (
              <Check size={12} strokeWidth={2.75} className="status-check" aria-hidden="true" />
            ) : (
              <span className="status-dot" aria-hidden="true" />
            )}
            {statusText}
          </span>
        </div>
        <div className="pipeline-account-actions">
          <button
            type="button"
            className={connected ? "dk-btn dk-btn-secondary" : "dk-btn dk-btn-accent-outline"}
            data-testid="btn-pipeline-google-signin"
            disabled={authBusy}
            onClick={onSignIn}
          >
            {authBusy ? <Loader2 size={13} className="spin" /> : <Cloud size={13} />}
            <span>
              {connected
                ? isAndroid
                  ? "Reconnect"
                  : "Refresh"
                : isAndroid && isBundledAndroidOAuth
                  ? "Sign in with Google"
                  : "Sign in"}
            </span>
          </button>
          {(isAndroid || !isDesktop) && connected && (
            <button
              type="button"
              className="pipeline-text-btn"
              data-testid="btn-pipeline-google-signout"
              onClick={onSignOut}
            >
              Sign out
            </button>
          )}
        </div>
      </div>

      {isAndroid && !isBundledAndroidOAuth && (
        <>
          <input
            ref={jsonInputRef}
            type="file"
            accept=".json,application/json"
            className="sr-only-file-input"
            data-testid="input-import-client-secret-json"
            onChange={(e) => void handleJsonFileChange(e)}
          />
          <div className="pipeline-setting-row pipeline-json-import-row">
            <div className="pipeline-setting-meta">
              <strong>1-Tap OAuth Setup</strong>
              <span>
                {hasAndroidClientConfig || googleClientId.trim()
                  ? "OAuth Client ID saved in Android Keystore."
                  : "Import Google Cloud client_secret.json without copy-pasting."}
              </span>
            </div>
            <button
              type="button"
              className="dk-btn dk-btn-secondary"
              data-testid="btn-import-client-secret-json"
              disabled={authBusy}
              onClick={() => jsonInputRef.current?.click()}
            >
              <FileJson size={13} />
              <span>Import client_secret.json</span>
            </button>
          </div>

          <details
            className="pipeline-disclosure"
            open={!hasAndroidClientConfig && !googleClientId.trim() && !connected}
          >
            <summary>
              <span className="disclosure-label-with-help">
                <span>Manual Google App ID &amp; Secret</span>
                <button
                  type="button"
                  className="pipeline-help-btn"
                  data-testid="btn-google-app-id-help"
                  aria-label="How to get your Google App ID"
                  title="How to get your Google App ID"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setGuideOpen(true);
                  }}
                >
                  <HelpCircle size={14} />
                </button>
              </span>
              <span className="disclosure-hint">
                {hasAndroidClientConfig || googleClientId.trim() ? "Configured" : "Optional"}
              </span>
            </summary>
            <div className="pipeline-disclosure-body">
              <input
                type="text"
                className="dk-input"
                data-testid="input-pipeline-google-client-id"
                value={googleClientId}
                onChange={(e) => onChangeClientId(e.target.value)}
                onBlur={onBlurClientId}
                placeholder="xxxx.apps.googleusercontent.com"
              />
              {onChangeClientSecret && (
                <input
                  type="password"
                  className="dk-input"
                  data-testid="input-pipeline-google-client-secret"
                  value={googleClientSecret}
                  onChange={(e) => onChangeClientSecret(e.target.value)}
                  onBlur={() => onSaveAndroidClientConfig?.()}
                  placeholder="Client Secret (optional)"
                />
              )}
              {onSaveAndroidClientConfig && (
                <div className="pipeline-manual-oauth-actions">
                  <button
                    type="button"
                    className="dk-btn dk-btn-secondary"
                    data-testid="btn-save-android-oauth-config"
                    onClick={onSaveAndroidClientConfig}
                  >
                    Save OAuth Config
                  </button>
                </div>
              )}
            </div>
          </details>
        </>
      )}

      {!isDesktop && !isAndroid && (
        <details className="pipeline-disclosure" open={!googleClientId.trim() && !connected}>
          <summary>
            <span className="disclosure-label-with-help">
              <span>Google App ID</span>
              <button
                type="button"
                className="pipeline-help-btn"
                data-testid="btn-google-app-id-help"
                aria-label="How to get your Google App ID"
                title="How to get your Google App ID"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setGuideOpen(true);
                }}
              >
                <HelpCircle size={14} />
              </button>
            </span>
            <span className="disclosure-hint">
              {googleClientId.trim() ? "Ready" : "Needed once"}
            </span>
          </summary>
          <div className="pipeline-disclosure-body">
            <input
              type="text"
              className="dk-input"
              data-testid="input-pipeline-google-client-id"
              value={googleClientId}
              onChange={(e) => onChangeClientId(e.target.value)}
              onBlur={onBlurClientId}
              placeholder="xxxx.apps.googleusercontent.com"
            />
            <span className="pipeline-field-hint">
              Paste your one-time ID from Google Cloud Console to enable the Google Sign-In popup.
            </span>
          </div>
        </details>
      )}
      <GoogleAppSetupGuideModal open={guideOpen} onClose={() => setGuideOpen(false)} />
    </div>
  );
};

export interface SourcesStageProps {
  isDesktop: boolean;
  draftSources: PipelineSourceConfig[];
  enabledKinds: Set<PipelineSourceKind>;
  driveFolderName: string;
  vaultFolderFallback: string | null | undefined;
  googleConnected: boolean;
  googleClientId: string;
  googleClientSecret?: string;
  hasAndroidClientConfig?: boolean;
  isBundledAndroidOAuth?: boolean;
  hasValidWebProxy: boolean;
  authBusy: boolean;
  wifiOnlyBackgroundSync?: boolean;
  maxDriveCacheGb?: number;
  driveCacheStats?: DriveCacheStats | null;
  freeingDriveCache?: boolean;
  onToggleSource: (kind: PipelineSourceKind) => void;
  onChangeDriveFolderName: (v: string) => void;
  onBlurDriveFolderName: () => void;
  onToggleWifiOnlyBackgroundSync?: (enabled: boolean) => void;
  onChangeMaxDriveCacheGb?: (gb: number) => void;
  onFreeDriveCache?: () => void;
  onPickDesktopFolder: (target: "source_drive" | "source_local") => void;
  onChangeClientId: (v: string) => void;
  onBlurClientId: () => void;
  onChangeClientSecret?: (v: string) => void;
  onSaveAndroidClientConfig?: () => void;
  onImportClientSecretJson?: (jsonContent: string) => void;
  onSignIn: () => void;
  onSignOut: () => void;
}

export const PipelineSourcesStage: React.FC<SourcesStageProps> = ({
  isDesktop,
  draftSources,
  enabledKinds,
  driveFolderName,
  vaultFolderFallback,
  googleConnected,
  googleClientId,
  googleClientSecret = "",
  hasAndroidClientConfig = false,
  isBundledAndroidOAuth = false,
  hasValidWebProxy,
  authBusy,
  wifiOnlyBackgroundSync = true,
  maxDriveCacheGb = 4,
  driveCacheStats = null,
  freeingDriveCache = false,
  onToggleSource,
  onChangeDriveFolderName,
  onBlurDriveFolderName,
  onToggleWifiOnlyBackgroundSync,
  onChangeMaxDriveCacheGb,
  onFreeDriveCache,
  onPickDesktopFolder,
  onChangeClientId,
  onBlurClientId,
  onChangeClientSecret,
  onSaveAndroidClientConfig,
  onImportClientSecretJson,
  onSignIn,
  onSignOut,
}) => {
  const isAndroid = isAndroidNativeRuntime();
  const androidNet = useAndroidNetworkState();
  const [driveGuideOpen, setDriveGuideOpen] = useState(false);

  const sourceCards: Array<{
    kind: PipelineSourceKind;
    title: string;
    desc: string;
    badge: string;
    icon: React.ReactNode;
    hasHelp?: boolean;
  }> = [
    ...(isAndroid
      ? [
          {
            kind: "local_folder" as PipelineSourceKind,
            title: "Android Gallery & RAWs",
            desc: "Scan DCIM, Camera Roll, SD card, or pick .CR3 / DNG / JPEG locally.",
            badge: "Local Native",
            icon: <FolderOpen size={17} />,
          },
        ]
      : []),
    {
      kind: "google_drive",
      title: "image.canon (Google Drive)",
      desc: isAndroid
        ? "Auto-downloads full-detail 14-bit .CR3 RAWs on unmetered Wi-Fi."
        : "Auto-pulls new 14-bit .CR3 RAWs from Google Drive.",
      badge: isAndroid ? "Wi-Fi RAW Sync" : ".CR3 First",
      icon: <HardDrive size={17} />,
      hasHelp: true,
    },
    ...(!isAndroid
      ? [
          {
            kind: (isDesktop ? "local_folder" : "device_picker") as PipelineSourceKind,
            title: isDesktop ? "Local Folder / SD" : "iPhone / Device Photos",
            desc: isDesktop
              ? "Import .CR3, DNG, HEIC, or JPEG folders from disk."
              : "Pick photos or .CR3 RAWs from Photos or Files.",
            badge: "Offline",
            icon: <FolderOpen size={17} />,
          },
        ]
      : []),
    {
      kind: "google_photos",
      title: "Google Photos",
      desc: "Pick cloud shots; upgrades to Drive .CR3 if matched.",
      badge: ".CR3 Match",
      icon: <Cloud size={17} />,
    },
  ];

  const needsGoogle =
    ((!isDesktop || isAndroid) && enabledKinds.has("google_drive")) ||
    enabledKinds.has("google_photos");
  const driveVaultPath =
    draftSources.find((s) => s.kind === "google_drive")?.localPath || vaultFolderFallback || "";
  const localSource = draftSources.find((s) => s.kind === "local_folder");
  const localSourcePath = localSource?.localPath || "";

  const wifiStatusLabel = !androidNet.isOnline
    ? "Offline · Waiting for Wi-Fi (Offline Editing Ready)"
    : androidNet.isUnmeteredWifi
      ? "On Wi-Fi · Background Download & Upload Ready"
      : "On Cellular · Waiting for Wi-Fi (Offline Editing Ready)";

  return (
    <div className="pipeline-stage-panel" data-testid="pipeline-panel-sources">
      <div className="pipeline-panel-head">
        <h2>Photo Sources</h2>
        <p>Select one or more inputs. Originals are never modified.</p>
      </div>

      <div className="pipeline-cards-grid">
        {sourceCards.map((card) => {
          const active = enabledKinds.has(card.kind);
          return (
            <div
              key={card.kind}
              role="button"
              tabIndex={0}
              aria-pressed={active}
              data-testid={`pipeline-source-${card.kind}`}
              className={`pipeline-choice-card ${active ? "is-selected" : ""}`}
              onClick={() => onToggleSource(card.kind)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onToggleSource(card.kind);
                }
              }}
            >
              <span className="pipeline-card-icon-well">{card.icon}</span>
              <span className="pipeline-card-copy">
                <span className="pipeline-card-title-row">
                  <strong>{card.title}</strong>
                  {card.hasHelp && (
                    <button
                      type="button"
                      className="pipeline-help-btn"
                      data-testid="btn-drive-source-help"
                      aria-label="How image.canon Google Drive works"
                      title="How image.canon Google Drive works"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setDriveGuideOpen(true);
                      }}
                    >
                      <HelpCircle size={14} />
                    </button>
                  )}
                  <span className="pipeline-card-badge">{card.badge}</span>
                </span>
                <span className="pipeline-card-desc">{card.desc}</span>
              </span>
              <span className={`pipeline-check is-multi ${active ? "is-on" : ""}`}>
                {active && <Check size={12} />}
              </span>
            </div>
          );
        })}
      </div>

      {enabledKinds.size === 0 && (
        <p className="pipeline-inline-warn">Enable at least one photo source to sync.</p>
      )}

      {enabledKinds.has("google_drive") && (
        <div className="pipeline-subpanel" data-testid="pipeline-drive-subpanel">
          {isDesktop && !isAndroid ? (
            <div className="pipeline-setting-row">
              <div className="pipeline-setting-meta">
                <strong>Drive Vault Folder</strong>
                {driveVaultPath ? (
                  <code>{driveVaultPath}</code>
                ) : (
                  <span className="pipeline-account-status is-warn">
                    <span className="status-dot" aria-hidden="true" />
                    Not selected yet
                  </span>
                )}
              </div>
              <button
                type="button"
                className="dk-btn dk-btn-secondary"
                onClick={() => onPickDesktopFolder("source_drive")}
              >
                Choose…
              </button>
            </div>
          ) : (
            <>
              <div className="pipeline-subhead-row">
                <span className="pipeline-subhead">
                  <HardDrive size={13} />
                  <span>image.canon (Google Drive)</span>
                </span>
                <button
                  type="button"
                  className="pipeline-help-btn"
                  aria-label="Learn how image.canon Google Drive works"
                  title="How image.canon Google Drive works"
                  onClick={() => setDriveGuideOpen(true)}
                >
                  <HelpCircle size={14} />
                </button>
              </div>
              <label className="pipeline-field">
                <span>Google Drive Folder Name</span>
                <input
                  type="text"
                  className="dk-input"
                  data-testid="input-pipeline-drive-folder"
                  value={driveFolderName}
                  onChange={(e) => onChangeDriveFolderName(e.target.value)}
                  onBlur={onBlurDriveFolderName}
                  placeholder="image.canon"
                />
                {isAndroid && (
                  <span className="pipeline-field-hint">
                    Scans image.canon and all YYYY-MM-DD camera date subfolders automatically.
                  </span>
                )}
                {!driveFolderName.trim() && (
                  <span className="pipeline-field-error">
                    Enter a Google Drive folder name to sync.
                  </span>
                )}
              </label>

              {isAndroid && (
                <>
                  <div className="pipeline-wifi-sync-block">
                    <div
                      className={`pipeline-wifi-pill ${
                        androidNet.isOnline && androidNet.isUnmeteredWifi ? "is-wifi" : "is-amber"
                      }`}
                      data-testid="android-wifi-status-pill"
                    >
                      {androidNet.isOnline && androidNet.isUnmeteredWifi ? (
                        <Wifi size={12} aria-hidden="true" />
                      ) : (
                        <WifiOff size={12} aria-hidden="true" />
                      )}
                      <span>{wifiStatusLabel}</span>
                    </div>

                    <label className="pipeline-switch-row pipeline-wifi-switch-row">
                      <span className="pipeline-setting-meta">
                        <strong>Background Wi-Fi Sync (Download &amp; Upload)</strong>
                        <span>
                          Automatically downloads full-detail RAWs and uploads/cleans queued photos
                          in the background on unmetered Wi-Fi. Local Gallery exports always run
                          immediately offline.
                        </span>
                      </span>
                      <input
                        type="checkbox"
                        className="dk-pill-switch"
                        data-testid="switch-wifi-only-bg-sync"
                        checked={wifiOnlyBackgroundSync}
                        onChange={(e) => onToggleWifiOnlyBackgroundSync?.(e.target.checked)}
                      />
                    </label>
                  </div>

                  <div className="pipeline-cache-block" data-testid="android-drive-cache-row">
                    <div className="pipeline-setting-row">
                      <div className="pipeline-setting-meta">
                        <strong>
                          Offline RAW Cache: {formatCacheMb(driveCacheStats?.totalBytes ?? 0)} /{" "}
                          {maxDriveCacheGb} GB
                        </strong>
                        <span>
                          Drive originals and Pictures/DarkKnight exports are never touched.
                        </span>
                      </div>
                      {onFreeDriveCache && (
                        <button
                          type="button"
                          className="dk-btn dk-btn-secondary"
                          data-testid="btn-drive-cache-free-space"
                          disabled={freeingDriveCache}
                          onClick={onFreeDriveCache}
                        >
                          <Trash2 size={13} />
                          <span>{freeingDriveCache ? "Freeing…" : "Free Space"}</span>
                        </button>
                      )}
                    </div>
                    {onChangeMaxDriveCacheGb && (
                      <div
                        className="pipeline-look-segmented is-three-col"
                        role="radiogroup"
                        aria-label="Offline RAW Cache Limit"
                      >
                        {[2, 4, 8].map((gb) => (
                          <button
                            key={gb}
                            type="button"
                            role="radio"
                            aria-checked={maxDriveCacheGb === gb}
                            data-testid={`btn-drive-cache-cap-${gb}`}
                            className={`pipeline-seg-btn ${maxDriveCacheGb === gb ? "is-active" : ""}`}
                            onClick={() => onChangeMaxDriveCacheGb(gb)}
                          >
                            {gb} GB
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      )}

      {isDesktop && enabledKinds.has("local_folder") && (
        <div className="pipeline-subpanel">
          <div className="pipeline-setting-row">
            <div className="pipeline-setting-meta">
              <strong>{isAndroid ? "Android Photos & SD Card" : "Local Source Folder"}</strong>
              {localSourcePath ? (
                isAndroid ? (
                  <span className="pipeline-account-status is-ok">
                    <Check size={12} strokeWidth={2.75} className="status-check" aria-hidden="true" />
                    {getFriendlyAndroidPathLabel(localSourcePath, localSource?.label)}
                  </span>
                ) : (
                  <code>{localSourcePath}</code>
                )
              ) : isAndroid ? (
                <span className="pipeline-account-status is-ok">
                  <Check size={12} strokeWidth={2.75} className="status-check" aria-hidden="true" />
                  Auto-scans Device Gallery (DCIM &amp; RAWs)
                </span>
              ) : (
                <span className="pipeline-account-status is-warn">
                  <span className="status-dot" aria-hidden="true" />
                  Not selected yet
                </span>
              )}
            </div>
            <button
              type="button"
              className="dk-btn dk-btn-secondary"
              onClick={() => onPickDesktopFolder("source_local")}
            >
              {isAndroid ? "Pick Folder / SD…" : "Browse…"}
            </button>
          </div>
        </div>
      )}

      {!isDesktop && enabledKinds.has("google_photos") && !hasValidWebProxy && (
        <p className="pipeline-inline-warn">
          Upload Proxy URL is required (in Output) to import from Google Photos on web.
        </p>
      )}

      {needsGoogle && (
        <PipelineGoogleAccountRow
          isDesktop={isDesktop}
          isAndroid={isAndroid}
          connected={googleConnected}
          googleClientId={googleClientId}
          googleClientSecret={googleClientSecret}
          hasAndroidClientConfig={hasAndroidClientConfig}
          isBundledAndroidOAuth={isBundledAndroidOAuth}
          authBusy={authBusy}
          onChangeClientId={onChangeClientId}
          onBlurClientId={onBlurClientId}
          onChangeClientSecret={onChangeClientSecret}
          onSaveAndroidClientConfig={onSaveAndroidClientConfig}
          onImportClientSecretJson={onImportClientSecretJson}
          onSignIn={onSignIn}
          onSignOut={onSignOut}
        />
      )}

      <DriveSourceGuideModal
        open={driveGuideOpen}
        onClose={() => setDriveGuideOpen(false)}
        isAndroid={isAndroid}
        isDesktop={isDesktop}
      />
    </div>
  );
};

export interface AutoPolishStageProps {
  defaultLook: InboxAutoLook;
  burstSensitivity: BurstSensitivity;
  autoEnhanceOnIngest: boolean;
  preferCr3: boolean;
  blinkBlownHighlights: boolean;
  pendingCount: number;
  onChangeDefaultLook: (look: InboxAutoLook) => void;
  onChangeBurstSensitivity: (sens: BurstSensitivity) => void;
  onToggleAutoEnhance: (enabled: boolean) => void;
  onTogglePreferCr3: (enabled: boolean) => void;
  onToggleBlinkBlownHighlights: (enabled: boolean) => void;
  onOpenReview: () => void;
}

export const PipelineAutoPolishStage: React.FC<AutoPolishStageProps> = ({
  defaultLook,
  burstSensitivity,
  autoEnhanceOnIngest,
  preferCr3,
  blinkBlownHighlights,
  pendingCount,
  onChangeDefaultLook,
  onChangeBurstSensitivity,
  onToggleAutoEnhance,
  onTogglePreferCr3,
  onToggleBlinkBlownHighlights,
  onOpenReview,
}) => {
  const isTouchMobile =
    isAndroidNativeRuntime() ||
    (typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(pointer: coarse)").matches);

  return (
  <div className="pipeline-stage-panel" data-testid="pipeline-panel-polish">
    <div className="pipeline-panel-head">
      <h2>Auto-Polish &amp; Review</h2>
      <p>Applied automatically before each shot enters Swipe Review.</p>
    </div>

    <div className="pipeline-subpanel">
      <div className="pipeline-subhead">
        <Sparkles size={13} />
        <span>Default Auto-Enhance Look</span>
      </div>
      <div className="pipeline-look-segmented" role="radiogroup" aria-label="Default Auto-Enhance Look">
        {INBOX_AUTO_LOOKS.map((l) => (
          <button
            key={l.key}
            type="button"
            role="radio"
            aria-checked={defaultLook === l.key}
            data-testid={`pipeline-look-${l.key}`}
            className={`pipeline-seg-btn ${defaultLook === l.key ? "is-active" : ""}`}
            onClick={() => onChangeDefaultLook(l.key)}
          >
            {l.label}
          </button>
        ))}
      </div>
      <p className="pipeline-look-desc">{LOOK_DESCRIPTIONS[defaultLook]}</p>
    </div>

    <div className="pipeline-subpanel">
      <div className="pipeline-subhead">
        <span>Burst &amp; Duplicate Grouping</span>
      </div>
      <div className="pipeline-look-segmented is-three-col" role="radiogroup" aria-label="Burst and Duplicate Grouping">
        {BURST_SENSITIVITY_OPTIONS.map((opt) => (
          <button
            key={opt.key}
            type="button"
            role="radio"
            aria-checked={burstSensitivity === opt.key}
            data-testid={`pipeline-burst-${opt.key}`}
            className={`pipeline-seg-btn ${burstSensitivity === opt.key ? "is-active" : ""}`}
            onClick={() => onChangeBurstSensitivity(opt.key)}
          >
            {opt.label}
          </button>
        ))}
      </div>
      <p className="pipeline-look-desc">
        {BURST_SENSITIVITY_OPTIONS.find((o) => o.key === burstSensitivity)?.desc}
      </p>
    </div>

    <div className="pipeline-subpanel pipeline-switches-list">
      <label className="pipeline-switch-row">
        <span className="pipeline-setting-meta">
          <strong>Auto-enhance on ingest</strong>
          <span>Pre-grade incoming photos so Swipe Review opens ready.</span>
        </span>
        <input
          type="checkbox"
          className="dk-pill-switch"
          checked={autoEnhanceOnIngest}
          onChange={(e) => onToggleAutoEnhance(e.target.checked)}
        />
      </label>
      <label className="pipeline-switch-row">
        <span className="pipeline-setting-meta">
          <strong>Prefer 14-bit .CR3 over JPEG</strong>
          <span>Use camera RAW automatically when RAW+JPEG pairs arrive.</span>
        </span>
        <input
          type="checkbox"
          className="dk-pill-switch"
          checked={preferCr3}
          onChange={(e) => onTogglePreferCr3(e.target.checked)}
        />
      </label>
      <label className="pipeline-switch-row">
        <span className="pipeline-setting-meta">
          <strong>Blink blown highlights</strong>
          <span>
            {isTouchMobile
              ? "Flash clipped white highlights in Review like a camera screen."
              : "Flash clipped white highlights in Review like a camera screen (J)."}
          </span>
        </span>
        <input
          type="checkbox"
          className="dk-pill-switch"
          data-testid="pipeline-switch-blinkies"
          checked={blinkBlownHighlights}
          onChange={(e) => onToggleBlinkBlownHighlights(e.target.checked)}
        />
      </label>
    </div>

    {pendingCount > 0 && (
      <div className="pipeline-review-shortcut">
        <span>
          <strong>{pendingCount}</strong> photo{pendingCount === 1 ? "" : "s"} waiting in Swipe Review
        </span>
        <button type="button" className="pipeline-link-cta" onClick={onOpenReview}>
          <span>Open Review</span>
          <ArrowRight size={13} />
        </button>
      </div>
    )}
  </div>
  );
};

export interface DestinationStageProps {
  isDesktop: boolean;
  draftDest: PipelineDestinationConfig;
  cfProxyInput: string;
  cfProxyError: string | null;
  googleConnected: boolean;
  googleClientId: string;
  googleClientSecret?: string;
  hasAndroidClientConfig?: boolean;
  isBundledAndroidOAuth?: boolean;
  authBusy: boolean;
  onSelectDestKind: (kind: PipelineDestinationKind) => void;
  onUpdateDest: (patch: Partial<PipelineDestinationConfig>) => void;
  onBlurAlbum: () => void;
  onChangeCfProxy: (v: string) => void;
  onBlurCfProxy: () => void;
  onPickDestFolder: () => void;
  onChangeClientId: (v: string) => void;
  onBlurClientId: () => void;
  onChangeClientSecret?: (v: string) => void;
  onSaveAndroidClientConfig?: () => void;
  onImportClientSecretJson?: (jsonContent: string) => void;
  onSignIn: () => void;
  onSignOut: () => void;
}

export const PipelineDestinationStage: React.FC<DestinationStageProps> = ({
  isDesktop,
  draftDest,
  cfProxyInput,
  cfProxyError,
  googleConnected,
  googleClientId,
  googleClientSecret = "",
  hasAndroidClientConfig = false,
  isBundledAndroidOAuth = false,
  authBusy,
  onSelectDestKind,
  onUpdateDest,
  onBlurAlbum,
  onChangeCfProxy,
  onBlurCfProxy,
  onPickDestFolder,
  onChangeClientId,
  onBlurClientId,
  onChangeClientSecret,
  onSaveAndroidClientConfig,
  onImportClientSecretJson,
  onSignIn,
  onSignOut,
}) => {
  const isAndroid = isAndroidNativeRuntime();
  const destCards: Array<{
    kind: PipelineDestinationKind;
    title: string;
    desc: string;
    badge: string;
    icon: React.ReactNode;
  }> = isAndroid
    ? [
        {
          kind: "mobile_share",
          title: "Android Gallery",
          desc: "Saves full-res 4:4:4 JPEGs + EXIF/GPS/XMP directly into Pictures/DarkKnight.",
          badge: "Unlimited",
          icon: <FolderOpen size={17} />,
        },
        {
          kind: "google_photos",
          title: "Google Photos",
          desc: "Auto-deliver full-res Ultra HDR JPEGs to your cloud album.",
          badge: "Cloud",
          icon: <CloudUpload size={17} />,
        },
      ]
    : isDesktop
      ? [
          {
            kind: "google_photos",
            title: "Google Photos",
            desc: "Auto-deliver full-res Ultra HDR JPEGs to your album.",
            badge: "Cloud",
            icon: <CloudUpload size={17} />,
          },
          {
            kind: "local_folder",
            title: "Local Export Folder",
            desc: "Silently export full-res copies when you approve a shot.",
            badge: "Disk",
            icon: <FolderOpen size={17} />,
          },
        ]
      : [
          {
            kind: "mobile_share",
            title: "Save to Device Photos",
            desc: "Pre-renders approved shots for 1-tap Camera Roll save.",
            badge: "Zero Setup",
            icon: <Share2 size={17} />,
          },
          {
            kind: "google_photos",
            title: "Google Photos",
            desc: "Auto-upload approved full-res JPEGs straight to your album.",
            badge: "Cloud",
            icon: <CloudUpload size={17} />,
          },
        ];

  return (
    <div className="pipeline-stage-panel" data-testid="pipeline-panel-destination">
      <div className="pipeline-panel-head">
        <h2>Output</h2>
        <p>Where shots flow the moment you swipe right to approve.</p>
      </div>

      <div className="pipeline-cards-grid is-two-col">
        {destCards.map((card) => {
          const active = draftDest.kind === card.kind;
          return (
            <button
              key={card.kind}
              type="button"
              data-testid={`pipeline-dest-${card.kind}`}
              className={`pipeline-choice-card ${active ? "is-selected" : ""}`}
              onClick={() => onSelectDestKind(card.kind)}
            >
              <span className="pipeline-card-icon-well">{card.icon}</span>
              <span className="pipeline-card-copy">
                <span className="pipeline-card-title-row">
                  <strong>{card.title}</strong>
                  <span className="pipeline-card-badge">{card.badge}</span>
                </span>
                <span className="pipeline-card-desc">{card.desc}</span>
              </span>
              <span className={`pipeline-check is-radio ${active ? "is-on" : ""}`}>
                {active && <span className="radio-dot" />}
              </span>
            </button>
          );
        })}
      </div>

      <div className="pipeline-subpanel">
        {isAndroid && draftDest.kind === "mobile_share" && (
          <label className="pipeline-field">
            <span>Android Gallery Album (Pictures/…)</span>
            <input
              type="text"
              className="dk-input"
              data-testid="input-pipeline-android-album"
              value={draftDest.albumTitle ?? "DarkKnight"}
              onChange={(e) => onUpdateDest({ albumTitle: e.target.value })}
              onBlur={onBlurAlbum}
              placeholder="DarkKnight"
            />
          </label>
        )}

        {draftDest.kind === "google_photos" && (
          <>
            <label className="pipeline-field">
              <span>Target Album Name (optional)</span>
              <input
                type="text"
                className="dk-input"
                data-testid="input-pipeline-album"
                value={draftDest.albumTitle ?? ""}
                onChange={(e) => onUpdateDest({ albumTitle: e.target.value })}
                onBlur={onBlurAlbum}
                placeholder="DarkKnight"
              />
            </label>
            {!isDesktop && (
              <details className="pipeline-disclosure" open={!cfProxyInput.trim() || Boolean(cfProxyError)}>
                <summary>
                  <span>Upload Proxy URL</span>
                  <span className="disclosure-hint">
                    {cfProxyInput.trim() ? "Configured" : "Required on web"}
                  </span>
                </summary>
                <div className="pipeline-disclosure-body">
                  <input
                    type="url"
                    className="dk-input"
                    data-testid="input-pipeline-cf-proxy"
                    value={cfProxyInput}
                    onChange={(e) => onChangeCfProxy(e.target.value)}
                    onBlur={onBlurCfProxy}
                    placeholder="https://darkknight-proxy.your-name.workers.dev"
                  />
                  {cfProxyError ? (
                    <span className="pipeline-field-error">{cfProxyError}</span>
                  ) : (
                    <span className="pipeline-field-hint">
                      Your stateless Cloudflare Worker for direct Google Photos uploads.
                    </span>
                  )}
                </div>
              </details>
            )}
          </>
        )}

        {isDesktop && draftDest.kind === "local_folder" && (
          <div className="pipeline-setting-row">
            <div className="pipeline-setting-meta">
              <strong>Export Folder</strong>
              {draftDest.outputDir ? (
                <code>{draftDest.outputDir}</code>
              ) : (
                <span className="pipeline-account-status is-warn">
                  <span className="status-dot" aria-hidden="true" />
                  Not selected yet
                </span>
              )}
            </div>
            <button type="button" className="dk-btn dk-btn-secondary" onClick={onPickDestFolder}>
              Choose…
            </button>
          </div>
        )}

        <label className="pipeline-switch-row">
          <span className="pipeline-setting-meta">
            <strong>
              {draftDest.kind === "mobile_share"
                ? isAndroid
                  ? "Auto-save to Android Gallery"
                  : "Background pre-render"
                : "Auto-deliver after 5s Undo window"}
            </strong>
            <span>
              {draftDest.kind === "mobile_share"
                ? isAndroid
                  ? `Saves approved shots automatically into Pictures/${(draftDest.albumTitle || "DarkKnight").trim() || "DarkKnight"} — no share cap.`
                  : "Prepare approved shots immediately for 1-tap Camera Roll save."
                : "Send automatically once the brief undo grace timer finishes."}
            </span>
          </span>
          <input
            type="checkbox"
            className="dk-pill-switch"
            checked={draftDest.autoDeliverOnApprove}
            onChange={(e) => onUpdateDest({ autoDeliverOnApprove: e.target.checked })}
          />
        </label>
      </div>

      {draftDest.kind === "google_photos" && (
        <PipelineGoogleAccountRow
          isDesktop={isDesktop}
          isAndroid={isAndroid}
          connected={googleConnected}
          googleClientId={googleClientId}
          googleClientSecret={googleClientSecret}
          hasAndroidClientConfig={hasAndroidClientConfig}
          isBundledAndroidOAuth={isBundledAndroidOAuth}
          authBusy={authBusy}
          onChangeClientId={onChangeClientId}
          onBlurClientId={onBlurClientId}
          onChangeClientSecret={onChangeClientSecret}
          onSaveAndroidClientConfig={onSaveAndroidClientConfig}
          onImportClientSecretJson={onImportClientSecretJson}
          onSignIn={onSignIn}
          onSignOut={onSignOut}
        />
      )}
    </div>
  );
};
