import {
  BatchXmpExportItem,
  ColorLabel,
  DkCatalogBackupCollection,
  DkCatalogBackupFile,
  EditSettings,
  IptcMetadata,
  PhotoRecord,
  PresetRecord,
  SmartCollectionRecord,
  SmartCollectionRule,
  SnapshotRecord,
  hasEdits,
  isRawFormat,
  normalizeEditSettings,
  normalizeIptcMetadata,
  normalizeKeywordsList,
} from "../../types/darkknight";
import { BUILTIN_PRESET_IDS } from "../builtinPresets";
import {
  isValidPhotoRecord,
  isValidPresetRecord,
  isValidSnapshotRecord,
  isValidStoredCollection,
  sanitizePhotoRecord,
} from "../../store/storageGuard";

// ============================================================================
// Built-in Smart Collections & Dynamic Rule Engine
// ============================================================================

export const BUILTIN_SMART_COLLECTIONS: readonly SmartCollectionRecord[] =
  Object.freeze([
    {
      id: "smart-5-star-picks",
      name: "5-Star Picks",
      matchMode: "all",
      rules: [
        { field: "rating", op: "gte", value: "5" },
        { field: "flag", op: "eq", value: "pick" },
      ],
      isBuiltin: true,
      photoCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "smart-edited-keepers",
      name: "Edited Keepers",
      matchMode: "all",
      rules: [
        { field: "hasEdits", op: "eq", value: "true" },
        { field: "flag", op: "neq", value: "reject" },
      ],
      isBuiltin: true,
      photoCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "smart-unedited-raws",
      name: "Unedited RAWs",
      matchMode: "all",
      rules: [
        { field: "hasEdits", op: "eq", value: "false" },
        { field: "format", op: "eq", value: "raw" },
      ],
      isBuiltin: true,
      photoCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ]);

export const BUILTIN_SMART_COLLECTION_IDS = new Set<string>(
  BUILTIN_SMART_COLLECTIONS.map((sc) => sc.id)
);

function compareStringRule(
  actual: string,
  op: SmartCollectionRule["op"],
  expected: string
): boolean {
  const a = actual.toLowerCase();
  const b = expected.toLowerCase();
  switch (op) {
    case "eq":
      return a === b;
    case "neq":
      return a !== b;
    case "contains":
      return a.includes(b);
    case "gte":
      return a >= b;
    case "lte":
      return a <= b;
  }
}

export function evaluateSmartCollectionRule(
  photo: PhotoRecord,
  rule: SmartCollectionRule
): boolean {
  const rawVal = rule.value.trim();
  const valLower = rawVal.toLowerCase();
  const field = rule.field as string;

  if (field === "rating") {
    const target = Number(rawVal);
    if (!Number.isFinite(target)) return false;
    switch (rule.op) {
      case "eq":
        return photo.rating === target;
      case "neq":
        return photo.rating !== target;
      case "gte":
        return photo.rating >= target;
      case "lte":
        return photo.rating <= target;
      case "contains":
        return String(photo.rating).includes(rawVal);
    }
  }

  if (field === "flag") {
    return compareStringRule(photo.flag, rule.op, valLower);
  }

  if (field === "colorLabel") {
    return compareStringRule(photo.colorLabel, rule.op, valLower);
  }

  if (field === "hasEdits" || field === "edited") {
    const edited = hasEdits(photo.edits);
    const want = valLower === "true" || valLower === "1" || valLower === "yes";
    return rule.op === "neq" ? edited !== want : edited === want;
  }

  if (field === "format" || field === "isRaw") {
    const fmt = photo.format.toLowerCase().replace(/^\./, "");
    if (field === "isRaw") {
      const wantRaw = valLower === "true" || valLower === "1" || valLower === "yes";
      const actualRaw = isRawFormat(fmt);
      return rule.op === "neq" ? actualRaw !== wantRaw : actualRaw === wantRaw;
    }
    if (valLower === "raw") {
      const actualRaw = isRawFormat(fmt);
      if (rule.op === "eq" || rule.op === "contains") return actualRaw;
      if (rule.op === "neq") return !actualRaw;
    }
    if (valLower === "jpeg" || valLower === "jpg") {
      const isJpg = fmt === "jpeg" || fmt === "jpg";
      if (rule.op === "eq") return isJpg;
      if (rule.op === "neq") return !isJpg;
    }
    return compareStringRule(fmt, rule.op, valLower);
  }

  if (field === "keyword") {
    const kws = normalizeKeywordsList(photo.keywords);
    if (!valLower) {
      return rule.op === "neq" ? kws.length > 0 : kws.length === 0;
    }
    switch (rule.op) {
      case "eq":
        return kws.some((k) => k === valLower);
      case "neq":
        return !kws.some((k) => k === valLower);
      case "contains":
        return kws.some((k) => k.includes(valLower));
      default:
        return kws.some((k) => compareStringRule(k, rule.op, valLower));
    }
  }

  if (field === "cameraModel") {
    const combined = [photo.exif.cameraMake, photo.exif.cameraModel]
      .filter(Boolean)
      .join(" ")
      .trim();
    const modelOnly = (photo.exif.cameraModel ?? "").trim();
    if (rule.op === "neq") {
      return (
        compareStringRule(combined, "neq", valLower) &&
        compareStringRule(modelOnly, "neq", valLower)
      );
    }
    return (
      compareStringRule(combined, rule.op, valLower) ||
      compareStringRule(modelOnly, rule.op, valLower)
    );
  }

  if (field === "fileName") {
    return compareStringRule(photo.fileName, rule.op, valLower);
  }

  return false;
}

export function evaluateSmartCollection(
  photo: PhotoRecord,
  sc: Pick<SmartCollectionRecord, "matchMode" | "rules">
): boolean {
  if (!sc.rules || sc.rules.length === 0) return false;
  if (sc.matchMode === "any") {
    return sc.rules.some((rule) => evaluateSmartCollectionRule(photo, rule));
  }
  return sc.rules.every((rule) => evaluateSmartCollectionRule(photo, rule));
}

// ============================================================================
// Adobe-Compatible RDF/XMP Sidecar Serializer & Parser
// ============================================================================

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function unescapeXml(raw: string): string {
  return raw
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

const COLOR_LABEL_TO_XMP: Record<ColorLabel, string> = {
  none: "",
  red: "Red",
  yellow: "Yellow",
  green: "Green",
  blue: "Blue",
  purple: "Purple",
};

const XMP_TO_COLOR_LABEL: Record<string, ColorLabel> = {
  red: "red",
  yellow: "yellow",
  green: "green",
  blue: "blue",
  purple: "purple",
};

export interface ParsedXmpSidecar {
  rating?: number;
  colorLabel?: ColorLabel;
  keywords?: string[];
  edits?: EditSettings;
  iptc?: IptcMetadata;
}

function buildDcBlocks(rawIptc?: Partial<IptcMetadata> | null): string {
  const iptc = normalizeIptcMetadata(rawIptc);
  const blocks: string[] = [];
  if (iptc.title) {
    blocks.push(
      `      <dc:title>\n        <rdf:Alt>\n          <rdf:li xml:lang="x-default">${escapeXml(iptc.title)}</rdf:li>\n        </rdf:Alt>\n      </dc:title>`
    );
  }
  if (iptc.caption) {
    blocks.push(
      `      <dc:description>\n        <rdf:Alt>\n          <rdf:li xml:lang="x-default">${escapeXml(iptc.caption)}</rdf:li>\n        </rdf:Alt>\n      </dc:description>`
    );
  }
  if (iptc.creator) {
    blocks.push(
      `      <dc:creator>\n        <rdf:Seq>\n          <rdf:li>${escapeXml(iptc.creator)}</rdf:li>\n        </rdf:Seq>\n      </dc:creator>`
    );
  }
  if (iptc.copyright) {
    blocks.push(
      `      <dc:rights>\n        <rdf:Alt>\n          <rdf:li xml:lang="x-default">${escapeXml(iptc.copyright)}</rdf:li>\n        </rdf:Alt>\n      </dc:rights>`
    );
  }
  return blocks.length > 0 ? `\n${blocks.join("\n")}` : "";
}

function readDcTextField(xml: string, qualifiedName: string): string | null {
  const escaped = qualifiedName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const elemMatch = new RegExp(`<${escaped}\\b[^>]*>([\\s\\S]*?)</${escaped}>`, "i").exec(xml);
  if (elemMatch) {
    const liMatch = /<rdf:li\b[^>]*>([\s\S]*?)<\/rdf:li>/i.exec(elemMatch[1]);
    const raw = liMatch ? liMatch[1] : elemMatch[1].replace(/<[^>]+>/g, "");
    const clean = unescapeXml(raw).trim();
    return clean.length > 0 ? clean : null;
  }
  return readXmpField(xml, qualifiedName);
}

export function serializePhotoToXmp(photo: PhotoRecord): string {
  const edits = normalizeEditSettings(photo.edits);
  const keywords = normalizeKeywordsList(photo.keywords);
  const labelStr = COLOR_LABEL_TO_XMP[photo.colorLabel] ?? "";
  const editsJson = JSON.stringify(edits);

  const subjectItems =
    keywords.length > 0
      ? keywords.map((kw) => `          <rdf:li>${escapeXml(kw)}</rdf:li>`).join("\n")
      : "";

  const subjectBlock =
    keywords.length > 0
      ? `      <dc:subject>\n        <rdf:Bag>\n${subjectItems}\n        </rdf:Bag>\n      </dc:subject>`
      : `      <dc:subject>\n        <rdf:Bag/>\n      </dc:subject>`;

  const labelAttr = labelStr ? `\n      xmp:Label="${escapeXml(labelStr)}"` : "";
  const dcBlocks = buildDcBlocks(photo.iptc);

  return `<?xml version="1.0" encoding="UTF-8"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="DarkKnight Studio 0.26">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about=""
      xmlns:xmp="http://ns.adobe.com/xap/1.0/"
      xmlns:dc="http://purl.org/dc/elements/1.1/"
      xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
      xmlns:dk="http://darkknight.studio/ns/1.0/"
      xmp:Rating="${photo.rating}"${labelAttr}
      crs:Version="15.0"
      crs:CameraProfile="${escapeXml(edits.cameraProfile)}"
      crs:Temperature="${Math.round(edits.temperature)}"
      crs:Tint="${Math.round(edits.tint)}"
      crs:Exposure2012="${edits.exposure.toFixed(2)}"
      crs:Contrast2012="${Math.round(edits.contrast)}"
      crs:Highlights2012="${Math.round(edits.highlights)}"
      crs:Shadows2012="${Math.round(edits.shadows)}"
      crs:Whites2012="${Math.round(edits.whites)}"
      crs:Blacks2012="${Math.round(edits.blacks)}"
      crs:Clarity2012="${Math.round(edits.clarity)}"
      crs:Dehaze="${Math.round(edits.dehaze)}"
      crs:Vibrance="${Math.round(edits.vibrance)}"
      crs:Saturation="${Math.round(edits.saturation)}"
      crs:Sharpness="${Math.round(edits.sharpness)}"
      crs:GrainAmount="${Math.round(edits.grainAmount)}"
      crs:LensManualDistortionAmount="${Math.round(edits.lensDistortion)}"
      crs:DefringePurpleAmount="${Math.round(edits.lensDefringe)}"
      crs:LensProfileVignettingScale="${Math.round(edits.lensVignette)}">
${subjectBlock}${dcBlocks}
      <dk:EditSettingsJson>${escapeXml(editsJson)}</dk:EditSettingsJson>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>
`;
}

function readXmpField(xml: string, qualifiedName: string): string | null {
  const escaped = qualifiedName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const attrMatch = new RegExp(`\\b${escaped}\\s*=\\s*"([^"]*)"`, "i").exec(xml);
  if (attrMatch) return unescapeXml(attrMatch[1]);

  const elemMatch = new RegExp(
    `<${escaped}[^>]*>([\\s\\S]*?)</${escaped}>`,
    "i"
  ).exec(xml);
  if (elemMatch) return unescapeXml(elemMatch[1].trim());
  return null;
}

const CRS_FIELD_MAP: readonly [string, keyof EditSettings][] = [
  ["crs:Exposure2012", "exposure"],
  ["crs:Contrast2012", "contrast"],
  ["crs:Highlights2012", "highlights"],
  ["crs:Shadows2012", "shadows"],
  ["crs:Whites2012", "whites"],
  ["crs:Blacks2012", "blacks"],
  ["crs:Clarity2012", "clarity"],
  ["crs:Dehaze", "dehaze"],
  ["crs:Vibrance", "vibrance"],
  ["crs:Saturation", "saturation"],
  ["crs:Temperature", "temperature"],
  ["crs:Tint", "tint"],
  ["crs:Sharpness", "sharpness"],
  ["crs:GrainAmount", "grainAmount"],
  ["crs:LensManualDistortionAmount", "lensDistortion"],
  ["crs:DefringePurpleAmount", "lensDefringe"],
  ["crs:LensProfileVignettingScale", "lensVignette"],
];

export function parseXmpSidecar(xml: string): ParsedXmpSidecar {
  if (typeof xml !== "string" || xml.trim().length === 0) {
    throw new Error("XMP sidecar content is empty");
  }
  const hasXmpMarker =
    /<x:xmpmeta\b/i.test(xml) ||
    /<rdf:Description\b/i.test(xml) ||
    /\b(?:xmp|crs|dk|dc):/i.test(xml);
  if (!hasXmpMarker) {
    throw new Error("Invalid XMP sidecar XML");
  }

  const parsed: ParsedXmpSidecar = {};

  const rawRating = readXmpField(xml, "xmp:Rating");
  if (rawRating !== null) {
    const num = Number(rawRating);
    if (Number.isFinite(num)) {
      parsed.rating = Math.max(0, Math.min(5, Math.round(num)));
    }
  }

  const rawLabel = readXmpField(xml, "xmp:Label");
  if (rawLabel !== null) {
    parsed.colorLabel = XMP_TO_COLOR_LABEL[rawLabel.trim().toLowerCase()] ?? "none";
  } else {
    parsed.colorLabel = "none";
  }

  const subjectMatch = /<dc:subject\b[^>]*>([\s\S]*?)<\/dc:subject>/i.exec(xml);
  if (subjectMatch) {
    const tags: string[] = [];
    const liRegex = /<rdf:li\b[^>]*>([\s\S]*?)<\/rdf:li>/gi;
    let m: RegExpExecArray | null;
    while ((m = liRegex.exec(subjectMatch[1])) !== null) {
      const text = unescapeXml(m[1]).trim();
      if (text.length > 0) tags.push(text);
    }
    parsed.keywords = normalizeKeywordsList(tags);
  }

  const dcTitle = readDcTextField(xml, "dc:title");
  const dcCaption = readDcTextField(xml, "dc:description");
  const dcCreator = readDcTextField(xml, "dc:creator");
  const dcCopyright = readDcTextField(xml, "dc:rights");
  if (dcTitle || dcCaption || dcCreator || dcCopyright) {
    parsed.iptc = normalizeIptcMetadata({
      title: dcTitle,
      caption: dcCaption,
      creator: dcCreator,
      copyright: dcCopyright,
    });
  }

  const dkJson = readXmpField(xml, "dk:EditSettingsJson");
  if (dkJson) {
    try {
      parsed.edits = normalizeEditSettings(
        JSON.parse(dkJson) as Partial<EditSettings>
      );
    } catch {
      // Fall through to crs:* parsing
    }
  }

  if (!parsed.edits) {
    const partial: Record<string, number | string> = {};
    for (const [crsName, key] of CRS_FIELD_MAP) {
      const v = readXmpField(xml, crsName);
      if (v === null) continue;
      const n = Number(v);
      if (Number.isFinite(n)) partial[key] = n;
    }
    const rawProfile = readXmpField(xml, "crs:CameraProfile");
    if (rawProfile && rawProfile.trim().length > 0) {
      partial.cameraProfile = rawProfile.trim().toLowerCase();
    }
    if (Object.keys(partial).length > 0) {
      parsed.edits = normalizeEditSettings(partial as Partial<EditSettings>);
    }
  }

  return parsed;
}

// ============================================================================
// Sprint D10 (ARCH-043): Catalog Backup / Restore Validation & Batch XMP Bundle
// ============================================================================

export function parseAndValidateCatalogBackup(
  rawJson: string
): DkCatalogBackupFile {
  if (typeof rawJson !== "string" || rawJson.trim().length === 0) {
    throw new Error("Catalog backup payload is empty");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    const detail = err instanceof Error ? err.message : "malformed JSON";
    throw new Error(`Invalid catalog backup JSON: ${detail}`);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Catalog backup must be a valid JSON object");
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.format !== "darkknight-catalog-backup") {
    throw new Error(
      'Invalid catalog backup format (expected "darkknight-catalog-backup")'
    );
  }
  if (obj.schemaVersion !== 1) {
    throw new Error(
      `Unsupported catalog backup schemaVersion: ${String(obj.schemaVersion)}`
    );
  }
  if (!Array.isArray(obj.photos)) {
    throw new Error("Catalog backup is missing a valid photos array");
  }

  const photos: PhotoRecord[] = [];
  for (let i = 0; i < obj.photos.length; i++) {
    const item = obj.photos[i];
    if (!isValidPhotoRecord(item)) {
      throw new Error(`Catalog backup contains an invalid photo record at index ${i}`);
    }
    const sanitized = sanitizePhotoRecord(item);
    const rawIptc = (item as { iptc?: unknown }).iptc;
    if (rawIptc && typeof rawIptc === "object") {
      sanitized.iptc = normalizeIptcMetadata(rawIptc as Partial<IptcMetadata>);
    }
    photos.push(sanitized);
  }

  const collections: DkCatalogBackupCollection[] = [];
  if (obj.collections !== undefined) {
    if (!Array.isArray(obj.collections)) {
      throw new Error("Catalog backup collections field must be an array");
    }
    for (const rawCol of obj.collections) {
      if (!isValidStoredCollection(rawCol)) {
        throw new Error("Catalog backup contains an invalid collection record");
      }
      const rec = rawCol as unknown as Record<string, unknown>;
      const photoIds = Array.isArray(rec.photoIds)
        ? Array.from(
            new Set(rec.photoIds.filter((id): id is string => typeof id === "string"))
          )
        : [];
      collections.push({
        id: rawCol.id,
        name: rawCol.name,
        createdAt:
          typeof rawCol.createdAt === "string"
            ? rawCol.createdAt
            : new Date().toISOString(),
        photoIds,
      });
    }
  }

  const presets: PresetRecord[] = [];
  if (obj.presets !== undefined) {
    if (!Array.isArray(obj.presets)) {
      throw new Error("Catalog backup presets field must be an array");
    }
    for (const rawPreset of obj.presets) {
      if (!isValidPresetRecord(rawPreset)) {
        throw new Error("Catalog backup contains an invalid preset record");
      }
      if (!rawPreset.isBuiltin && !BUILTIN_PRESET_IDS.has(rawPreset.id)) {
        presets.push({
          ...rawPreset,
          isBuiltin: false,
          edits: normalizeEditSettings(rawPreset.edits),
        });
      }
    }
  }

  const snapshots: SnapshotRecord[] = [];
  if (obj.snapshots !== undefined) {
    if (!Array.isArray(obj.snapshots)) {
      throw new Error("Catalog backup snapshots field must be an array");
    }
    for (const rawSnap of obj.snapshots) {
      if (!isValidSnapshotRecord(rawSnap)) {
        throw new Error("Catalog backup contains an invalid snapshot record");
      }
      snapshots.push({
        ...rawSnap,
        edits: normalizeEditSettings(rawSnap.edits),
      });
    }
  }

  return {
    format: "darkknight-catalog-backup",
    schemaVersion: 1,
    exportedAt:
      typeof obj.exportedAt === "string" && obj.exportedAt.length > 0
        ? obj.exportedAt
        : new Date().toISOString(),
    photos,
    collections,
    presets,
    snapshots,
  };
}

export function buildBatchXmpBundle(items: BatchXmpExportItem[]): string {
  const succeeded = items.filter(
    (item) => item.ok && typeof item.xml === "string" && item.xml.length > 0
  );
  if (succeeded.length === 0) return "";
  if (succeeded.length === 1) return succeeded[0].xml ?? "";
  return succeeded
    .map(
      (item) =>
        `<!-- DarkKnight XMP Sidecar: ${item.xmpPath} (photoId=${item.photoId}) -->\n${item.xml?.trim() ?? ""}`
    )
    .join("\n\n");
}
