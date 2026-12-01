import React, { useEffect, useMemo, useState } from "react";
import { ArrowRight, CalendarClock, Clock, X } from "lucide-react";
import { useCatalog, useUi } from "../store/useDarkKnightStore";

type ShiftMode = "relative" | "exact";
type RelativeParts = { days: string; hours: string; minutes: string; seconds: string };

const ZERO_PARTS: RelativeParts = { days: "0", hours: "0", minutes: "0", seconds: "0" };
const TZ_QUICK_PILLS: ReadonlyArray<{ label: string; hours: number }> = [
  { label: "-8h", hours: -8 }, { label: "-2h", hours: -2 }, { label: "-1h (DST)", hours: -1 },
  { label: "+1h (DST)", hours: 1 }, { label: "+2h", hours: 2 }, { label: "+8h", hours: 8 },
];
const RELATIVE_FIELDS: ReadonlyArray<{ key: keyof RelativeParts; label: string; testId: string }> = [
  { key: "days", label: "Days", testId: "input-shift-days" },
  { key: "hours", label: "Hours", testId: "input-shift-hours" },
  { key: "minutes", label: "Minutes", testId: "input-shift-minutes" },
  { key: "seconds", label: "Seconds", testId: "input-shift-seconds" },
];

const pad2 = (n: number): string => String(Math.trunc(n)).padStart(2, "0");
const parseIntField = (raw: string): number => (Number.isFinite(Number(raw)) ? Math.trunc(Number(raw)) : 0);

