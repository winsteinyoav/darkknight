const RAW_EXTS = new Set([
  "cr3",
  "cr2",
  "dng",
  "nef",
  "arw",
  "raf",
  "orf",
  "rw2",
  "pef",
  "srw",
]);

const RASTER_EXTS = new Set([
  "jpg",
  "jpeg",
  "heic",
  "heif",
  "hif",
  "png",
  "webp",
  "avif",
  "tif",
  "tiff",
]);

function getExtLower(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).trim().toLowerCase() : "";
}

/**
 * Normalizes a photo filename stem by stripping extension and common edited/HDR suffixes
 * so `IMG_4007.CR3` and `IMG_4007.JPG` / `IMG_4007_edited.jpg` collapse to `img_4007`.
 */
export function normalizeMediaStem(fileName: string): string {
  const baseName = fileName.split(/[\\/]/).pop() ?? fileName;
  const dot = baseName.lastIndexOf(".");
  const stem = (dot >= 0 ? baseName.slice(0, dot) : baseName).trim().toLowerCase();
  return stem.replace(/(_edited|_uhdr|_hdr|-effects|~2)$/i, "");
}

/** Format priority rank: `.CR3` (3) > other RAW (2) > JPEG/HEIC/PNG/WebP (1) > non-image sidecar (0). */
export function getMediaFormatRank(fileName: string): number {
  const ext = getExtLower(fileName);
  if (ext === "cr3") return 3;
  if (RAW_EXTS.has(ext)) return 2;
  if (RASTER_EXTS.has(ext)) return 1;
  return 0;
}

/**
 * Two-pass deduplication of RAW+JPEG sibling pairs in any incoming batch, strictly preferring
 * `.CR3` > other camera RAW > JPEG/HEIC/PNG while preserving original order for distinct stems.
 * Never lets non-image sidecars (`.XMP`, `.THM`) hide a JPEG sibling or inflate counts.
 */
export function dedupePreferCr3Batch<T>(
  items: readonly T[],
  getName: (item: T) => string
): { selected: T[]; collapsedJpegCount: number } {
  const maxRankByStem = new Map<string, number>();

  for (let i = 0; i < items.length; i += 1) {
    const name = getName(items[i]);
    const stem = normalizeMediaStem(name);
    if (!stem) continue;
    const rank = getMediaFormatRank(name);
    if (rank <= 0) continue;
    const prev = maxRankByStem.get(stem) ?? 0;
    if (rank > prev) maxRankByStem.set(stem, rank);
  }

  const selected: T[] = [];
  let collapsedJpegCount = 0;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const name = getName(item);
    const stem = normalizeMediaStem(name);
    const rank = getMediaFormatRank(name);
    const maxRank = stem ? (maxRankByStem.get(stem) ?? 0) : 0;

    // When a RAW sibling (rank >= 2) exists for this stem, drop EVERY lower-rank image sibling!
    if (maxRank >= 2 && rank > 0 && rank < maxRank) {
      if (rank === 1) collapsedJpegCount += 1;
      continue;
    }
    selected.push(item);
  }

  return { selected, collapsedJpegCount };
}
