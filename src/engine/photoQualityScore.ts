import type { PhotoRecord } from "../types/darkknight";
import { isRawFormat } from "../types/darkknight";
import type {
  CatalogScanReport,
  DuplicateGroup,
  DuplicatePhotoAssessment,
  PhotoQualityTag,
  QualityTagSeverity,
} from "../types/ipc";

export type CullDecision = "keep" | "throw" | "undecided";
export type QualityThresholdMode = "absolute" | "relative";
export type CullAutoStagePreset = "best1" | "acceptable" | "defects" | "manual";

export const DEFAULT_ABSOLUTE_THRESHOLD = 80;
export const DEFAULT_RELATIVE_DELTA = 8;

export function parseShutterSeconds(raw?: string | null): number | null {
  if (!raw) return null;
  const s = raw.trim().replace(/s$/i, "").trim();
  if (!s) return null;
  if (s.includes("/")) {
    const [nStr, dStr] = s.split("/", 2);
    const n = Number(nStr.trim());
    const d = Number(dStr.trim());
    if (Number.isFinite(n) && Number.isFinite(d) && n > 0 && d > 0) return n / d;
    return null;
  }
  const v = Number(s);
  return Number.isFinite(v) && v > 0 ? v : null;
}

function isoCleanliness(iso: number): number {
  if (iso <= 400) return 100;
  if (iso <= 800) return 94;
  if (iso <= 1600) return 85;
  if (iso <= 3200) return 72;
  if (iso <= 6400) return 52;
  if (iso <= 12800) return 32;
  return 16;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function isPhotoRaw(photo: PhotoRecord): boolean {
  if (isRawFormat(photo.format)) return true;
  const ext = photo.fileName.split(".").pop() ?? "";
  return isRawFormat(ext);
}

/**
 * Pure-TS quality scorer & precision-first defect tagger (`v0.62.0`) for browser-mode
 * duplicate scans and fallback assessments when backend assessments are unavailable.
 * Mirrors Rust `cull_quality.rs`: silence on clean daylight frames, EXIF ISO sanity gating,
 * and corroborated defect tags only.
 */
export function assessPhotoQualityTs(
  photo: PhotoRecord,
  decoded?: { rgba: Uint8ClampedArray; width: number; height: number } | null
): DuplicatePhotoAssessment {
  const isRaw = isPhotoRaw(photo);
  let sharpness = 72;
  let blownPct = 0;
  let crushedPct = 0;
  let noiseEst = 6;
  let chromaNoiseEst = 4;
  let noiseConfidence = 0;
  let motionScore = 10;

  if (decoded && decoded.width >= 8 && decoded.height >= 8) {
    const { rgba, width: w, height: h } = decoded;
    const n = w * h;
    const luma = new Float32Array(n);
    let blown = 0;
    let crushed = 0;
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const r = rgba[o];
      const g = rgba[o + 1];
      const b = rgba[o + 2];
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      luma[i] = y;
      if (y >= 250 || (r >= 252 && g >= 252 && b >= 252)) blown++;
      if (y <= 6) crushed++;
    }
    blownPct = (blown / n) * 100;
    crushedPct = (crushed / n) * 100;

    let lapSum = 0;
    let lapCount = 0;
    let gxSum = 0;
    let gySum = 0;
    const flatY: number[] = [];
    const flatC: number[] = [];

    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const i = row + x;
        const c = luma[i];
        const gx = Math.abs(luma[i + 1] - luma[i - 1]);
        const gy = Math.abs(luma[i + w] - luma[i - w]);
        gxSum += gx;
        gySum += gy;
        const lap = Math.abs(
          4 * c - luma[i - 1] - luma[i + 1] - luma[i - w] - luma[i + w]
        );
        lapSum += lap;
        lapCount++;
        if (gx < 10 && gy < 10 && c > 12 && c < 245) {
          flatY.push(lap);
          if (x + 2 < w) {
            const o1 = i * 4;
            const o2 = (i + 2) * 4;
            const dcb = Math.abs((rgba[o1 + 2] - rgba[o1 + 1]) - (rgba[o2 + 2] - rgba[o2 + 1]));
            const dcr = Math.abs((rgba[o1] - rgba[o1 + 1]) - (rgba[o2] - rgba[o2 + 1]));
            flatC.push(0.5 * (dcb + dcr));
          }
        }
      }
    }
    const meanLap = lapCount > 0 ? lapSum / lapCount : 12;
    sharpness = clamp(meanLap * 3.4, 5, 100);
    noiseConfidence = clamp(flatY.length / Math.max(24, n * 0.08), 0, 1);
    if (flatY.length >= 16) {
      flatY.sort((a, b) => a - b);
      const medY = flatY[Math.floor(flatY.length / 2)];
      noiseEst = clamp(medY * 1.4, 2, 95);
    }
    if (flatC.length >= 16) {
      flatC.sort((a, b) => a - b);
      const medC = flatC[Math.floor(flatC.length / 2)];
      chromaNoiseEst = clamp(medC * 1.8, 2, 95);
    }
    const ratio = Math.max(gxSum, gySum) / Math.max(1e-3, Math.min(gxSum, gySum));
    motionScore =
      ratio > 1.75 && sharpness < 55
        ? clamp((ratio - 1.5) * 45 + (55 - sharpness), 0, 100)
        : clamp((ratio - 1.4) * 15, 0, 45);
  } else {
    const mp = (photo.width * photo.height) / 1_000_000;
    sharpness = clamp(66 + Math.min(18, mp * 0.7) + photo.rating * 2.5, 35, 95);
  }

  const shutterSecs = parseShutterSeconds(photo.exif?.shutterSpeed);
  const fastShutter = shutterSecs !== null && shutterSecs <= 1 / 250 + 1e-6;
  const focusVerdict =
    motionScore >= 65 && !fastShutter
      ? "motionBlurred"
      : sharpness < 28
        ? "blurry"
        : sharpness < 46
          ? "soft"
          : sharpness >= 68
            ? "sharp"
            : "acceptable";
  const focusScore =
    focusVerdict === "sharp"
      ? 100
      : focusVerdict === "acceptable"
        ? 82
        : focusVerdict === "soft"
          ? 52
          : focusVerdict === "blurry"
            ? 18
            : 12;

  const exposureVerdict =
    blownPct >= 14
      ? "overexposed"
      : crushedPct >= 30
        ? "underexposed"
        : "wellExposed";
  const exposureScore = clamp(
    (exposureVerdict === "wellExposed" ? 100 : 38) -
      blownPct * 0.65 -
      crushedPct * 0.4,
    0,
    100
  );

  const iso = photo.exif?.iso ?? null;
  const isoClean = iso && iso > 0 ? isoCleanliness(iso) : 92;
  const measuredClean = clamp(100 - Math.max(noiseEst, chromaNoiseEst) * 1.15, 0, 100);
  const pixelWeight = clamp(noiseConfidence * 0.65, 0, 0.65);
  const noiseScore =
    iso !== null && iso <= 400
      ? Math.max(92, (1 - pixelWeight) * isoClean + pixelWeight * measuredClean)
      : (1 - pixelWeight) * isoClean + pixelWeight * measuredClean;

  const fidelityScore = isRaw
    ? 100
    : photo.format.toLowerCase() === "tiff"
      ? 80
      : photo.format.toLowerCase() === "png"
        ? 65
        : 55;

  let quality =
    0.48 * (0.72 * sharpness + 0.28 * focusScore) +
    0.28 * exposureScore +
    0.18 * noiseScore +
    0.06 * fidelityScore;

  if (focusVerdict === "motionBlurred") quality = Math.min(quality, 58);
  else if (focusVerdict === "blurry") quality = Math.min(quality, 52);
  if (exposureVerdict === "overexposed" && blownPct >= 20) {
    quality = Math.min(quality, 64);
  }
  const isoHigh = iso !== null && iso >= 3200;
  const isoVeryHigh = iso !== null && iso >= 6400;
  const confirmedHeavyNoise =
    (isoVeryHigh && noiseConfidence >= 0.4 && noiseEst >= 20) ||
    ((iso === null || iso >= 1600) && noiseConfidence >= 0.65 && noiseEst >= 26 && chromaNoiseEst >= 14);
  const confirmedModNoise =
    !confirmedHeavyNoise &&
    ((isoHigh && noiseConfidence >= 0.4 && noiseEst >= 14) ||
      ((iso === null || iso >= 800) && noiseConfidence >= 0.6 && noiseEst >= 20 && chromaNoiseEst >= 10));

  if (confirmedHeavyNoise || isoVeryHigh) quality = Math.min(quality, 76);

  const tags: PhotoQualityTag[] = [];
  const pushTag = (
    id: string,
    label: string,
    severity: QualityTagSeverity,
    detail?: string
  ) => tags.push({ id, label, severity, detail });

  if (focusVerdict === "motionBlurred") {
    pushTag("motion_blur", "Motion Blur", "danger", `Directional blur (${Math.round(motionScore)}/100)`);
  } else if (focusVerdict === "blurry") {
    pushTag("blurry", "Blurry", "danger", `Out of focus (${Math.round(sharpness)}/100)`);
  }

  if (blownPct >= 14) {
    pushTag("blown_highlights", "Blown Highlights", "danger", `Clipped highlights: ${blownPct.toFixed(1)}%`);
  }
  if (crushedPct >= 28) {
    pushTag("crushed_shadows", "Crushed Shadows", "warn", `Crushed shadows: ${crushedPct.toFixed(1)}%`);
  }
  if (confirmedHeavyNoise) {
    pushTag(
      "noisy",
      "Heavy Noise",
      "danger",
      `Verified noise (luma ${Math.round(noiseEst)}, chroma ${Math.round(chromaNoiseEst)})`
    );
  } else if (confirmedModNoise) {
    pushTag(
      "noisy",
      "Noisy",
      "warn",
      `Visible grain (luma ${Math.round(noiseEst)}, chroma ${Math.round(chromaNoiseEst)})`
    );
  } else if (iso !== null && iso >= 6400) {
    pushTag("high_iso", `High ISO ${iso}`, "warn", `Captured at ISO ${iso}`);
  }
  if (shutterSecs !== null && shutterSecs >= 1 / 30 - 1e-4 && motionScore >= 40) {
    pushTag("slow_shutter", `Slow Shutter (${photo.exif?.shutterSpeed})`, "warn");
  }

  return {
    photoId: photo.id,
    qualityScore: Math.round(clamp(quality, 0, 100)),
    sharpnessScore: Math.round(clamp(sharpness, 0, 100)),
    exposureScore: Math.round(clamp(exposureScore, 0, 100)),
    noiseScore: Math.round(clamp(noiseScore, 0, 100)),
    motionBlurScore: Math.round(clamp(motionScore, 0, 100)),
    blownHighlightsPct: Math.round(blownPct * 10) / 10,
    crushedShadowsPct: Math.round(crushedPct * 10) / 10,
    focusVerdict,
    exposureVerdict,
    isRaw,
    sensorVerified: false,
    relativeNote: null,
    tags,
  };
}

