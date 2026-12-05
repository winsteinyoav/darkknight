import React from "react";
import {
  Check,
  Cloud,
  CloudUpload,
  FolderOpen,
  HardDrive,
  Loader2,
  Share2,
  Smartphone,
  Sparkles,
  Trash2,
} from "lucide-react";
import type {
  PipelineDestinationConfig,
  PipelineDestinationKind,
  PipelineSourceConfig,
  PipelineSourceKind,
} from "../types/pipeline";
import { INBOX_AUTO_LOOKS, InboxAutoLook } from "../services/triageAutoEnhance";

export interface SourceStepSectionProps {
  isDesktop: boolean;
  draftSources: PipelineSourceConfig[];
  enabledKinds: Set<PipelineSourceKind>;
  driveFolderName: string;
  vaultFolderFallback: string | null | undefined;
  onToggleSource: (kind: PipelineSourceKind) => void;
  onChangeDriveFolderName: (v: string) => void;
  onPickDesktopFolder: (target: "source_drive" | "source_local") => void;
}

export const PipelineSourcesSection: React.FC<SourceStepSectionProps> = ({
  isDesktop,
  draftSources,
  enabledKinds,
  driveFolderName,
  vaultFolderFallback,
  onToggleSource,
  onChangeDriveFolderName,
  onPickDesktopFolder,
}) => {
  const sourceCards: Array<{
    kind: PipelineSourceKind;
    title: string;
    desc: string;
    badge: string;
    icon: React.ReactNode;
  }> = [
    {
      kind: "google_drive",
      title: "image.canon / Google Drive",
      desc: "Auto-pulls new 14-bit .CR3 RAWs straight from your camera vault. Always prefers .CR3 over JPEG.",
      badge: "Prefers .CR3",
      icon: <HardDrive size={18} />,
    },
    {
      kind: isDesktop ? "local_folder" : "device_picker",
      title: isDesktop ? "Local Folder / SD Card" : "iPhone / Device Photos",
      desc: isDesktop
        ? "Pull Canon .CR3, DNG, HEIC, or JPEG folders from disk or memory card."
        : "Pull photos, .CR3 RAWs, or HEICs from your iPhone Photos or Files app in 1 tap.",
      badge: "Instant Offline",
      icon: <FolderOpen size={18} />,
    },
    {
      kind: "google_photos",
      title: "Google Photos Picker",
      desc: "Pick shots from Google Photos — auto-upgraded to .CR3 when matched in your Drive Vault.",
      badge: "Auto .CR3 Match",
      icon: <Cloud size={18} />,
    },
  ];

  return (
    <div className="pipeline-section">
      <h2 className="pipeline-section-title">1. Sources (Select 1 or more)</h2>
      <div className="pipeline-cards-grid">
        {sourceCards.map((card) => {
          const active = enabledKinds.has(card.kind);
          return (
            <button
              key={card.kind}
              type="button"
              data-testid={`pipeline-source-${card.kind}`}
              className={`pipeline-choice-card ${active ? "is-selected" : ""}`}
              onClick={() => onToggleSource(card.kind)}
            >
              <div className="pipeline-card-top">
                <span className="pipeline-card-icon">{card.icon}</span>
                <span className="pipeline-card-badge">{card.badge}</span>
                <span className={`pipeline-check ${active ? "is-on" : ""}`}>
                  {active && <Check size={12} />}
                </span>
              </div>
              <h3>{card.title}</h3>
              <p>{card.desc}</p>
            </button>
          );
        })}
      </div>

      {enabledKinds.has("google_drive") && (
        <div className="pipeline-subconfig">
          {isDesktop ? (
            <div className="pipeline-inline-row">
              <span className="pipeline-field-label">
                Drive Vault Folder:{" "}
                <code>
                  {draftSources.find((s) => s.kind === "google_drive")?.localPath ||
                    vaultFolderFallback ||
                    "Not picked yet"}
                </code>
              </span>
              <button
                type="button"
                className="dk-btn dk-btn-secondary"
                onClick={() => onPickDesktopFolder("source_drive")}
              >
                Choose Folder
              </button>
            </div>
          ) : (
            <label className="pipeline-field">
              <span>Google Drive Folder Name</span>
              <input
                type="text"
                className="dk-input"
                data-testid="input-pipeline-drive-folder"
                value={driveFolderName}
                onChange={(e) => onChangeDriveFolderName(e.target.value)}
                placeholder="image.canon"
              />
            </label>
          )}
        </div>
      )}

      {isDesktop && enabledKinds.has("local_folder") && (
        <div className="pipeline-subconfig">
          <div className="pipeline-inline-row">
            <span className="pipeline-field-label">
              Local Folder:{" "}
              <code>
                {draftSources.find((s) => s.kind === "local_folder")?.localPath ||
                  "Choose a folder"}
              </code>
            </span>
            <button
              type="button"
              className="dk-btn dk-btn-secondary"
              onClick={() => onPickDesktopFolder("source_local")}
            >
              Browse…
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export interface DestinationStepSectionProps {
  isDesktop: boolean;
  draftDest: PipelineDestinationConfig;
  cfProxyInput: string;
  onSelectDestKind: (kind: PipelineDestinationKind) => void;
  onUpdateDest: (patch: Partial<PipelineDestinationConfig>) => void;
  onChangeCfProxy: (v: string) => void;
  onPickDestFolder: () => void;
}

export const PipelineDestinationSection: React.FC<DestinationStepSectionProps> = ({
  isDesktop,
  draftDest,
  cfProxyInput,
  onSelectDestKind,
  onUpdateDest,
  onChangeCfProxy,
  onPickDestFolder,
}) => {
  const destCards: Array<{
    kind: PipelineDestinationKind;
    title: string;
    desc: string;
    badge: string;
    icon: React.ReactNode;
  }> = isDesktop
    ? [
        {
          kind: "google_photos",
          title: "Google Photos",
          desc: "Auto-enhanced full-res Ultra HDR JPEG delivered straight to your album.",
          badge: "Cloud Auto-Send",
          icon: <CloudUpload size={18} />,
        },
        {
          kind: "local_folder",
          title: "Local Export Folder",
          desc: "Silent full-res export into a chosen folder on disk whenever you swipe Right.",
          badge: "Local Disk",
          icon: <FolderOpen size={18} />,
        },
      ]
    : [
        {
          kind: "mobile_share",
          title: "Save to iPhone / Device Photos",
          desc: "Pre-renders every Right-Swipe in background so 1 tap saves all approved shots to Camera Roll.",
          badge: "Zero Setup",
          icon: <Share2 size={18} />,
        },
        {
          kind: "google_photos",
          title: "Google Photos",
          desc: "Auto-uploads approved full-res JPEGs via your $0 Cloudflare Worker directly to your album.",
          badge: "Cloud Auto-Send",
          icon: <CloudUpload size={18} />,
        },
      ];

  return (
    <div className="pipeline-section">
      <h2 className="pipeline-section-title">2. Destination (Where approved shots go)</h2>
      <div className="pipeline-cards-grid">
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
              <div className="pipeline-card-top">
                <span className="pipeline-card-icon">{card.icon}</span>
                <span className="pipeline-card-badge">{card.badge}</span>
                <span className={`pipeline-check ${active ? "is-on" : ""}`}>
                  {active && <Check size={12} />}
                </span>
              </div>
              <h3>{card.title}</h3>
              <p>{card.desc}</p>
            </button>
          );
        })}
      </div>

      <div className="pipeline-subconfig">
        {draftDest.kind === "google_photos" && (
          <div className="pipeline-fields-grid">
            <label className="pipeline-field">
              <span>Target Album Name (optional)</span>
              <input
                type="text"
                className="dk-input"
                data-testid="input-pipeline-album"
                value={draftDest.albumTitle ?? ""}
                onChange={(e) => onUpdateDest({ albumTitle: e.target.value })}
                placeholder="DarkKnight"
              />
            </label>
            {!isDesktop && (
              <label className="pipeline-field">
                <span>Cloudflare Worker URL ($0 CORS proxy)</span>
                <input
                  type="url"
                  className="dk-input"
                  data-testid="input-pipeline-cf-proxy"
                  value={cfProxyInput}
                  onChange={(e) => onChangeCfProxy(e.target.value)}
                  placeholder="https://darkknight-proxy.your-name.workers.dev"
                />
              </label>
            )}
          </div>
        )}

        {isDesktop && draftDest.kind === "local_folder" && (
          <div className="pipeline-inline-row">
            <span className="pipeline-field-label">
              Export Folder: <code>{draftDest.outputDir || "Choose export folder"}</code>
            </span>
            <button
              type="button"
              className="dk-btn dk-btn-secondary"
              onClick={onPickDestFolder}
            >
              Choose Folder…
            </button>
          </div>
        )}

        <label className="pipeline-toggle-row">
          <input
            type="checkbox"
            checked={draftDest.autoDeliverOnApprove}
            onChange={(e) => onUpdateDest({ autoDeliverOnApprove: e.target.checked })}
          />
          <span>
            {draftDest.kind === "mobile_share"
              ? "Auto-render approved photos in background (instant 1-tap Save)"
              : "Auto-send approved photos after 4-second Undo grace period"}
          </span>
        </label>
      </div>
    </div>
  );
};

