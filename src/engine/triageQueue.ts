import type { Flag, PhotoRecord } from "../types/darkknight";
import type {
  CatalogScanReport,
  DuplicatePhotoAssessment,
  PhotoQualityTag,
} from "../types/ipc";
import { assessPhotoQualityTs } from "./photoQualityScore";

export type TriageItemKind = "solo" | "burst" | "duplicate";
export type TriageFilterMode =
  | "all"
  | "pending"
  | "bursts"
  | "flagged"
  | "kept"
  | "discarded";

export interface TriageItem {
  id: string;
  kind: TriageItemKind;
  /** Earliest chronological timestamp (ms since epoch, or 0 if unknown) for strict timeline ordering. */
  sortTimestampMs: number;
  /** Tie-breaker filename for deterministic chronological ordering when timestamps match. */
  sortKey: string;
  /** Ordered photo IDs inside this item: for bursts/duplicates, ranked best-first; for solo, [photoId]. */
  photoIds: string[];
  /** Recommended top pick photo ID (best quality rank in bursts, or the solo photo itself). */
  bestPhotoId: string;
  /** Per-photo quality assessments (sharpness, exposure, noise, defect tags). */
  assessments: Record<string, DuplicatePhotoAssessment>;
  /** Calm summary tags for the item (worst/notable defect tags on primary or siblings). */
  primaryTags: PhotoQualityTag[];
  /** Review status derived purely from photo flags (pick = kept, reject = discarded, none = pending). */
  status: "pending" | "kept" | "discarded" | "mixed";
  keptCount: number;
  discardedCount: number;
  pendingCount: number;
  hasDangerDefect: boolean;
}

export interface TriageSummaryStats {
  totalItems: number;
  reviewedItems: number;
  pendingItems: number;
  burstGroupCount: number;
  flaggedDefectItems: number;
  keptItems: number;
  discardedItems: number;
  totalPhotos: number;
  keptPhotos: number;
  discardedPhotos: number;
  pendingPhotos: number;
}

/**
 * Parses EXIF / ISO capture timestamp into epoch milliseconds for strict chronological sorting.
 * Supports ISO-8601 (`2026-03-14T17:22:09Z`) and EXIF (`2026:03:14 17:22:09`).
 */