export function sortAndAnnotateDuplicateGroupTs(
  group: DuplicateGroup,
  photoById: ReadonlyMap<string, PhotoRecord>,
  assessmentsById: ReadonlyMap<string, DuplicatePhotoAssessment>
): DuplicateGroup {
  const flagRank = (f?: PhotoRecord["flag"]) =>
    f === "pick" ? 2 : f === "reject" ? 0 : 1;

  const sharpVals = group.photoIds
    .map((pid) => assessmentsById.get(pid)?.sharpnessScore ?? 0)
    .sort((a, b) => a - b);
  const maxSharp = sharpVals[sharpVals.length - 1] ?? 0;
  const medSharp = sharpVals[Math.floor(sharpVals.length / 2)] ?? 0;
  const hasRaw = group.photoIds.some((pid) => assessmentsById.get(pid)?.isRaw);
  const hasNonRaw = group.photoIds.some((pid) => !(assessmentsById.get(pid)?.isRaw ?? false));
  const mixedRawJpeg = hasRaw && hasNonRaw;

  const rankKey = (pid: string): number => {
    const a = assessmentsById.get(pid);
    if (!a) return 0;
    const sharpRel = clamp(a.sharpnessScore - medSharp, -25, 25);
    const rawBonus = mixedRawJpeg && a.isRaw ? 4 : 0;
    return a.qualityScore * 2 + sharpRel + rawBonus;
  };

  const sortedIds = group.photoIds.slice().sort((a, b) => {
    const aa = assessmentsById.get(a);
    const ab = assessmentsById.get(b);
    const pa = photoById.get(a);
    const pb = photoById.get(b);
    return (
      (rankKey(b) - rankKey(a)) ||
      ((ab?.qualityScore ?? 0) - (aa?.qualityScore ?? 0)) ||
      ((ab?.sharpnessScore ?? 0) - (aa?.sharpnessScore ?? 0)) ||
      (Number(ab?.isRaw ?? false) - Number(aa?.isRaw ?? false)) ||
      (Number(pa?.isVirtualCopy ?? false) - Number(pb?.isVirtualCopy ?? false)) ||
      ((pb ? pb.width * pb.height : 0) - (pa ? pa.width * pa.height : 0)) ||
      (flagRank(pb?.flag) - flagRank(pa?.flag)) ||
      ((pb?.rating ?? 0) - (pa?.rating ?? 0)) ||
      a.localeCompare(b)
    );
  });

  const runnerUp = sortedIds[1] ? assessmentsById.get(sortedIds[1]) : undefined;
  const orderedAssessments: DuplicatePhotoAssessment[] = [];

  for (let i = 0; i < sortedIds.length; i++) {
    const pid = sortedIds[i];
    const base = assessmentsById.get(pid);
    if (!base) continue;
    const tags = base.tags.filter(
      (t) => !["top_pick", "sharpest", "softer", "raw_master"].includes(t.id)
    );
    let relativeNote: string | null = null;
    const viable =
      base.qualityScore >= 55 &&
      base.focusVerdict !== "blurry" &&
      base.focusVerdict !== "motionBlurred";

    if (i === 0 && viable) {
      const leadQ = runnerUp ? base.qualityScore - runnerUp.qualityScore : 10;
      const leadSharp = runnerUp ? base.sharpnessScore - runnerUp.sharpnessScore : 0;
      const isTie =
        Boolean(runnerUp) &&
        Math.abs(leadQ) <= 2 &&
        Math.abs(leadSharp) <= 4 &&
        !(mixedRawJpeg && base.isRaw);

      if (isTie) {
        relativeNote = "Close tie — pick expression";
        tags.unshift({
          id: "top_pick",
          label: "Best",
          severity: "positive",
          detail: "Tied for highest technical quality in this group",
        });
      } else if (leadSharp >= 5 && base.sharpnessScore >= 58) {
        relativeNote = `+${leadSharp} sharper than #2`;
        tags.unshift({
          id: "sharpest",
          label: "Sharpest",
          severity: "positive",
          detail: `Clearly sharpest frame in group (+${leadSharp} vs #2)`,
        });
      } else {
        relativeNote = "Best in group";
        tags.unshift({
          id: "top_pick",
          label: "Best",
          severity: "positive",
          detail: "Highest technical quality in this group",
        });
      }
    } else if (i > 0 && maxSharp >= 45) {
      const drop = maxSharp - base.sharpnessScore;
      if (drop >= 12) {
        relativeNote = `-${drop} softer than Best`;
        if (!tags.some((t) => t.id === "blurry" || t.id === "motion_blur")) {
          tags.push({
            id: "softer",
            label: "Softer",
            severity: "warn",
            detail: `Sharpness ${base.sharpnessScore} vs group best ${maxSharp}`,
          });
        }
      }
    }

    if (mixedRawJpeg && base.isRaw) {
      tags.push({
        id: "raw_master",
        label: "RAW",
        severity: "neutral",
        detail: "Camera RAW master (paired with JPEG in group)",
      });
    }

    orderedAssessments.push({ ...base, relativeNote, tags });
  }

  return {
    ...group,
    photoIds: sortedIds,
    bestPhotoId: sortedIds[0] ?? group.bestPhotoId,
    assessments: orderedAssessments,
  };
}

