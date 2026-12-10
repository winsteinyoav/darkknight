import React, { useState } from "react";
import {
  ArrowRight,
  Check,
  Cloud,
  CloudUpload,
  FolderOpen,
  HardDrive,
  HelpCircle,
  Loader2,
  Share2,
  Sparkles,
} from "lucide-react";
import { GoogleAppSetupGuideModal } from "./GoogleAppSetupGuideModal";
import {
  getFriendlyAndroidPathLabel,
  isAndroidNativeRuntime,
} from "../services/androidNativeBridge";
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

const LOOK_DESCRIPTIONS: Record<InboxAutoLook, string> = {
  balanced: "True-to-life color, recovered highlights, and clean contrast.",
  natural: "Subtle tonal lift that preserves original camera rendering.",
  vivid: "Richer saturation and punchier midtone contrast.",
  filmic: "Soft highlight roll-off with warm cinema undertones.",
  bw: "High-acutance monochrome with deep obsidian shadows.",
};

interface GoogleAccountRowProps {
  isDesktop: boolean;
  connected: boolean;
  googleClientId: string;
  authBusy: boolean;
  onChangeClientId: (v: string) => void;
  onBlurClientId: () => void;
  onSignIn: () => void;
  onSignOut: () => void;
}

const PipelineGoogleAccountRow: React.FC<GoogleAccountRowProps> = ({
  isDesktop,
  connected,
  googleClientId,
  authBusy,
  onChangeClientId,
  onBlurClientId,
  onSignIn,
  onSignOut,
}) => {
  const [guideOpen, setGuideOpen] = useState(false);

  return (
  <div className="pipeline-subpanel pipeline-auth-panel">
    <div className="pipeline-account-row">
      <div className="pipeline-account-meta">
        <strong>Google Account</strong>
        <span className={`pipeline-account-status ${connected ? "is-ok" : "is-warn"}`}>
          {connected ? (
            <Check size={12} strokeWidth={2.75} className="status-check" aria-hidden="true" />
          ) : (
            <span className="status-dot" aria-hidden="true" />
          )}
          {connected ? "Connected · 60m session" : "Sign-in required for cloud sync"}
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
          <span>{connected ? "Refresh" : "Sign in"}</span>
        </button>
        {!isDesktop && connected && (
          <button type="button" className="pipeline-text-btn" onClick={onSignOut}>
            Sign out
          </button>
        )}
      </div>
    </div>

    {!isDesktop && (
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
  hasValidWebProxy: boolean;
  authBusy: boolean;
  onToggleSource: (kind: PipelineSourceKind) => void;
  onChangeDriveFolderName: (v: string) => void;
  onBlurDriveFolderName: () => void;
  onPickDesktopFolder: (target: "source_drive" | "source_local") => void;
  onChangeClientId: (v: string) => void;
  onBlurClientId: () => void;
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
  hasValidWebProxy,
  authBusy,
  onToggleSource,
  onChangeDriveFolderName,
  onBlurDriveFolderName,
  onPickDesktopFolder,
  onChangeClientId,
  onBlurClientId,
  onSignIn,
  onSignOut,
}) => {
  const isAndroid = isAndroidNativeRuntime();
  const sourceCards: Array<{
    kind: PipelineSourceKind;
    title: string;
    desc: string;
    badge: string;
    icon: React.ReactNode;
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
      title: "image.canon / Drive",
      desc: "Auto-pulls new 14-bit .CR3 RAWs from Google Drive.",
      badge: ".CR3 First",
      icon: <HardDrive size={17} />,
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
    (!isDesktop && enabledKinds.has("google_drive")) || enabledKinds.has("google_photos");
  const driveVaultPath =
    draftSources.find((s) => s.kind === "google_drive")?.localPath || vaultFolderFallback || "";
  const localSource = draftSources.find((s) => s.kind === "local_folder");
  const localSourcePath = localSource?.localPath || "";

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
            <button
              key={card.kind}
              type="button"
              data-testid={`pipeline-source-${card.kind}`}
              className={`pipeline-choice-card ${active ? "is-selected" : ""}`}
              onClick={() => onToggleSource(card.kind)}
            >
              <span className="pipeline-card-icon-well">{card.icon}</span>
              <span className="pipeline-card-copy">
                <span className="pipeline-card-title-row">
                  <strong>{card.title}</strong>
                  <span className="pipeline-card-badge">{card.badge}</span>
                </span>
                <span className="pipeline-card-desc">{card.desc}</span>
              </span>
              <span className={`pipeline-check is-multi ${active ? "is-on" : ""}`}>
                {active && <Check size={12} />}
              </span>
            </button>
          );
        })}
      </div>

      {enabledKinds.size === 0 && (
        <p className="pipeline-inline-warn">Enable at least one photo source to sync.</p>
      )}

      {enabledKinds.has("google_drive") && (
        <div className="pipeline-subpanel">
          {isDesktop ? (
            <div className="pipeline-setting-row">
              <div className="pipeline-setting-meta">
                <strong>Drive Vault Folder</strong>
                {driveVaultPath ? (
                  isAndroid ? (
                    <span className="pipeline-account-status is-ok">
                      <Check size={12} strokeWidth={2.75} className="status-check" aria-hidden="true" />
                      {getFriendlyAndroidPathLabel(driveVaultPath)}
                    </span>
                  ) : (
                    <code>{driveVaultPath}</code>
                  )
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
              {!driveFolderName.trim() && (
                <span className="pipeline-field-error">
                  Enter a Google Drive folder name to sync.
                </span>
              )}
            </label>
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
          connected={googleConnected}
          googleClientId={googleClientId}
          authBusy={authBusy}
          onChangeClientId={onChangeClientId}
          onBlurClientId={onBlurClientId}
          onSignIn={onSignIn}
          onSignOut={onSignOut}
        />
      )}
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
  authBusy: boolean;
  onSelectDestKind: (kind: PipelineDestinationKind) => void;
  onUpdateDest: (patch: Partial<PipelineDestinationConfig>) => void;
  onBlurAlbum: () => void;
  onChangeCfProxy: (v: string) => void;
  onBlurCfProxy: () => void;
  onPickDestFolder: () => void;
  onChangeClientId: (v: string) => void;
  onBlurClientId: () => void;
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
  authBusy,
  onSelectDestKind,
  onUpdateDest,
  onBlurAlbum,
  onChangeCfProxy,
  onBlurCfProxy,
  onPickDestFolder,
  onChangeClientId,
  onBlurClientId,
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
          connected={googleConnected}
          googleClientId={googleClientId}
          authBusy={authBusy}
          onChangeClientId={onChangeClientId}
          onBlurClientId={onBlurClientId}
          onSignIn={onSignIn}
          onSignOut={onSignOut}
        />
      )}
    </div>
  );
};
