import React from "react";
import {
  AlertTriangle,
  ArrowRight,
  Camera,
  Download,
  FolderOpen,
  HardDrive,
  PlusSquare,
  Share,
  Smartphone,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { AppWorkflowMode } from "../types/pipeline";
import type { PwaInstallMode } from "../services/pwaInstall";
import {
  BURST_SENSITIVITY_OPTIONS,
  BurstSensitivity,
} from "../services/triageAutoEnhance";
import { BrandLogo } from "./BrandLogo";

export interface PwaInstallGateProps {
  installMode: PwaInstallMode;
  isIos: boolean;
  onInstallApp: () => void;
}

/**
 * Mandatory first-screen Install Gate shown when running in an uninstalled browser tab.
 * Blocks all progress until DarkKnight is installed as a Home Screen / local web app
 * so the user gets the full standalone experience.
 */
export const PwaInstallGate: React.FC<PwaInstallGateProps> = ({
  installMode,
  isIos,
  onInstallApp,
}) => (
  <div className="pwa-install-gate" data-testid="pwa-install-gate">
    <div className="role-welcome-head">
      <BrandLogo size={52} framed className="role-welcome-logo" />
      <h1>Add DarkKnight to your Home Screen</h1>
      <p>
        Install DarkKnight as a local web app to continue and unlock the full-screen
        standalone experience, offline speed, and persistent storage.
      </p>
    </div>

    {installMode === "native" ? (
      <div className="pwa-install-card">
        <button
          type="button"
          className="dk-btn dk-btn-primary pwa-install-cta"
          data-testid="btn-install-gate-primary"
          onClick={onInstallApp}
        >
          <Download size={16} />
          <span>Install DarkKnight App</span>
        </button>
        <p className="pwa-install-hint">
          Installs directly to your device with zero app store download. Once installed, DarkKnight
          will open automatically.
        </p>
      </div>
    ) : isIos ? (
      <ol className="pwa-install-steps" data-testid="pwa-install-ios-steps">
        <li className="pwa-install-step">
          <span className="pwa-install-step-num">1</span>
          <div className="pwa-install-step-copy">
            <strong>
              Tap Share <Share size={13} className="pwa-inline-icon" /> in Safari
            </strong>
            <span>Tap the Share icon at the bottom (or top) bar of Safari.</span>
          </div>
        </li>
        <li className="pwa-install-step">
          <span className="pwa-install-step-num">2</span>
          <div className="pwa-install-step-copy">
            <strong>
              Choose &ldquo;Add to Home Screen&rdquo;{" "}
              <PlusSquare size={13} className="pwa-inline-icon" />
            </strong>
            <span>Scroll down the Share sheet and tap Add to Home Screen, then tap Add.</span>
          </div>
        </li>
        <li className="pwa-install-step">
          <span className="pwa-install-step-num">3</span>
          <div className="pwa-install-step-copy">
            <strong>Open DarkKnight from your Home Screen</strong>
            <span>Launch the DarkKnight icon on your Home Screen to start.</span>
          </div>
        </li>
      </ol>
    ) : (
      <ol className="pwa-install-steps" data-testid="pwa-install-browser-steps">
        <li className="pwa-install-step">
          <span className="pwa-install-step-num">1</span>
          <div className="pwa-install-step-copy">
            <strong>
              Install DarkKnight from your browser{" "}
              <Download size={13} className="pwa-inline-icon" />
            </strong>
            <span>
              Click the Install icon in your browser&apos;s address bar, or open the browser menu
              and choose <strong>Install DarkKnight</strong> / <strong>Add to Home Screen</strong>.
            </span>
          </div>
        </li>
        <li className="pwa-install-step">
          <span className="pwa-install-step-num">2</span>
          <div className="pwa-install-step-copy">
            <strong>Open the installed DarkKnight app</strong>
            <span>Launch DarkKnight from your Home Screen or Apps launcher to continue.</span>
          </div>
        </li>
      </ol>
    )}
  </div>
);

export interface RoleWelcomeGateProps {
  gateBusy: boolean;
  onChooseRole: (mode: AppWorkflowMode) => void;
  onTrySample: () => void;
}

/**
 * Step 1 of first-run onboarding (after app installation): quick, distraction-free role picker
 * ("Clean Up My Photos" vs. "Photographer Workflow").
 */
export const RoleWelcomeGate: React.FC<RoleWelcomeGateProps> = ({
  gateBusy,
  onChooseRole,
  onTrySample,
}) => (
  <div className="role-welcome-gate" data-testid="role-welcome-gate">
    <div className="role-welcome-head">
      <BrandLogo size={42} framed className="role-welcome-logo" />
      <h1>How will you use DarkKnight?</h1>
      <p>Choose your setup to get started in seconds — you can switch anytime in Settings.</p>
    </div>

    <div className="role-welcome-grid">
      <button
        type="button"
        data-testid="mode-card-cleanup"
        className="role-welcome-card is-cleanup"
        onClick={() => onChooseRole("cleanup")}
      >
        <div className="role-welcome-card-top">
          <div className="role-mode-icon is-cleanup">
            <Trash2 size={20} />
          </div>
          <ArrowRight size={16} className="role-welcome-arrow" />
        </div>
        <strong>Clean Up My Photos</strong>
        <span>
          Fast photo deleter for your gallery — swipe away duplicates, blurry shots &amp; clutter.
        </span>
      </button>

      <button
        type="button"
        data-testid="mode-card-pipeline"
        className="role-welcome-card is-pipeline"
        onClick={() => onChooseRole("pipeline")}
      >
        <div className="role-welcome-card-top">
          <div className="role-mode-icon">
            <Camera size={20} />
          </div>
          <ArrowRight size={16} className="role-welcome-arrow" />
        </div>
        <strong>Photographer Workflow</strong>
        <span>
          Auto-polish RAW &amp; JPEG shoots, compare bursts, and deliver keepers to your output.
        </span>
      </button>
    </div>

    <div className="role-welcome-footer">
      <button
        type="button"
        className="pipeline-sandbox-link"
        data-testid="btn-gate-try-sample"
        disabled={gateBusy}
        onClick={onTrySample}
      >
        Try with sample photos
      </button>
    </div>
  </div>
);

export interface RoleModeSwitcherProps {
  mode: AppWorkflowMode;
  onSelectMode: (mode: AppWorkflowMode) => void;
}

/**
 * Compact 2-card Role Switcher rendered in the live Settings tab so users can
 * switch between Photo Deleter and Photographer Workflow anytime.
 */
export const RoleModeSwitcher: React.FC<RoleModeSwitcherProps> = ({
  mode,
  onSelectMode,
}) => (
  <div className="role-mode-picker" role="radiogroup" aria-label="Choose how you use DarkKnight">
    <button
      type="button"
      role="radio"
      aria-checked={mode === "cleanup"}
      data-testid="mode-card-cleanup"
      className={`role-mode-card is-cleanup ${mode === "cleanup" ? "is-selected" : ""}`}
      onClick={() => onSelectMode("cleanup")}
    >
      <div className="role-mode-icon is-cleanup">
        <Trash2 size={17} />
      </div>
      <div className="role-mode-copy">
        <strong>Clean Up Gallery</strong>
        <span>Photo deleter · Swipe away duplicates &amp; clutter</span>
      </div>
      <span className={`pipeline-check is-radio ${mode === "cleanup" ? "is-on" : ""}`}>
        {mode === "cleanup" && <span className="radio-dot" />}
      </span>
    </button>

    <button
      type="button"
      role="radio"
      aria-checked={mode === "pipeline"}
      data-testid="mode-card-pipeline"
      className={`role-mode-card ${mode === "pipeline" ? "is-selected" : ""}`}
      onClick={() => onSelectMode("pipeline")}
    >
      <div className="role-mode-icon">
        <Camera size={17} />
      </div>
      <div className="role-mode-copy">
        <strong>Photo Pipeline</strong>
        <span>For photographers · Auto-enhance, RAW &amp; output delivery</span>
      </div>
      <span className={`pipeline-check is-radio ${mode === "pipeline" ? "is-on" : ""}`}>
        {mode === "pipeline" && <span className="radio-dot" />}
      </span>
    </button>
  </div>
);

export interface CleanupSetupBodyProps {
  isDesktop: boolean;
  localFolderPath: string | null;
  burstSensitivity: BurstSensitivity;
  onPickLocalFolder: () => void;
  onChangeBurstSensitivity: (s: BurstSensitivity) => void;
}

/**
 * Toned-down Photo Deleter setup: strictly local/device gallery (no Google Drive,
 * no redundant checkbox on the single gallery source) and similar-shot grouping preference.
 */
export const CleanupSetupBody: React.FC<CleanupSetupBodyProps> = ({
  isDesktop,
  localFolderPath,
  burstSensitivity,
  onPickLocalFolder,
  onChangeBurstSensitivity,
}) => (
  <div className="pipeline-stage-panel" data-testid="cleanup-setup-panel">
    <div className="pipeline-panel-head">
      <h2>{isDesktop ? "Choose your photo folder" : "Ready to clean your gallery"}</h2>
      <p>
        Swipe <strong>Right</strong> to keep, swipe <strong>Left</strong> to stage in Trash.
        Nothing is removed until you confirm your Trash Queue.
      </p>
    </div>

    <div
      className="pipeline-choice-card is-selected is-static"
      data-testid={`pipeline-source-${isDesktop ? "local_folder" : "device_picker"}`}
    >
      <div className="pipeline-card-icon-well">
        {isDesktop ? <HardDrive size={18} /> : <Smartphone size={18} />}
      </div>
      <div className="pipeline-card-copy">
        <div className="pipeline-card-title-row">
          <strong>{isDesktop ? "Local Photo Folder" : "Your Device Photo Library"}</strong>
          <span className="pipeline-card-badge">
            {isDesktop ? "1-Click Recycle Bin" : "Safe Trash Checklist"}
          </span>
        </div>
        <span className="pipeline-card-desc">
          {isDesktop
            ? "Pick any folder on your computer — confirmed rejects move safely to Recycle Bin / Trash."
            : "Load photos from your gallery to swipe through duplicates, blurry shots & clutter fast."}
        </span>
      </div>
    </div>

    {isDesktop && (
      <div className="pipeline-subpanel">
        <div className="pipeline-setting-row">
          <div className="pipeline-setting-meta">
            <strong>Folder to clean</strong>
            {localFolderPath ? (
              <code>{localFolderPath}</code>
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
            data-testid="btn-cleanup-pick-folder"
            onClick={onPickLocalFolder}
          >
            <FolderOpen size={14} />
            <span>{localFolderPath ? "Change" : "Choose Folder"}</span>
          </button>
        </div>
      </div>
    )}

    {!isDesktop && (
      <div className="cleanup-honest-callout" data-testid="cleanup-browser-notice">
        <AlertTriangle size={15} />
        <span>
          <strong>Heads up:</strong> Mobile &amp; web browsers cannot delete directly from your
          device&apos;s Camera Roll. Swipe fast to build your Trash Queue and copy a 1-tap delete
          checklist — or use <strong>DarkKnight Desktop</strong> for direct Recycle Bin deletion.
        </span>
      </div>
    )}

    <div className="pipeline-subpanel">
      <div className="pipeline-subhead">
        <Sparkles size={13} />
        <span>Group Similar Shots &amp; Duplicates</span>
      </div>
      <div
        className="pipeline-look-segmented"
        role="radiogroup"
        aria-label="Similar Photo Grouping"
      >
        {BURST_SENSITIVITY_OPTIONS.map((opt) => (
          <button
            key={opt.key}
            type="button"
            role="radio"
            aria-checked={burstSensitivity === opt.key}
            data-testid={`cleanup-burst-${opt.key}`}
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
  </div>
);