/**
 * Computes DarkKnight's default staged Keep/Throw/Skip recommendation for a photo inside
 * a quality-sorted duplicate/burst group (`v0.62.0`).
 */
export function computeDefaultCullDecision(params: {
  rank: number;
  qualityScore: number;
  groupBestScore: number;
  existingFlag?: PhotoRecord["flag"];
  hasDangerDefect?: boolean;
  preset?: CullAutoStagePreset;
  mode?: QualityThresholdMode;
  threshold?: number;
}): CullDecision {
  const {
    rank,
    qualityScore,
    groupBestScore,
    existingFlag,
    hasDangerDefect = false,
    preset,
    mode = "relative",
    threshold = DEFAULT_RELATIVE_DELTA,
  } = params;

  if (existingFlag === "pick") return "keep";
  if (existingFlag === "reject") return "throw";

  if (preset === "manual") {
    return "undecided";
  }
  if (preset === "defects") {
    return hasDangerDefect ? "throw" : "undecided";
  }
  if (preset === "best1") {
    return rank === 0 ? "keep" : "throw";
  }
  if (preset === "acceptable") {
    if (rank === 0) return "keep";
    if (hasDangerDefect) return "throw";
    return qualityScore >= groupBestScore - threshold ? "keep" : "throw";
  }

  // Legacy mode compatibility
  if (rank === 0) return "keep";
  if (mode === "absolute") {
    return qualityScore >= threshold ? "keep" : "throw";
  }
  return qualityScore >= groupBestScore - threshold ? "keep" : "throw";
}