export interface PipelineGoogleAuthBoxProps {
  isDesktop: boolean;
  connected: boolean;
  googleClientId: string;
  authBusy: boolean;
  onChangeClientId: (v: string) => void;
  onSignIn: () => void;
  onSignOut: () => void;
}

export const PipelineGoogleAuthBox: React.FC<PipelineGoogleAuthBoxProps> = ({
  isDesktop,
  connected,
  googleClientId,
  authBusy,
  onChangeClientId,
  onSignIn,
  onSignOut,
}) => (
  <div className="pipeline-subconfig pipeline-auth-box">
    <div className="pipeline-auth-head">
      <strong>Google Sign-In (1-Tap GIS · Zero Server Secrets)</strong>
      <span className={`pipeline-auth-pill ${connected ? "is-ok" : ""}`}>
        {connected ? "Connected" : "Not signed in"}
      </span>
    </div>
    {!isDesktop && (
      <label className="pipeline-field">
        <span>Google OAuth Web Client ID</span>
        <input
          type="text"
          className="dk-input"
          data-testid="input-pipeline-google-client-id"
          value={googleClientId}
          onChange={(e) => onChangeClientId(e.target.value)}
          placeholder="123456789-xxxx.apps.googleusercontent.com"
        />
      </label>
    )}
    <div className="pipeline-inline-row">
      <button
        type="button"
        className="dk-btn dk-btn-primary"
        data-testid="btn-pipeline-google-signin"
        disabled={authBusy}
        onClick={onSignIn}
      >
        {authBusy ? <Loader2 size={14} className="spin" /> : <Cloud size={14} />}
        <span>{connected ? "Refresh Google Sign-In" : "Sign in with Google"}</span>
      </button>
      {!isDesktop && connected && (
        <button type="button" className="dk-btn dk-btn-secondary" onClick={onSignOut}>
          Sign Out
        </button>
      )}
    </div>
  </div>
);