export function formatLocalTimestamp(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function toDatetimeLocalValue(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formatDeltaBadge(offsetSeconds: number): string {
  if (offsetSeconds === 0) return "No change";
  const abs = Math.abs(offsetSeconds);
  const d = Math.floor(abs / 86400), h = Math.floor((abs % 86400) / 3600), m = Math.floor((abs % 3600) / 60), s = abs % 60;
  const parts = [d ? `${d}d` : "", h ? `${h}h` : "", m ? `${m}m` : "", s || (!d && !h && !m) ? `${s}s` : ""].filter(Boolean);
  return `${offsetSeconds > 0 ? "+" : "-"}${parts.join(" ")}`;
}

export const DateTimeShiftModal: React.FC = () => {
  const { dateShiftModalOpen, closeDateShiftModal } = useUi();
  const { photos, allPhotos, selectedPhoto, selectedPhotoIds, shiftCaptureTimeBatch } = useCatalog();

  const [mode, setMode] = useState<ShiftMode>("relative");
  const [parts, setParts] = useState<RelativeParts>(ZERO_PARTS);
  const [exactDatetime, setExactDatetime] = useState("");
  const [isApplying, setIsApplying] = useState(false);

  const targetPhotos = useMemo(() => {
    const source = allPhotos.length > 0 ? allPhotos : photos;
    if (selectedPhotoIds.length > 1) {
      const idSet = new Set(selectedPhotoIds);
      const matched = source.filter((p) => idSet.has(p.id));
      if (matched.length > 0) return matched;
    }
    return selectedPhoto ? [selectedPhoto] : [];
  }, [allPhotos, photos, selectedPhoto, selectedPhotoIds]);

  const heroPhoto = selectedPhoto ?? targetPhotos[0] ?? null;
  const heroBaseMs = useMemo(() => {
    if (!heroPhoto) return Date.now();
    const parsed = Date.parse(heroPhoto.capturedAt ?? heroPhoto.importedAt);
    return Number.isFinite(parsed) ? parsed : Date.now();
  }, [heroPhoto]);

  useEffect(() => {
    if (!dateShiftModalOpen) return;
    setMode("relative");
    setParts(ZERO_PARTS);
    setExactDatetime(toDatetimeLocalValue(heroBaseMs));
  }, [dateShiftModalOpen, heroBaseMs]);

  useEffect(() => {
    if (!dateShiftModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isApplying) { e.preventDefault(); closeDateShiftModal(); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dateShiftModalOpen, isApplying, closeDateShiftModal]);

  const offsetSeconds = useMemo(() => {
    if (mode === "relative") {
      return (
        parseIntField(parts.days) * 86400 + parseIntField(parts.hours) * 3600 +
        parseIntField(parts.minutes) * 60 + parseIntField(parts.seconds)
      );
    }
    if (!exactDatetime.trim()) return 0;
    const parsed = Date.parse(exactDatetime);
    return Number.isFinite(parsed) ? Math.round((parsed - heroBaseMs) / 1000) : 0;
  }, [mode, parts, exactDatetime, heroBaseMs]);

  if (!dateShiftModalOpen || !heroPhoto) return null;

  const afterMs = heroBaseMs + offsetSeconds * 1000;
  const isBatch = targetPhotos.length > 1;
  const canConfirm = !isApplying && targetPhotos.length > 0 && offsetSeconds !== 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canConfirm) return;
    setIsApplying(true);
    try {
      const res = await shiftCaptureTimeBatch(targetPhotos.map((p) => p.id), offsetSeconds);
      if (res) closeDateShiftModal();
    } finally {
      setIsApplying(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget && !isApplying) closeDateShiftModal(); }}>
      <div
        className="modal-card modal-card-date-shift"
        role="dialog"
        aria-modal="true"
        aria-labelledby="date-shift-modal-title"
        data-testid="date-shift-modal"
      >
        <div className="modal-header">
          <div className="export-header-title-row">
            <h2 id="date-shift-modal-title" className="modal-title">
              <CalendarClock size={16} />
              <span>Edit Capture Time</span>
            </h2>
            <span className={`export-count-badge tabular-nums ${isBatch ? "is-batch" : ""}`}>
              {isBatch ? `${targetPhotos.length} selected photos` : "1 photo"}
            </span>
          </div>
          <button
            type="button"
            data-testid="btn-close-date-shift"
            className="modal-close-btn"
            onClick={closeDateShiftModal}
            disabled={isApplying}
            aria-label="Close Edit Capture Time modal"
          >
            <X size={16} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="modal-body date-shift-body">
            <div className="date-shift-mode-tabs" role="tablist" aria-label="Capture time shift mode">
              <button
                type="button" role="tab" aria-selected={mode === "relative"}
                data-testid="date-shift-mode-relative"
                className={`date-shift-mode-btn ${mode === "relative" ? "is-active" : ""}`}
                onClick={() => setMode("relative")}
              >
                Relative Shift (± Time)
              </button>
              <button
                type="button" role="tab" aria-selected={mode === "exact"}
                data-testid="date-shift-mode-exact"
                className={`date-shift-mode-btn ${mode === "exact" ? "is-active" : ""}`}
                onClick={() => setMode("exact")}
              >
                Set Hero Photo To Exact Time
              </button>
            </div>

            {mode === "relative" ? (
              <div className="date-shift-relative-panel">
                <div className="date-shift-tz-pills" aria-label="Timezone quick presets">
                  {TZ_QUICK_PILLS.map((pill) => (
                    <button
                      key={pill.label}
                      type="button"
                      className={`date-shift-pill ${parseIntField(parts.hours) === pill.hours ? "is-active" : ""}`}
                      onClick={() => setParts({ ...ZERO_PARTS, hours: String(pill.hours) })}
                    >
                      {pill.label}
                    </button>
                  ))}
                </div>
                <div className="date-shift-inputs-grid">
                  {RELATIVE_FIELDS.map((f) => (
                    <label key={f.key} className="date-shift-field">
                      <span className="form-label">{f.label}</span>
                      <input
                        type="number"
                        data-testid={f.testId}
                        className="date-shift-input tabular-nums"
                        value={parts[f.key]}
                        disabled={isApplying}
                        onChange={(e) => setParts((prev) => ({ ...prev, [f.key]: e.target.value }))}
                      />
                    </label>
                  ))}
                </div>
              </div>
            ) : (
              <div className="date-shift-exact-panel">
                <label htmlFor="dk-exact-datetime-input" className="form-label">
                  New Capture Date &amp; Time for {heroPhoto.fileName}
                </label>
                <input
                  id="dk-exact-datetime-input"
                  type="datetime-local"
                  step={1}
                  data-testid="input-shift-exact-datetime"
                  className="date-shift-input date-shift-exact-input tabular-nums"
                  value={exactDatetime}
                  disabled={isApplying}
                  onChange={(e) => setExactDatetime(e.target.value)}
                />
                {isBatch && (
                  <p className="date-shift-hint">
                    The same relative offset will be applied atomically to all {targetPhotos.length} selected photos.
                  </p>
                )}
              </div>
            )}

            <div className="date-shift-preview-card">
              <div className="date-shift-preview-header">
                <span className="date-shift-hero-name truncate">Hero: {heroPhoto.fileName}</span>
                <span className={`date-shift-delta-badge tabular-nums ${offsetSeconds !== 0 ? "is-shifted" : ""}`}>
                  {formatDeltaBadge(offsetSeconds)}
                </span>
              </div>
              <div className="date-shift-preview-row">
                <div className="date-shift-preview-col">
                  <span className="date-shift-preview-label">Before</span>
                  <span className="date-shift-preview-value tabular-nums" data-testid="date-shift-preview-before">
                    {formatLocalTimestamp(heroBaseMs)}
                  </span>
                </div>
                <ArrowRight size={14} className="date-shift-preview-arrow" aria-hidden="true" />
                <div className="date-shift-preview-col">
                  <span className="date-shift-preview-label">After</span>
                  <span className={`date-shift-preview-value tabular-nums ${offsetSeconds !== 0 ? "is-changed" : ""}`} data-testid="date-shift-preview-after">
                    {formatLocalTimestamp(afterMs)}
                  </span>
                </div>
              </div>
            </div>
          </div>

          <div className="modal-footer">
            <button type="button" className="dk-btn dk-btn-ghost" disabled={isApplying} onClick={closeDateShiftModal}>
              Cancel
            </button>
            <button type="submit" data-testid="btn-confirm-date-shift" className="dk-btn dk-btn-primary" disabled={!canConfirm}>
              <Clock size={14} />
              <span>{isApplying ? "Shifting..." : isBatch ? `Shift ${targetPhotos.length} Photos` : "Shift Capture Time"}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
