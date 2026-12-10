import React, { useState } from "react";
import { ChevronDown, Database, HardDrive, Smartphone, Trash2 } from "lucide-react";
import type { DriveCacheStats } from "../types/ipc";

function formatCacheMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${Math.max(1, Math.round(mb))} MB`;
}

export interface MaintenanceDrawerProps {
  isDesktop: boolean;
  isAndroid?: boolean;
  ledgerCounts: { delivered: number; skipped: number };
  queueCounts: { pending: number; total: number; demo: number };
  cleaningQueue: boolean;
  showInstallApp: boolean;
  driveCacheStats?: DriveCacheStats | null;
  maxDriveCacheGb?: number;
  freeingDriveCache?: boolean;
  onChangeMaxDriveCacheGb?: (gb: number) => void;
  onFreeDriveCache?: () => void;
  onRemoveDemoPhotos: () => void;
  onClearPendingQueue: () => void;
  onClearAllQueue: () => void;
  onResetMemory: () => void;
  onInstallApp: () => void;
}

export const PipelineMaintenanceDrawer: React.FC<MaintenanceDrawerProps> = ({
  isDesktop,
  isAndroid = false,
  ledgerCounts,
  queueCounts,
  cleaningQueue,
  showInstallApp,
  driveCacheStats = null,
  maxDriveCacheGb = 4,
  freeingDriveCache = false,
  onChangeMaxDriveCacheGb,
  onFreeDriveCache,
  onRemoveDemoPhotos,
  onClearPendingQueue,
  onClearAllQueue,
  onResetMemory,
  onInstallApp,
}) => {
  const [open, setOpen] = useState(false);
  const [confirmMode, setConfirmMode] = useState<"pending" | "all" | null>(null);
  const rememberedTotal = ledgerCounts.delivered + ledgerCounts.skipped;

  return (
    <div className={`pipeline-maintenance-card ${open ? "is-open" : ""}`}>
      <button
        type="button"
        className="pipeline-maintenance-toggle"
        data-testid="btn-toggle-maintenance"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="maintenance-title">
          <Database size={14} />
          <span>Storage &amp; Maintenance</span>
        </span>
        <span className="maintenance-summary tabular-nums">
          {queueCounts.pending} queued · {rememberedTotal} remembered
          <ChevronDown size={15} className={`maintenance-chevron ${open ? "is-open" : ""}`} />
        </span>
      </button>

      {open && (
        <div className="pipeline-maintenance-body">
          <div className="maintenance-block">
            <div className="maintenance-row-head">
              <strong>Review Queue</strong>
              <span className="tabular-nums">
                {queueCounts.pending} unreviewed · {queueCounts.total} total
                {queueCounts.demo > 0 ? ` (${queueCounts.demo} sample)` : ""}
              </span>
            </div>
            <p className="maintenance-caption">
              Clears DarkKnight&apos;s workspace queue only — originals are never deleted.
            </p>
            {confirmMode ? (
              <div className="maintenance-confirm-bar">
                <button
                  type="button"
                  className="dk-btn dk-btn-secondary"
                  onClick={() => setConfirmMode(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="dk-btn dk-btn-danger"
                  data-testid={
                    confirmMode === "pending"
                      ? "btn-cleanup-confirm-pending"
                      : "btn-cleanup-confirm-all"
                  }
                  disabled={cleaningQueue}
                  onClick={() => {
                    const m = confirmMode;
                    setConfirmMode(null);
                    if (m === "pending") onClearPendingQueue();
                    else onClearAllQueue();
                  }}
                >
                  {confirmMode === "pending"
                    ? `Confirm Clear ${queueCounts.pending}`
                    : `Confirm Clear All ${queueCounts.total}`}
                </button>
              </div>
            ) : (
              <div className="maintenance-action-grid">
                {queueCounts.demo > 0 && (
                  <button
                    type="button"
                    className="dk-btn dk-btn-secondary is-span-full"
                    data-testid="btn-cleanup-remove-demos"
                    disabled={cleaningQueue}
                    onClick={onRemoveDemoPhotos}
                  >
                    <Trash2 size={13} />
                    <span>Remove Sample ({queueCounts.demo})</span>
                  </button>
                )}
                {queueCounts.pending > 0 && (
                  <button
                    type="button"
                    className="dk-btn dk-btn-secondary"
                    data-testid="btn-cleanup-clear-pending"
                    disabled={cleaningQueue}
                    onClick={() => setConfirmMode("pending")}
                  >
                    <Trash2 size={13} />
                    <span>Clear Pending ({queueCounts.pending})</span>
                  </button>
                )}
                {queueCounts.total > 0 && (
                  <button
                    type="button"
                    className="dk-btn dk-btn-danger"
                    data-testid="btn-cleanup-clear-all"
                    disabled={cleaningQueue}
                    onClick={() => setConfirmMode("all")}
                  >
                    <Trash2 size={13} />
                    <span>Clear All ({queueCounts.total})</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {isAndroid && (
            <div className="maintenance-block" data-testid="maintenance-drive-cache-block">
              <div className="pipeline-setting-row">
                <div className="pipeline-setting-meta">
                  <strong>
                    <HardDrive size={12} style={{ marginRight: 5, verticalAlign: "-1px" }} aria-hidden="true" />
                    Offline RAW Cache: {formatCacheMb(driveCacheStats?.totalBytes ?? 0)} /{" "}
                    {maxDriveCacheGb} GB
                  </strong>
                  <span>
                    {driveCacheStats
                      ? `${driveCacheStats.fileCount} cached RAWs · Drive originals and Pictures/DarkKnight exports are untouched.`
                      : "Drive originals and Pictures/DarkKnight exports are untouched."}
                  </span>
                </div>
                {onFreeDriveCache && (
                  <button
                    type="button"
                    className="dk-btn dk-btn-secondary"
                    data-testid="btn-maintenance-free-drive-cache"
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
                  style={{ marginTop: 8 }}
                  role="radiogroup"
                  aria-label="Offline RAW Cache Limit"
                >
                  {[2, 4, 8].map((gb) => (
                    <button
                      key={gb}
                      type="button"
                      role="radio"
                      aria-checked={maxDriveCacheGb === gb}
                      className={`pipeline-seg-btn ${maxDriveCacheGb === gb ? "is-active" : ""}`}
                      onClick={() => onChangeMaxDriveCacheGb(gb)}
                    >
                      {gb} GB
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="maintenance-block pipeline-setting-row">
            <div className="pipeline-setting-meta">
              <strong>Sync History</strong>
              <span>
                {ledgerCounts.delivered} delivered · {ledgerCounts.skipped} skipped (omitted on future syncs)
              </span>
            </div>
            <button
              type="button"
              className="dk-btn dk-btn-secondary"
              data-testid="btn-reset-pipeline-memory"
              onClick={onResetMemory}
            >
              Reset
            </button>
          </div>

          {!isDesktop && showInstallApp && (
            <div className="maintenance-block pipeline-setting-row">
              <div className="pipeline-setting-meta">
                <strong>Install DarkKnight</strong>
                <span>Add to Home Screen for full-screen review.</span>
              </div>
              <button type="button" className="dk-btn dk-btn-secondary" onClick={onInstallApp}>
                <Smartphone size={13} />
                <span>Install</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
