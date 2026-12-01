import {
  BatchXmpExportItem,
  ColorLabel,
  EditSettings,
  IptcMetadata,
  PhotoRecord,
  normalizeEditSettings,
  normalizeIptcMetadata,
  normalizeKeywordsList,
} from "../../types/darkknight";

// ============================================================================
// Adobe-Compatible RDF/XMP Sidecar Serializer, Parser & Batch Bundle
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
