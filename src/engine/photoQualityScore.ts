import type { PhotoRecord } from "../types/darkknight";
import { isRawFormat } from "../types/darkknight";
import type {
  DuplicateGroup,
  DuplicatePhotoAssessment,
  PhotoQualityTag,
  QualityTagSeverity,
} from "../types/ipc";

export type CullDecision = "keep" | "throw" | "undecided";
export type QualityThresholdMode = "absolute" | "relative";

export const DEFAULT_ABSOLUTE_THRESHOLD = 80;
export const DEFAULT_RELATIVE_DELTA = 10;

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
  if (iso <= 800) return 92;
  if (iso <= 1600) return 82;
  if (iso <= 3200) return 68;
  if (iso <= 6400) return 48;
  if (iso <= 12800) return 28;
  return 12;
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
 * Pure-TS quality scorer & defect tagger for browser-mode duplicate scans and fallback
 * assessments when backend assessments are unavailable.
 */
export function assessPhotoQualityTs(
  photo: PhotoRecord,
  decoded?: { rgba: Uint8ClampedArray; width: number; height: number } | null
): DuplicatePhotoAssessment {
  const isRaw = isPhotoRaw(photo);
  let sharpness = 72;
  let blownPct = 0;
  let crushedPct = 0;
  let noiseEst = 14;
  let motionScore = 10;

  if (decoded && decoded.width >= 4 && decoded.height >= 4) {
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
    let flatNoiseSum = 0;
    let flatNoiseCount = 0;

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
        if (gx + gy < 18) {
          flatNoiseSum += lap;
          flatNoiseCount++;
        }
      }
    }
    const meanLap = lapCount > 0 ? lapSum / lapCount : 12;
    sharpness = clamp(meanLap * 3.4, 5, 100);
    const meanFlat = flatNoiseCount > 0 ? flatNoiseSum / flatNoiseCount : 4;
    noiseEst = clamp(meanFlat * 4.5, 4, 95);
    const ratio =
      Math.max(gxSum, gySum) / Math.max(1e-3, Math.min(gxSum, gySum));
    motionScore =
      ratio > 1.75 && sharpness < 55
        ? clamp((ratio - 1.5) * 45 + (55 - sharpness), 0, 100)
        : clamp((ratio - 1.4) * 15, 0, 45);
  } else {
    // Metadata-only fallback when pixels are not decoded
    const mp = (photo.width * photo.height) / 1_000_000;
    sharpness = clamp(66 + Math.min(18, mp * 0.7) + photo.rating * 2.5, 35, 95);
  }

  const focusVerdict =
    motionScore >= 60
      ? "motionBlurred"
      : sharpness < 30
        ? "blurry"
        : sharpness < 48
          ? "soft"
          : sharpness >= 68
            ? "sharp"
            : "acceptable";
  const focusScore =
    focusVerdict === "sharp"
      ? 100
      : focusVerdict === "acceptable"
        ? 80
        : focusVerdict === "soft"
          ? 45
          : focusVerdict === "blurry"
            ? 15
            : 10;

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

  const cleanImg = clamp(100 - noiseEst, 0, 100);
  const iso = photo.exif?.iso ?? null;
  const noiseScore =
    iso && iso > 0 ? 0.6 * cleanImg + 0.4 * isoCleanliness(iso) : cleanImg;
  const fidelityScore = isRaw
    ? 100
    : photo.format.toLowerCase() === "tiff"
      ? 80
      : photo.format.toLowerCase() === "png"
        ? 65
        : 50;

  let quality =
    0.46 * (0.7 * sharpness + 0.3 * focusScore) +
    0.28 * exposureScore +
    0.18 * noiseScore +
    0.08 * fidelityScore;

  if (focusVerdict === "motionBlurred") quality = Math.min(quality, 58);
  else if (focusVerdict === "blurry") quality = Math.min(quality, 52);
  if (exposureVerdict === "overexposed" && blownPct >= 20) {
    quality = Math.min(quality, 64);
  }
  if (noiseEst >= 34 || (iso !== null && iso >= 6400)) {
    quality = Math.min(quality, 76);
  }

  const tags: PhotoQualityTag[] = [];
  const pushTag = (
    id: string,
    label: string,
    severity: QualityTagSeverity,
    detail?: string
  ) => tags.push({ id, label, severity, detail });

  if (focusVerdict === "motionBlurred") {
    pushTag("motion_blur", "Motion Blur", "danger", `Motion blur score ${Math.round(motionScore)}/100`);
  } else if (focusVerdict === "blurry") {
    pushTag("blurry", "Blurry", "danger", `Sharpness ${Math.round(sharpness)}/100`);
  } else if (focusVerdict === "soft") {
    pushTag("soft_focus", "Soft Focus", "warn", `Sharpness ${Math.round(sharpness)}/100`);
  } else if (focusVerdict === "sharp" && noiseEst < 26 && (iso ?? 0) < 3200) {
    pushTag("sharp", "Sharp", "positive", `Crisp focus (${Math.round(sharpness)}/100)`);
  }

  if (blownPct >= 12) {
    pushTag("blown_highlights", "Blown Highlights", "danger", `Clipped highlights: ${blownPct.toFixed(1)}%`);
  }
  if (crushedPct >= 25) {
    pushTag("crushed_shadows", "Crushed Shadows", "warn", `Crushed shadows: ${crushedPct.toFixed(1)}%`);
  }
  if (iso && iso >= 1600) {
    pushTag("high_iso", `High ISO ${iso}`, iso >= 3200 ? "danger" : "warn", `Captured at ISO ${iso}`);
  }
  if (noiseEst >= 22) {
    const heavy = noiseEst >= 34;
    pushTag(
      "noisy",
      heavy ? "Heavy Noise" : "Noisy",
      heavy ? "danger" : "warn",
      `Measured noise: ${Math.round(noiseEst)}/100`
    );
  }
  const shutterSecs = parseShutterSeconds(photo.exif?.shutterSpeed);
  if (shutterSecs !== null && shutterSecs >= 1 / 30 - 1e-4 && motionScore >= 35) {
    pushTag("slow_shutter", `Slow Shutter (${photo.exif?.shutterSpeed})`, "warn");
  }
  if (isRaw) {
    pushTag("raw", photo.format.toUpperCase(), "neutral", "Camera RAW master");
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

  const sortedIds = group.photoIds.slice().sort((a, b) => {
    const aa = assessmentsById.get(a);
    const ab = assessmentsById.get(b);
    const pa = photoById.get(a);
    const pb = photoById.get(b);
    return (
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

  const orderedAssessments: DuplicatePhotoAssessment[] = [];
  for (let i = 0; i < sortedIds.length; i++) {
    const pid = sortedIds[i];
    const base = assessmentsById.get(pid);
    if (!base) continue;
    const tags =
      i === 0 && !base.tags.some((t) => t.id === "top_pick")
        ? [
            {
              id: "top_pick",
              label: "Top Pick",
              severity: "positive" as const,
              detail: "Highest technical quality in this group",
            },
            ...base.tags,
          ]
        : base.tags.slice();
    orderedAssessments.push({ ...base, tags });
  }

  return {
    ...group,
    photoIds: sortedIds,
    bestPhotoId: sortedIds[0] ?? group.bestPhotoId,
    assessments: orderedAssessments,
  };
}

/**
 * Computes DarkKnight's default staged Keep/Throw recommendation for a photo inside a quality-sorted
 * duplicate/burst group: keeps rank #1 AND any photo meeting the user's acceptable quality threshold
 * (or already flagged Pick).
 */
export function computeDefaultCullDecision(params: {
  rank: number;
  qualityScore: number;
  groupBestScore: number;
  existingFlag?: PhotoRecord["flag"];
  mode: QualityThresholdMode;
  threshold: number;
}): CullDecision {
  const { rank, qualityScore, groupBestScore, existingFlag, mode, threshold } = params;
  if (rank === 0 || existingFlag === "pick") return "keep";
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
