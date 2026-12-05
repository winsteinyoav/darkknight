import React from "react";
import { AlertCircle, CheckCircle2, Loader2 } from "lucide-react";
import { useSyncStatus } from "../services/syncStatusStore";

/**
 * Slim global live sync progress strip rendered right under TopBar whenever
 * background or manual Drive/Folder sync is active (or just finished).
 */
export const PipelineSyncBanner: React.FC = () => {
  const st = useSyncStatus();
  if (!st.syncing && st.phase !== "done" && st.phase !== "error") return null;
  if (!st.message) return null;

  const pct =
    st.syncing && st.total > 0
      ? Math.max(6, Math.min(100, Math.round((st.completed / st.total) * 100)))
      : st.phase === "done"
        ? 100
        : 0;

  return (
    <div
      className={`pipeline-sync-banner is-${st.phase}`}
      data-testid="pipeline-sync-banner"
      role="status"
      aria-live="polite"
    >
      <div className="pipeline-sync-banner-row">
        {st.syncing ? (
          <Loader2 size={13} className="spin sync-banner-icon" />
        ) : st.phase === "error" ? (
          <AlertCircle size={13} className="sync-banner-icon is-err" />
        ) : (
          <CheckCircle2 size={13} className="sync-banner-icon is-ok" />
        )}
        <span className="pipeline-sync-banner-text">{st.message}</span>
        {st.syncing && st.total > 0 && (
          <span className="pipeline-sync-banner-pct tabular-nums">
            {st.completed}/{st.total}
          </span>
        )}
      </div>
      {st.syncing && (
        <div className="pipeline-sync-banner-track" aria-hidden="true">
          <div
            className={`pipeline-sync-banner-fill ${st.total === 0 ? "is-indeterminate" : ""}`}
            style={st.total > 0 ? { width: `${pct}%` } : undefined}
          />
        </div>
      )}
    </div>
  );
};