export function parsePhotoTimestampMs(photo: PhotoRecord): number {
  const raw = (photo.capturedAt || photo.importedAt || "").trim();
  if (!raw) return 0;
  // Convert EXIF "YYYY:MM:DD HH:MM:SS" -> "YYYY-MM-DDTHH:MM:SS"
  const normalized = /^\d{4}:\d{2}:\d{2}\s/.test(raw)
    ? `${raw.slice(0, 4)}-${raw.slice(5, 7)}-${raw.slice(8, 10)}T${raw.slice(11)}`
    : raw;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

function summarizeGroupFlags(
  photoIds: readonly string[],
  photoById: ReadonlyMap<string, PhotoRecord>
): {
  status: TriageItem["status"];
  keptCount: number;
  discardedCount: number;
  pendingCount: number;
} {
  let keptCount = 0;
  let discardedCount = 0;
  let pendingCount = 0;
  for (const id of photoIds) {
    const flag = photoById.get(id)?.flag ?? "none";
    if (flag === "pick") keptCount++;
    else if (flag === "reject") discardedCount++;
    else pendingCount++;
  }
  let status: TriageItem["status"] = "pending";
  if (pendingCount === 0) {
    if (keptCount > 0 && discardedCount === 0) status = "kept";
    else if (discardedCount > 0 && keptCount === 0) status = "discarded";
    else status = "kept"; // burst resolved with winner(s) kept & siblings discarded
  } else if (keptCount > 0 || discardedCount > 0) {
    status = "mixed";
  }
  return { status, keptCount, discardedCount, pendingCount };
}

/**
 * Builds the unified, strictly chronological Inbox Triage Queue combining:
 * - Multi-frame burst & duplicate clusters (ranked best-pick first internally)
 * - Solo photos (not belonging to any multi-frame cluster)
 *
 * Every item is ordered strictly chronologically by its earliest frame's capture timestamp
 * (with deterministic filename tie-break) so timeline order is ALWAYS preserved.
 */
export function buildChronologicalTriageQueue(
  allPhotos: readonly PhotoRecord[],
  scanReport: CatalogScanReport | null
): { items: TriageItem[]; stats: TriageSummaryStats } {
  const photoById = new Map<string, PhotoRecord>();
  for (const p of allPhotos) {
    photoById.set(p.id, p);
  }

  const groupedPhotoIds = new Set<string>();
  const items: TriageItem[] = [];

  if (scanReport && Array.isArray(scanReport.groups)) {
    for (const g of scanReport.groups) {
      const validIds = g.photoIds.filter((id) => photoById.has(id) && !groupedPhotoIds.has(id));
      if (validIds.length < 2) continue;

      for (const id of validIds) groupedPhotoIds.add(id);

      const assessments: Record<string, DuplicatePhotoAssessment> = {};
      if (g.assessments) {
        for (const a of g.assessments) {
          if (photoById.has(a.photoId)) assessments[a.photoId] = a;
        }
      }
      for (const id of validIds) {
        if (!assessments[id]) {
          const photo = photoById.get(id)!;
          assessments[id] = assessPhotoQualityTs(photo, null);
        }
      }

      // Chronological anchor = earliest capture time among all frames in this burst
      let minTs = Number.POSITIVE_INFINITY;
      let earliestName = "";
      for (const id of validIds) {
        const photo = photoById.get(id)!;
        const ts = parsePhotoTimestampMs(photo);
        if (ts > 0 && ts < minTs) {
          minTs = ts;
          earliestName = photo.fileName;
        } else if (
          (ts === minTs || (!Number.isFinite(minTs) && ts === 0)) &&
          (!earliestName || photo.fileName.localeCompare(earliestName) < 0)
        ) {
          earliestName = photo.fileName;
        }
      }
      const sortTimestampMs = Number.isFinite(minTs) ? minTs : 0;

      const bestPhotoId =
        g.bestPhotoId && validIds.includes(g.bestPhotoId)
          ? g.bestPhotoId
          : validIds[0];

      const primaryTags = assessments[bestPhotoId]?.tags ?? [];
      const hasDangerDefect = validIds.some((id) =>
        Boolean(assessments[id]?.tags.some((t) => t.severity === "danger"))
      );
      const flagSummary = summarizeGroupFlags(validIds, photoById);

      items.push({
        id: g.id || `grp_${validIds[0]}`,
        kind: g.kind === "duplicate" ? "duplicate" : "burst",
        sortTimestampMs,
        sortKey: earliestName.toLowerCase(),
        photoIds: validIds,
        bestPhotoId,
        assessments,
        primaryTags,
        ...flagSummary,
        hasDangerDefect,
      });
    }
  }

  // Add all solo photos not in any multi-frame group into the exact same chronological stream
  for (const photo of allPhotos) {
    if (groupedPhotoIds.has(photo.id)) continue;
    const assessment = assessPhotoQualityTs(photo, null);
    const hasDangerDefect = assessment.tags.some((t) => t.severity === "danger");
    const flagSummary = summarizeGroupFlags([photo.id], photoById);
    items.push({
      id: `solo_${photo.id}`,
      kind: "solo",
      sortTimestampMs: parsePhotoTimestampMs(photo),
      sortKey: photo.fileName.toLowerCase(),
      photoIds: [photo.id],
      bestPhotoId: photo.id,
      assessments: { [photo.id]: assessment },
      primaryTags: assessment.tags,
      ...flagSummary,
      hasDangerDefect,
    });
  }

  // Strict chronological ordering (ascending capture time, deterministic filename + ID tie-break)
  items.sort((a, b) => {
    if (a.sortTimestampMs !== b.sortTimestampMs) {
      if (a.sortTimestampMs === 0) return 1;
      if (b.sortTimestampMs === 0) return -1;
      return a.sortTimestampMs - b.sortTimestampMs;
    }
    const keyCmp = a.sortKey.localeCompare(b.sortKey);
    if (keyCmp !== 0) return keyCmp;
    return a.id.localeCompare(b.id);
  });

  let reviewedItems = 0;
  let burstGroupCount = 0;
  let flaggedDefectItems = 0;
  let keptItems = 0;
  let discardedItems = 0;
  let keptPhotos = 0;
  let discardedPhotos = 0;
  let pendingPhotos = 0;

  for (const item of items) {
    if (item.pendingCount === 0) reviewedItems++;
    if (item.kind !== "solo") burstGroupCount++;
    if (item.hasDangerDefect) flaggedDefectItems++;
    if (item.keptCount > 0) keptItems++;
    if (item.discardedCount > 0) discardedItems++;
    keptPhotos += item.keptCount;
    discardedPhotos += item.discardedCount;
    pendingPhotos += item.pendingCount;
  }

  return {
    items,
    stats: {
      totalItems: items.length,
      reviewedItems,
      pendingItems: items.length - reviewedItems,
      burstGroupCount,
      flaggedDefectItems,
      keptItems,
      discardedItems,
      totalPhotos: allPhotos.length,
      keptPhotos,
      discardedPhotos,
      pendingPhotos,
    },
  };
}

export function filterTriageItems(
  items: readonly TriageItem[],
  mode: TriageFilterMode
): TriageItem[] {
  if (mode === "all") return [...items];
  if (mode === "pending") return items.filter((i) => i.pendingCount > 0);
  if (mode === "bursts") return items.filter((i) => i.kind !== "solo");
  if (mode === "flagged") return items.filter((i) => i.hasDangerDefect);
  if (mode === "kept") return items.filter((i) => i.keptCount > 0);
  if (mode === "discarded") return items.filter((i) => i.discardedCount > 0);
  return [...items];
}

export type PhotoFlagLookup = ReadonlyMap<string, Flag> | ((photoId: string) => Flag);

function lookupPhotoFlag(photoId: string, photoFlags?: PhotoFlagLookup): Flag {
  if (!photoFlags) return "none";
  if (typeof photoFlags === "function") return photoFlags(photoId);
  return photoFlags.get(photoId) ?? "none";
}

/**
 * Picks the first actionable photo ID in `item.photoIds`:
 * - When `!includeReviewed` (pending triage mode), returns the first photo whose flag is `"none"`,
 *   falling back to `item.photoIds[0] ?? null` ONLY if none are pending.
 * - When `includeReviewed` is true, returns `item.photoIds[0] ?? null`.
 */
export function pickFirstActionablePhotoId(
  item: TriageItem,
  photoFlags?: PhotoFlagLookup,
  includeReviewed = false
): string | null {
  if (item.photoIds.length === 0) return null;
  if (includeReviewed || !photoFlags) {
    return item.photoIds[0] ?? null;
  }
  for (const id of item.photoIds) {
    if (lookupPhotoFlag(id, photoFlags) === "none") {
      return id;
    }
  }
  return item.photoIds[0] ?? null;
}

/**
 * Picks the next burst/duplicate sibling to view after deciding (Keep or Delete) on
 * `item.photoIds[currentPhotoIdx]`.
 * - In pending mode (`!includeReviewed`): searches strictly forward (`cur + 1 .. len - 1`),
 *   then wraps (`0 .. cur - 1`), matching strictly `flag === "none"`.
 * - In reviewed mode (`includeReviewed`): searches strictly forward ONLY (`cur + 1 .. len - 1`)
 *   for any sibling, and wraps (`0 .. cur - 1`) ONLY for `flag === "none"` (preventing
 *   infinite ping-pong loops on already-reviewed bursts like `[A1(pick), A2(pick)]`).
 */
export function pickNextBurstSiblingAfterDecision(
  item: TriageItem,
  currentPhotoIdx: number,
  photoFlags: PhotoFlagLookup,
  includeReviewed = false
): string | null {
  const len = item.photoIds.length;
  if (len <= 1) return null;
  const clampedCur = Number.isFinite(currentPhotoIdx)
    ? Math.max(0, Math.min(len - 1, Math.floor(currentPhotoIdx)))
    : 0;
  for (let i = clampedCur + 1; i < len; i++) {
    const id = item.photoIds[i];
    if (includeReviewed || lookupPhotoFlag(id, photoFlags) === "none") {
      return id;
    }
  }
  for (let i = 0; i < clampedCur; i++) {
    const id = item.photoIds[i];
    if (lookupPhotoFlag(id, photoFlags) === "none") {
      return id;
    }
  }
  return null;
}

/** Backward-compatible alias for `pickNextBurstSiblingAfterDecision`. */
export const pickNextBurstSiblingAfterDiscard = pickNextBurstSiblingAfterDecision;

/**
 * Resolves the exact `(itemIdx, photoIdx, photoId)` for a pinned photo ID across live catalog
 * streaming, earlier-timestamp insertions, solo->burst merges, burst member re-ranking, and
 * sequential group-ID renumbering — guaranteeing the viewer NEVER teleports to a different photo.
 */
export function resolveStableActiveSelection(
  visibleItems: readonly TriageItem[],
  pinnedPhotoId: string | null,
  fallbackItemIdx = 0,
  options?: {
    photoFlags?: PhotoFlagLookup;
    includeReviewed?: boolean;
  }
): { itemIdx: number; photoIdx: number; photoId: string | null } {
  if (visibleItems.length === 0) {
    return { itemIdx: -1, photoIdx: 0, photoId: null };
  }
  if (pinnedPhotoId) {
    for (let i = 0; i < visibleItems.length; i++) {
      const pIdx = visibleItems[i].photoIds.indexOf(pinnedPhotoId);
      if (pIdx >= 0) {
        return { itemIdx: i, photoIdx: pIdx, photoId: pinnedPhotoId };
      }
    }
  }
  const safeIdx = Number.isFinite(fallbackItemIdx)
    ? Math.max(0, Math.min(Math.floor(fallbackItemIdx), visibleItems.length - 1))
    : 0;
  const fallbackItem = visibleItems[safeIdx];
  const actionableId = pickFirstActionablePhotoId(
    fallbackItem,
    options?.photoFlags,
    options?.includeReviewed ?? false
  );
  const actionableIdx = actionableId ? fallbackItem.photoIds.indexOf(actionableId) : 0;
  return {
    itemIdx: safeIdx,
    photoIdx: actionableIdx >= 0 ? actionableIdx : 0,
    photoId: actionableId,
  };
}

/**
 * Steps linearly and cyclically (`delta = -1 | +1`) across every photo in `visibleItems`,
 * stepping through burst/duplicate siblings first and wrapping seamlessly between the first
 * and last photos (first + Left -> last; last + Right -> first).
 */
export function stepCyclicTriagePhoto(
  visibleItems: readonly TriageItem[],
  currentPhotoId: string | null,
  delta: -1 | 1,
  skipPhotoIds?: ReadonlySet<string>
): { photoId: string; itemId: string } | null {
  const flat: Array<{ photoId: string; itemId: string }> = [];
  for (const item of visibleItems) {
    for (const pid of item.photoIds) {
      if (skipPhotoIds && pid !== currentPhotoId && skipPhotoIds.has(pid)) continue;
      flat.push({ photoId: pid, itemId: item.id });
    }
  }
  if (flat.length < 2) return null;
  const curIdx = currentPhotoId ? flat.findIndex((e) => e.photoId === currentPhotoId) : -1;
  const baseIdx = curIdx >= 0 ? curIdx : 0;
  const nextIdx = (baseIdx + delta + flat.length) % flat.length;
  return flat[nextIdx] ?? null;
}

export interface TriageCountersInput {
  visibleItems: readonly TriageItem[];
  activeItem: TriageItem | null;
  activePhotoId: string | null;
  photoFlags: ReadonlyMap<string, Flag>;
  showAllReviewed: boolean;
  totalCatalogPhotos: number;
  pendingCatalogPhotos: number;
}

export interface TriageCountersResult {
  primaryText: string;
  burstBadgeText: string | null;
  progressPct: number;
  position: number | null;
  total: number;
  burstPosition: number | null;
  burstTotal: number;
}

/**
 * Pure counter computation for the Inbox Triage HUD (`X / Y`, burst badge, and hairline progress).
 * - In pending triage mode (`showAllReviewed === false`), counts strictly pending (`flag === "none"`)
 *   photos in the deck and strictly pending siblings in the active burst/duplicate group.
 * - When inspecting an already-kept (`"pick"`) or already-deleted (`"reject"`) burst sibling in
 *   pending mode, displays `Kept · Y left` / `To Delete · Y left` without inflating `Y` or showing `0 / Y`.
 * - Hides the burst badge whenever `<= 1` pending sibling remains in pending mode (never `1 similar (1/1)`).
 * - In reviewed archive mode (`showAllReviewed === true`), counts all visible photos and burst siblings.
 */
export function computeTriageCounters(input: TriageCountersInput): TriageCountersResult {
  const {
    visibleItems,
    activeItem,
    activePhotoId,
    photoFlags,
    showAllReviewed,
    totalCatalogPhotos,
    pendingCatalogPhotos,
  } = input;

  const rawPct =
    totalCatalogPhotos > 0
      ? Math.round(((totalCatalogPhotos - pendingCatalogPhotos) / totalCatalogPhotos) * 100)
      : 0;
  const progressPct = Math.max(0, Math.min(100, rawPct));

  if (showAllReviewed) {
    const orderedIds = visibleItems.flatMap((i) => i.photoIds);
    const total = orderedIds.length;
    const idx = activePhotoId ? orderedIds.indexOf(activePhotoId) : -1;
    const position = idx >= 0 ? idx + 1 : 1;
    const primaryText = `${position} / ${total}`;

    let burstBadgeText: string | null = null;
    let burstPosition: number | null = null;
    let burstTotal = 0;

    if (activeItem && activeItem.photoIds.length > 1) {
      burstTotal = activeItem.photoIds.length;
      const bIdx = activePhotoId ? activeItem.photoIds.indexOf(activePhotoId) : -1;
      burstPosition = bIdx >= 0 ? bIdx + 1 : 1;
      const label = activeItem.kind === "duplicate" ? "duplicates" : "similar";
      burstBadgeText = `· ${burstTotal} ${label} (${burstPosition}/${burstTotal})`;
    }

    return {
      primaryText,
      burstBadgeText,
      progressPct,
      position,
      total,
      burstPosition,
      burstTotal,
    };
  }

  const pendingOrderedIds: string[] = [];
  for (const item of visibleItems) {
    for (const pid of item.photoIds) {
      if ((photoFlags.get(pid) ?? "none") === "none") {
        pendingOrderedIds.push(pid);
      }
    }
  }

  const total = pendingOrderedIds.length;
  const activeFlag: Flag = activePhotoId ? (photoFlags.get(activePhotoId) ?? "none") : "none";

  let position: number | null;
  let primaryText: string;

  if (activeFlag === "none") {
    const idx = activePhotoId ? pendingOrderedIds.indexOf(activePhotoId) : -1;
    position = idx >= 0 ? idx + 1 : 1;
    primaryText = `${position} / ${total}`;
  } else {
    position = null;
    const statusLabel = activeFlag === "pick" ? "Kept" : "To Delete";
    primaryText = `${statusLabel} · ${total} left`;
  }

  let burstBadgeText: string | null = null;
  let burstPosition: number | null = null;
  let burstTotal = 0;

  if (activeItem && activeItem.photoIds.length > 1) {
    const pendingBurstIds = activeItem.photoIds.filter(
      (pid) => (photoFlags.get(pid) ?? "none") === "none"
    );
    const pendingCount = pendingBurstIds.length;
    burstTotal = pendingCount;
    const label = activeItem.kind === "duplicate" ? "duplicates" : "similar";

    if (pendingCount >= 2) {
      if (activeFlag === "none") {
        const k = activePhotoId ? pendingBurstIds.indexOf(activePhotoId) + 1 : 1;
        burstPosition = Math.max(1, k);
        burstBadgeText = `· ${pendingCount} ${label} (${burstPosition}/${pendingCount})`;
      } else {
        burstPosition = null;
        burstBadgeText = `· ${pendingCount} ${label}`;
      }
    }
  }

  return {
    primaryText,
    burstBadgeText,
    progressPct,
    position,
    total,
    burstPosition,
    burstTotal,
  };
}