export interface PipelinePrefsSectionProps {
  isDesktop: boolean;
  defaultLook: InboxAutoLook;
  ledgerCounts: { delivered: number; skipped: number };
  queueCounts: { pending: number; total: number; demo: number };
  cleaningQueue: boolean;
  showInstallApp: boolean;
  onChangeDefaultLook: (look: InboxAutoLook) => void;
  onRemoveDemoPhotos: () => void;
  onClearPendingQueue: () => void;
  onClearAllQueue: () => void;
  onResetMemory: () => void;
  onInstallApp: () => void;
}

export const PipelinePrefsSection: React.FC<PipelinePrefsSectionProps> = ({
  isDesktop,
  defaultLook,
  ledgerCounts,
  queueCounts,
  cleaningQueue,
  showInstallApp,
  onChangeDefaultLook,
  onRemoveDemoPhotos,
  onClearPendingQueue,
  onClearAllQueue,
  onResetMemory,
  onInstallApp,
}) => {
  const [confirmMode, setConfirmMode] = React.useState<"pending" | "all" | null>(null);
  return (
  <div className="pipeline-section pipeline-prefs-row">
    <div className="pipeline-subconfig">
      <div className="pipeline-inline-row">
        <span className="pipeline-field-label">
          <Sparkles size={14} /> Default Auto-Enhance Look
        </span>
        <div className="pipeline-look-pills">
          {INBOX_AUTO_LOOKS.map((l) => (
            <button
              key={l.key}
              type="button"
              className={`inbox-look-pill ${defaultLook === l.key ? "is-active" : ""}`}
              onClick={() => onChangeDefaultLook(l.key)}
            >
              {l.label}
            </button>
          ))}
        </div>
      </div>

      <div className="pipeline-inline-row pipeline-memory-row">
        <span className="pipeline-field-label">
          Input Queue: <strong>{queueCounts.pending}</strong> unreviewed ·{" "}
          <strong>{queueCounts.total}</strong> total
          {queueCounts.demo > 0 ? ` (${queueCounts.demo} sample)` : ""} — originals never deleted
        </span>
        <div className="pipeline-look-pills">
          {queueCounts.demo > 0 && (
            <button
              type="button"
              className="dk-btn dk-btn-secondary"
              data-testid="btn-cleanup-remove-demos"
              disabled={cleaningQueue}
              onClick={onRemoveDemoPhotos}
            >
              <Trash2 size={13} />
              <span>Remove {queueCounts.demo} Sample</span>
            </button>
          )}
          {queueCounts.pending > 0 && (
            confirmMode === "pending" ? (
              <button
                type="button"
                className="dk-btn dk-btn-primary"
                data-testid="btn-cleanup-confirm-pending"
                disabled={cleaningQueue}
                onClick={() => {
                  setConfirmMode(null);
                  onClearPendingQueue();
                }}
              >
                <span>Confirm Clear {queueCounts.pending}?</span>
              </button>
            ) : (
              <button
                type="button"
                className="dk-btn dk-btn-secondary"
                data-testid="btn-cleanup-clear-pending"
                disabled={cleaningQueue}
                onClick={() => setConfirmMode("pending")}
              >
                <Trash2 size={13} />
                <span>Clear Unreviewed ({queueCounts.pending})</span>
              </button>
            )
          )}
          {queueCounts.total > 0 && (
            confirmMode === "all" ? (
              <button
                type="button"
                className="dk-btn dk-btn-primary"
                data-testid="btn-cleanup-confirm-all"
                disabled={cleaningQueue}
                onClick={() => {
                  setConfirmMode(null);
                  onClearAllQueue();
                }}
              >
                <span>Confirm Clear All {queueCounts.total}?</span>
              </button>
            ) : (
              <button
                type="button"
                className="dk-btn dk-btn-secondary"
                data-testid="btn-cleanup-clear-all"
                disabled={cleaningQueue}
                onClick={() => setConfirmMode("all")}
              >
                <Trash2 size={13} />
                <span>Clear All ({queueCounts.total})</span>
              </button>
            )
          )}
        </div>
      </div>

      <div className="pipeline-inline-row pipeline-memory-row">
        <span className="pipeline-field-label">
          Processed Memory: <strong>{ledgerCounts.delivered}</strong> delivered ·{" "}
          <strong>{ledgerCounts.skipped}</strong> skipped (never re-shown on sync)
        </span>
        <button
          type="button"
          className="dk-btn dk-btn-secondary"
          data-testid="btn-reset-pipeline-memory"
          onClick={onResetMemory}
        >
          <Trash2 size={13} />
          <span>Reset</span>
        </button>
      </div>
      {!isDesktop && showInstallApp && (
        <div className="pipeline-inline-row">
          <span className="pipeline-field-label">Install DarkKnight as an app on this device</span>
          <button type="button" className="dk-btn dk-btn-secondary" onClick={onInstallApp}>
            <Smartphone size={13} />
            <span>Install App</span>
          </button>
        </div>
      )}
    </div>
  </div>
  );
};
