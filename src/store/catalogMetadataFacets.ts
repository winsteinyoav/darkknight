import type { ListPhotosFilter, PhotoRecord } from "../types/darkknight";

export type D14IsoRangeFilter = "low" | "mid" | "high";

export type D14ListPhotosFilter = ListPhotosFilter & {
  cameraModel?: string | null;
  lens?: string | null;
  isoRange?: D14IsoRangeFilter | null;
  format?: string | null;
};

export interface FacetBucket {
  value: string;
  label: string;
  slug: string;
  count: number;
}

export interface IsoFacetBucket {
  value: D14IsoRangeFilter;
  label: string;
  count: number;
}

export interface MetadataFacetsSummary {
  cameras: FacetBucket[];
  lenses: FacetBucket[];
  isoRanges: IsoFacetBucket[];
  formats: FacetBucket[];
}

export function slugifyFacet(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function classifyIsoRange(iso?: number | null): D14IsoRangeFilter | null {
  if (typeof iso !== "number" || !Number.isFinite(iso) || iso <= 0) return null;
  if (iso <= 200) return "low";
  return iso <= 1600 ? "mid" : "high";
}

export function normalizeCameraLabel(exif?: PhotoRecord["exif"] | null): string | null {
  if (!exif) return null;
  const model = exif.cameraModel?.trim() ?? "";
  const make = exif.cameraMake?.trim() ?? "";
  if (!model) return make || null;
  if (!make) return model;
  const makeLower = make.toLowerCase();
  const modelLower = model.toLowerCase();
  const spaceIdx = makeLower.indexOf(" ");
  const brand = spaceIdx > 0 ? makeLower.slice(0, spaceIdx) : makeLower;
  if (modelLower.startsWith(makeLower) || (brand.length >= 3 && modelLower.startsWith(brand))) {
    return model;
  }
  return `${make} ${model}`;
}

function normalizeFormatKey(raw?: string | null): string {
  const lower = (raw ?? "").trim().toLowerCase();
  return lower === "jpg" ? "jpeg" : lower;
}

export function hasMetadataFacetFilter(filter?: D14ListPhotosFilter | null): boolean {
  if (!filter) return false;
  return Boolean(
    filter.cameraModel?.trim() ||
      filter.lens?.trim() ||
      filter.isoRange ||
      filter.format?.trim()
  );
}

export function matchesMetadataFacets(photo: PhotoRecord, filter: D14ListPhotosFilter): boolean {
  if (filter.cameraModel?.trim()) {
    const target = filter.cameraModel.trim().toLowerCase();
    const rawModel = photo.exif?.cameraModel?.trim().toLowerCase() ?? "";
    const normLabel = normalizeCameraLabel(photo.exif)?.toLowerCase() ?? "";
    const rawMake = photo.exif?.cameraMake?.trim().toLowerCase() ?? "";
    const joined = rawMake && rawModel ? `${rawMake} ${rawModel}` : "";
    if (rawModel !== target && normLabel !== target && joined !== target) return false;
  }
  if (filter.lens?.trim()) {
    if ((photo.exif?.lens?.trim().toLowerCase() ?? "") !== filter.lens.trim().toLowerCase()) {
      return false;
    }
  }
  if (filter.isoRange && classifyIsoRange(photo.exif?.iso) !== filter.isoRange) {
    return false;
  }
  if (filter.format?.trim()) {
    if (normalizeFormatKey(photo.format) !== normalizeFormatKey(filter.format)) return false;
  }
  return true;
}

function sortBuckets(buckets: FacetBucket[]): FacetBucket[] {
  return buckets.sort((a, b) =>
    b.count !== a.count ? b.count - a.count : a.label.localeCompare(b.label)
  );
}

export function computeMetadataFacets(photos: readonly PhotoRecord[]): MetadataFacetsSummary {
  const cameraMap = new Map<string, { label: string; rawModel: string | null; mixed: boolean; count: number }>();
  const lensMap = new Map<string, { label: string; count: number }>();
  const formatMap = new Map<string, number>();
  let lowIso = 0;
  let midIso = 0;
  let highIso = 0;

  for (let i = 0; i < photos.length; i++) {
    const photo = photos[i];
    const exif = photo.exif;

    const camLabel = normalizeCameraLabel(exif);
    if (camLabel) {
      const key = camLabel.toLowerCase();
      const rawModel = exif?.cameraModel?.trim() || null;
      const acc = cameraMap.get(key);
      if (acc) {
        acc.count++;
        if (rawModel && acc.rawModel && acc.rawModel !== rawModel) acc.mixed = true;
      } else {
        cameraMap.set(key, { label: camLabel, rawModel, mixed: false, count: 1 });
      }
    }

    const lens = exif?.lens?.trim();
    if (lens) {
      const key = lens.toLowerCase();
      const acc = lensMap.get(key);
      if (acc) acc.count++;
      else lensMap.set(key, { label: lens, count: 1 });
    }

    const isoBucket = classifyIsoRange(exif?.iso);
    if (isoBucket === "low") lowIso++;
    else if (isoBucket === "mid") midIso++;
    else if (isoBucket === "high") highIso++;

    const fmt = normalizeFormatKey(photo.format);
    if (fmt) formatMap.set(fmt, (formatMap.get(fmt) ?? 0) + 1);
  }

  const cameras: FacetBucket[] = [];
  for (const acc of cameraMap.values()) {
    cameras.push({
      value: acc.mixed || !acc.rawModel ? acc.label : acc.rawModel,
      label: acc.label,
      slug: slugifyFacet(acc.label),
      count: acc.count,
    });
  }

  const lenses: FacetBucket[] = [];
  for (const acc of lensMap.values()) {
    lenses.push({ value: acc.label, label: acc.label, slug: slugifyFacet(acc.label), count: acc.count });
  }

  const formats: FacetBucket[] = [];
  for (const [fmt, count] of formatMap.entries()) {
    formats.push({ value: fmt, label: fmt.toUpperCase(), slug: fmt, count });
  }

  return {
    cameras: sortBuckets(cameras),
    lenses: sortBuckets(lenses),
    isoRanges: [
      { value: "low", label: "≤ 200", count: lowIso },
      { value: "mid", label: "201–1600", count: midIso },
      { value: "high", label: "> 1600", count: highIso },
    ],
    formats: sortBuckets(formats),
  };
}