export function resolveCullDecision(
  photoId: string,
  defaultDecision: CullDecision,
  manualDecisions: Readonly<Record<string, CullDecision>>
): CullDecision {
  return manualDecisions[photoId] ?? defaultDecision;
}

export function qualityToneClass(score: number): "is-high" | "is-mid" | "is-low" {
  if (score >= 80) return "is-high";
  if (score >= 60) return "is-mid";
  return "is-low";
}

export function formatExifTelemetry(photo?: PhotoRecord | null): string {
  if (!photo) return "";
  const parts: string[] = [
    photo.format.toUpperCase(),
    `${photo.width}×${photo.height}`,
  ];
  const e = photo.exif;
  if (e?.focalLength) parts.push(`${Math.round(e.focalLength)}mm`);
  if (e?.aperture) parts.push(`f/${e.aperture}`);
  if (e?.shutterSpeed) parts.push(e.shutterSpeed);
  if (e?.iso) parts.push(`ISO ${e.iso}`);
  return parts.join(" · ");
}

export function buildFallbackScanReport(allPhotos: PhotoRecord[]): CatalogScanReport {
  const started = typeof performance !== "undefined" ? performance.now() : Date.now();
  const buckets = new Map<string, PhotoRecord[]>();
  const offlinePhotoIds: string[] = [];

  for (const photo of allPhotos) {
    if (photo.filePath.startsWith("missing://")) offlinePhotoIds.push(photo.id);
    const key = photo.parentPhotoId ?? photo.filePath;
    const list = buckets.get(key);
    if (list) list.push(photo);
    else buckets.set(key, [photo]);
  }

  const photoById = new Map(allPhotos.map((p) => [p.id, p]));
  const assessedById = new Map<string, DuplicatePhotoAssessment>();
  const groups: DuplicateGroup[] = [];
  let idx = 1;
  for (const members of buckets.values()) {
    if (members.length < 2) continue;
    for (const m of members) {
      if (!assessedById.has(m.id)) assessedById.set(m.id, assessPhotoQualityTs(m, null));
    }
    const baseGroup: DuplicateGroup = {
      id: `grp-${idx++}`,
      kind: "duplicate",
      photoIds: members.map((m) => m.id),
      bestPhotoId: members[0].id,
      similarityPct: 100,
      maxHammingDistance: 0,
    };
    groups.push(sortAndAnnotateDuplicateGroupTs(baseGroup, photoById, assessedById));
  }

  const elapsed = (typeof performance !== "undefined" ? performance.now() : Date.now()) - started;
  return {
    scannedCount: allPhotos.length,
    duplicateGroupCount: groups.length,
    burstGroupCount: 0,
    offlineCount: offlinePhotoIds.length,
    offlinePhotoIds,
    groups,
    durationMs: Math.max(1, Math.round(elapsed)),
  };
}
