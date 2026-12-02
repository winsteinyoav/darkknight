import React, { useMemo, useState } from "react";
import {
  Camera,
  ChevronDown,
  ChevronRight,
  Clock,
  Plus,
  Redo2,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { useDevelop } from "../store/useDarkKnightStore";

export const HistorySnapshotsPanel: React.FC = () => {
  const {
    selectedPhoto,
    snapshots,
    historyEntries,
    historyIndex,
    canUndo,
    canRedo,
    createPhotoSnapshot,
    deletePhotoSnapshot,
    applySnapshot,
    undo,
    redo,
    jumpToHistory,
  } = useDevelop();

  const [snapshotsOpen, setSnapshotsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [creatingSnapshot, setCreatingSnapshot] = useState(false);
  const [snapshotName, setSnapshotName] = useState("");
  const [savingSnapshot, setSavingSnapshot] = useState(false);

  // Reverse chronological view (newest on top) while keeping original 0-based chronological index
  const reversedHistory = useMemo(
    () =>
      historyEntries
        .map((entry, chronoIndex) => ({ entry, chronoIndex }))
        .reverse(),
    [historyEntries]
  );

  const handleOpenCreateSnapshot = (e: React.MouseEvent) => {
    e.stopPropagation();
    setSnapshotsOpen(true);
    setSnapshotName(`Snapshot ${snapshots.length + 1}`);
    setCreatingSnapshot(true);
  };

  const handleSaveSnapshot = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = snapshotName.trim();
    if (!trimmed || savingSnapshot) return;
    setSavingSnapshot(true);
    try {
      const created = await createPhotoSnapshot(trimmed);
      if (created) {
        setSnapshotName("");
        setCreatingSnapshot(false);
      }
    } finally {
      setSavingSnapshot(false);
    }
  };

  const disabled = !selectedPhoto;

  return (
    <>
      {/* SNAPSHOTS ACCORDION */}
      <section className="accordion-section" data-testid="panel-snapshots">
        <div
          className="accordion-header"
          onClick={() => setSnapshotsOpen((o) => !o)}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setSnapshotsOpen((o) => !o);
            }
          }}
        >
          <span className="accordion-title">
            {snapshotsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <Camera size={12} className="accordion-icon" />
            <span>Snapshots</span>
          </span>
          <button
            type="button"
            data-testid="btn-create-snapshot"
            className="accordion-action-btn"
            disabled={disabled}
            onClick={handleOpenCreateSnapshot}
            title="Save named snapshot for this photo"
            aria-label="Create Snapshot"
          >
            <Plus size={13} />
          </button>
        </div>

        {snapshotsOpen && (
          <div className="accordion-body">
            {creatingSnapshot && (
              <form
                className="inline-create-form"
                onSubmit={(e) => void handleSaveSnapshot(e)}
              >
                <input
                  type="text"
                  data-testid="snapshot-name-input"
                  className="inline-create-input"
                  placeholder="Snapshot name..."
                  maxLength={64}
                  value={snapshotName}
                  onChange={(e) => setSnapshotName(e.target.value)}
                  autoFocus
                />
                <div className="inline-create-actions">
                  <button
                    type="submit"
                    data-testid="btn-save-snapshot"
                    className="dk-btn dk-btn-primary dk-btn-xs"
                    disabled={!snapshotName.trim() || savingSnapshot}
                  >
                    Save
                  </button>
                  <button
                    type="button"
                    className="dk-btn dk-btn-ghost dk-btn-xs"
                    onClick={() => setCreatingSnapshot(false)}
                    aria-label="Cancel snapshot creation"
                  >
                    <X size={12} />
                  </button>
                </div>
              </form>
            )}

            {snapshots.length === 0 ? (
              <div className="sidebar-empty-hint">No snapshots saved</div>
            ) : (
              snapshots.map((snap) => (
                <div
                  key={snap.id}
                  data-testid={`snapshot-item-${snap.id}`}
                  className="sidebar-list-row snapshot-row"
                  onClick={() => applySnapshot(snap)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") applySnapshot(snap);
                  }}
                >
                  <span className="sidebar-row-label truncate" title={snap.name}>
                    {snap.name}
                  </span>
                  <button
                    type="button"
                    data-testid={`btn-delete-snapshot-${snap.id}`}
                    className="row-delete-btn"
                    title={`Delete snapshot "${snap.name}"`}
                    aria-label={`Delete snapshot ${snap.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void deletePhotoSnapshot(snap.id);
                    }}
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              ))
            )}
          </div>
        )}
      </section>

      {/* HISTORY ACCORDION */}
      <section
        className="accordion-section accordion-section-grow"
        data-testid="panel-history"
      >
        <div
          className="accordion-header"
          onClick={() => setHistoryOpen((o) => !o)}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setHistoryOpen((o) => !o);
            }
          }}
        >
          <span className="accordion-title">
            {historyOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <Clock size={12} className="accordion-icon" />
            <span>History</span>
          </span>
          <div
            className="history-header-actions"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              data-testid="btn-undo"
              className="accordion-action-btn"
              disabled={!canUndo}
              onClick={undo}
              title={typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent) ? "Undo (Cmd+Z)" : "Undo (Ctrl+Z)"}
              aria-label="Undo"
            >
              <Undo2 size={12} />
            </button>
            <button
              type="button"
              data-testid="btn-redo"
              className="accordion-action-btn"
              disabled={!canRedo}
              onClick={redo}
              title={typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent) ? "Redo (Cmd+Shift+Z)" : "Redo (Ctrl+Shift+Z)"}
              aria-label="Redo"
            >
              <Redo2 size={12} />
            </button>
          </div>
        </div>

        {historyOpen && (
          <div className="accordion-body history-list-body">
            {reversedHistory.length === 0 ? (
              <div className="sidebar-empty-hint">No edit history</div>
            ) : (
              reversedHistory.map(({ entry, chronoIndex }) => {
                const isActive = chronoIndex === historyIndex;
                const isFuture = chronoIndex > historyIndex;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    data-testid={`history-item-${chronoIndex}`}
                    data-active={isActive ? "true" : "false"}
                    data-future={isFuture ? "true" : "false"}
                    className={`sidebar-list-row history-row ${
                      isActive ? "is-active" : ""
                    } ${isFuture ? "is-redo-future" : ""}`}
                    onClick={() => jumpToHistory(chronoIndex)}
                  >
                    <span className="sidebar-row-label truncate">
                      {entry.label}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        )}
      </section>
    </>
  );
};
