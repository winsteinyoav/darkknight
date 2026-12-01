import {
  EditSettings, Lut3dSettings, hasCalibrationEdits, hasHslEdits,
  hasLut3dEdits, hasPointCurveEdits, normalizeEditSettings,
} from "../types/darkknight";
import { applyBasicStagesToRgb } from "./pipeline/basic";
import {
  applyBwMixToRgb, applyCameraProfileToRgb, applyDehazeToRgb,
  applyHslToRgb, applySplitToningToRgb, applyToneCurveChannel,
} from "./pipeline/color";
import { applyDcpDehazePixel } from "./pipeline/dehazeDcp";
import { clamp01 } from "./pipeline/luts";
import { applyCameraCalibrationToRgb, evaluateMonotonicSpline } from "./pipeline/mastery";

export type BuiltinLut3dId =
  | "lut-kodak-2383"
  | "lut-fuji-eterna"
  | "lut-cine-teal-orange"
  | "lut-silver-oxide";

export interface BuiltinLut3dPreset {
  id: BuiltinLut3dId;
  name: string;
  description: string;
}

export const BUILTIN_LUT3D_PRESETS: readonly BuiltinLut3dPreset[] = Object.freeze([
  { id: "lut-kodak-2383", name: "Kodak 2383 Print", description: "35mm print contrast with cool shadows & warm mid-highlights" },
  { id: "lut-fuji-eterna", name: "Fuji Eterna Warm", description: "Lifted cinema shadows with pastel rolloff & golden warmth" },
  { id: "lut-cine-teal-orange", name: "Cine Teal & Orange", description: "Complementary cinema split pushing highlights warm & shadows teal" },
  { id: "lut-silver-oxide", name: "Monochrome Silver Oxide", description: "High-contrast silver-gelatin B&W with cool selenium shadows" },
]);

export const BUILTIN_LUT3D_SIZE = 17;

export interface ResolvedLut3d {
  key: string;
  size: number;
  floatData: Float32Array;
  rgba8Data: Uint8Array;
}

type BuiltinEvalFn = (r: number, g: number, b: number) => [number, number, number];

function evalKodak2383(r: number, g: number, b: number): [number, number, number] {
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const sc = (c: number) => clamp01(c + 0.14 * c * (1 - c) * (2 * c - 1));
  const omY = 1 - y;
  return [
    clamp01(sc(r) + 0.045 * y * omY * (2 * y - 0.6) - 0.03 * omY * omY),
    clamp01(sc(g) + 0.015 * y * omY),
    clamp01(sc(b) - 0.045 * y * y + 0.04 * omY * omY),
  ];
}

function evalFujiEterna(r: number, g: number, b: number): [number, number, number] {
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const lift = (c: number) => 0.04 + 0.92 * c;
  const r0 = lift(r) + 0.03 * r * (1 - r);
  const g0 = lift(g) + 0.015 * g * (1 - g);
  const b0 = lift(b) - 0.025 * b * (1 - b);
  const lY = lift(y);
  return [clamp01(r0 + (lY - r0) * 0.15), clamp01(g0 + (lY - g0) * 0.15), clamp01(b0 + (lY - b0) * 0.15)];
}

function evalCineTealOrange(r: number, g: number, b: number): [number, number, number] {
  const warm = r - b;
  const wPos = warm > 0 ? warm : 0;
  const wNeg = warm < 0 ? -warm : 0;
  return [
    clamp01(r + 0.06 * wPos - 0.05 * wNeg),
    clamp01(g + 0.025 * wNeg - 0.01 * wPos),
    clamp01(b + 0.055 * wNeg - 0.06 * wPos),
  ];
}

function evalSilverOxide(r: number, g: number, b: number): [number, number, number] {
  const y = clamp01(0.28 * r + 0.60 * g + 0.12 * b);
  const yc = clamp01(y + 0.22 * y * (1 - y) * (2 * y - 1));
  return [clamp01(yc * 0.97), clamp01(yc * 0.99), clamp01(yc * 1.03 + 0.015 * (1 - yc))];
}

const BUILTIN_EVALUATORS: Record<BuiltinLut3dId, BuiltinEvalFn> = {
  "lut-kodak-2383": evalKodak2383,
  "lut-fuji-eterna": evalFujiEterna,
  "lut-cine-teal-orange": evalCineTealOrange,
  "lut-silver-oxide": evalSilverOxide,
};

export function evaluateBuiltinLut3dRgb(
  id: string, r: number, g: number, b: number
): [number, number, number] {
  const fn = BUILTIN_EVALUATORS[id as BuiltinLut3dId];
  return fn ? fn(clamp01(r), clamp01(g), clamp01(b)) : [clamp01(r), clamp01(g), clamp01(b)];
}

export function normalizeLut3dForUi(raw: unknown): Lut3dSettings {
  if (!raw || typeof raw !== "object") return { id: null, name: null, intensity: 100 };
  const obj = raw as Partial<Lut3dSettings>;
  const id = typeof obj.id === "string" && obj.id.trim().length > 0 ? obj.id : null;
  const builtin = id ? BUILTIN_LUT3D_PRESETS.find((b) => b.id === id) : null;
  const name =
    typeof obj.name === "string" && obj.name.trim().length > 0
      ? obj.name
      : builtin?.name ?? (id?.startsWith("custom:") ? id.slice(7) : null);
  const intensity =
    typeof obj.intensity === "number" && Number.isFinite(obj.intensity)
      ? Math.round(Math.max(0, Math.min(100, obj.intensity)))
      : 100;
  const out: Lut3dSettings = { id, name, intensity };
  if (
    typeof obj.size === "number" && obj.size >= 2 && obj.size <= 65 &&
    Array.isArray(obj.cubeData) && obj.cubeData.length === obj.size * obj.size * obj.size * 3
  ) {
    out.size = obj.size;
    out.cubeData = obj.cubeData;
  }
  return out;
}

const builtinCache = new Map<string, ResolvedLut3d>();
const customCache = new WeakMap<readonly number[], ResolvedLut3d>();

export function buildLut3dRgba8(floatData: Float32Array | readonly number[], size: number): Uint8Array {
  const count = size * size * size;
  const rgba8 = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    const s3 = i * 3, d4 = i << 2;
    rgba8[d4] = Math.round(clamp01(floatData[s3]) * 255);
    rgba8[d4 + 1] = Math.round(clamp01(floatData[s3 + 1]) * 255);
    rgba8[d4 + 2] = Math.round(clamp01(floatData[s3 + 2]) * 255);
    rgba8[d4 + 3] = 255;
  }
  return rgba8;
}

export function getBuiltinLut3d(id: string): ResolvedLut3d | null {
  const fn = BUILTIN_EVALUATORS[id as BuiltinLut3dId];
  if (!fn) return null;
  const cached = builtinCache.get(id);
  if (cached) return cached;

  const n = BUILTIN_LUT3D_SIZE, inv = 1 / (n - 1);
  const floatData = new Float32Array(n * n * n * 3);
  let off = 0;
  for (let bi = 0; bi < n; bi++) {
    const b = bi * inv;
    for (let gi = 0; gi < n; gi++) {
      const g = gi * inv;
      for (let ri = 0; ri < n; ri++) {
        const [or, og, ob] = fn(ri * inv, g, b);
        floatData[off++] = or; floatData[off++] = og; floatData[off++] = ob;
      }
    }
  }
  const resolved: ResolvedLut3d = { key: `builtin:${id}`, size: n, floatData, rgba8Data: buildLut3dRgba8(floatData, n) };
  builtinCache.set(id, resolved);
  return resolved;
}

export function resolveLut3dData(lut?: Partial<Lut3dSettings> | null): ResolvedLut3d | null {
  if (!lut || typeof lut.id !== "string" || lut.id.trim().length === 0) return null;
  const id = lut.id.trim();
  const builtin = getBuiltinLut3d(id);
  if (builtin) return builtin;

  const size = lut.size === 17 || lut.size === 33 ? lut.size : 0;
  const cubeData = lut.cubeData;
  if (!size || !Array.isArray(cubeData) || cubeData.length !== size * size * size * 3) return null;
  const hit = customCache.get(cubeData);
  if (hit && hit.size === size) return hit;

  const floatData = new Float32Array(cubeData.length);
  for (let i = 0; i < cubeData.length; i++) floatData[i] = clamp01(cubeData[i]);
  const mid = Math.floor(cubeData.length / 2);
  const sig = `${id}:${size}:${cubeData[0].toFixed(4)}:${cubeData[mid].toFixed(4)}:${cubeData[cubeData.length - 1].toFixed(4)}`;
  const resolved: ResolvedLut3d = { key: `custom:${sig}`, size, floatData, rgba8Data: buildLut3dRgba8(floatData, size) };
  customCache.set(cubeData, resolved);
  return resolved;
}

export function sampleLut3dTrilinear(
  data: Float32Array | readonly number[], size: number, r: number, g: number, b: number
): [number, number, number] {
  const maxIdx = size - 1;
  const fr = clamp01(r) * maxIdx, fg = clamp01(g) * maxIdx, fb = clamp01(b) * maxIdx;
  const r0 = Math.min(maxIdx, Math.floor(fr)), g0 = Math.min(maxIdx, Math.floor(fg)), b0 = Math.min(maxIdx, Math.floor(fb));
  const r1 = r0 < maxIdx ? r0 + 1 : maxIdx, g1 = g0 < maxIdx ? g0 + 1 : maxIdx, b1 = b0 < maxIdx ? b0 + 1 : maxIdx;
  const tr = fr - r0, tg = fg - g0, tb = fb - b0, plane = size * size;

  const c000 = (b0 * plane + g0 * size + r0) * 3, c100 = (b0 * plane + g0 * size + r1) * 3;
  const c010 = (b0 * plane + g1 * size + r0) * 3, c110 = (b0 * plane + g1 * size + r1) * 3;
  const c001 = (b1 * plane + g0 * size + r0) * 3, c101 = (b1 * plane + g0 * size + r1) * 3;
  const c011 = (b1 * plane + g1 * size + r0) * 3, c111 = (b1 * plane + g1 * size + r1) * 3;

  const lerpCh = (ch: number): number => {
    const x00 = data[c000 + ch] + (data[c100 + ch] - data[c000 + ch]) * tr;
    const x10 = data[c010 + ch] + (data[c110 + ch] - data[c010 + ch]) * tr;
    const x01 = data[c001 + ch] + (data[c101 + ch] - data[c001 + ch]) * tr;
    const x11 = data[c011 + ch] + (data[c111 + ch] - data[c011 + ch]) * tr;
    const y0 = x00 + (x10 - x00) * tg, y1 = x01 + (x11 - x01) * tg;
    return clamp01(y0 + (y1 - y0) * tb);
  };
  return [lerpCh(0), lerpCh(1), lerpCh(2)];
}

export function applyLut3dToRgb(
  r: number, g: number, b: number, lut?: Partial<Lut3dSettings> | null
): [number, number, number] {
  const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b);
  if (!hasLut3dEdits(lut)) return [cr, cg, cb];
  const resolved = resolveLut3dData(lut);
  const alpha = clamp01((lut?.intensity ?? 100) / 100);
  if (!resolved || alpha <= 1e-6) return [cr, cg, cb];
  const [lr, lg, lb] = sampleLut3dTrilinear(resolved.floatData, resolved.size, cr, cg, cb);
  return [clamp01(cr + (lr - cr) * alpha), clamp01(cg + (lg - cg) * alpha), clamp01(cb + (lb - cb) * alpha)];
}

export function applyLut3dInPlace(
  rgbBuf: Float32Array, outW: number, outH: number, startX: number, lut?: Partial<Lut3dSettings> | null
): void {
  if (!hasLut3dEdits(lut)) return;
  const resolved = resolveLut3dData(lut);
  const alpha = clamp01((lut?.intensity ?? 100) / 100);
  if (!resolved || alpha <= 1e-6) return;
  const { floatData: data, size } = resolved;
  for (let y = 0; y < outH; y++) {
    const rowOff = y * outW;
    for (let x = startX; x < outW; x++) {
      const idx = (rowOff + x) * 3;
      const r = rgbBuf[idx], g = rgbBuf[idx + 1], b = rgbBuf[idx + 2];
      const [lr, lg, lb] = sampleLut3dTrilinear(data, size, r, g, b);
      rgbBuf[idx] = clamp01(r + (lr - r) * alpha);
      rgbBuf[idx + 1] = clamp01(g + (lg - g) * alpha);
      rgbBuf[idx + 2] = clamp01(b + (lb - b) * alpha);
    }
  }
}

export interface ParseCubeLutOptions {
  allowAnySize?: boolean;
  preserveRawId?: boolean;
}

export function parseCubeLut(
  cubeText: string,
  fallbackName = "Custom LUT",
  options?: ParseCubeLutOptions
): Lut3dSettings {
  if (typeof cubeText !== "string" || cubeText.trim().length === 0) throw new Error("Empty .cube LUT file");
  const allowAnySize = Boolean(options?.allowAnySize);
  let title = fallbackName.trim() || "Custom LUT", size = 0;
  let domainMin: [number, number, number] = [0, 0, 0], domainMax: [number, number, number] = [1, 1, 1];
  const values: number[] = [];

  for (const rawLine of cubeText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (/^TITLE\b/i.test(line)) {
      const rawTitle = line.slice(5).trim().replace(/^"(.*)"$/, "$1").trim();
      if (rawTitle) title = rawTitle.slice(0, 96);
      continue;
    }
    if (/^LUT_1D_SIZE\b/i.test(line)) {
      throw new Error("1D LUT files are not supported; provide a 3D .cube LUT.");
    }
    if (/^LUT_3D_SIZE\b/i.test(line)) {
      const parsed = Number.parseInt(line.split(/\s+/)[1] ?? "", 10);
      const valid = allowAnySize
        ? Number.isInteger(parsed) && parsed >= 2 && parsed <= 65
        : parsed === 17 || parsed === 33;
      if (!valid) throw new Error(`Unsupported LUT_3D_SIZE ${parsed} (expected ${allowAnySize ? "2..65" : "17 or 33"})`);
      size = parsed;
      continue;
    }
    if (/^DOMAIN_MIN\b/i.test(line)) {
      const p = line.split(/\s+/).slice(1).map(Number);
      if (p.length >= 3 && p.every(Number.isFinite)) domainMin = [p[0], p[1], p[2]];
      continue;
    }
    if (/^DOMAIN_MAX\b/i.test(line)) {
      const p = line.split(/\s+/).slice(1).map(Number);
      if (p.length >= 3 && p.every(Number.isFinite)) domainMax = [p[0], p[1], p[2]];
      continue;
    }
    if (/^[A-Z_]+\b/i.test(line)) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const r = Number(parts[0]), g = Number(parts[1]), b = Number(parts[2]);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
      throw new Error(`Invalid numeric RGB entry in .cube file: "${line}"`);
    }
    values.push(
      clamp01((r - domainMin[0]) / (domainMax[0] - domainMin[0] || 1)),
      clamp01((g - domainMin[1]) / (domainMax[1] - domainMin[1] || 1)),
      clamp01((b - domainMin[2]) / (domainMax[2] - domainMin[2] || 1))
    );
  }

  const sizeOk = allowAnySize ? size >= 2 && size <= 65 : size === 17 || size === 33;
  if (!sizeOk) throw new Error("Missing or invalid LUT_3D_SIZE (expected 17 or 33)");
  if (values.length !== size * size * size * 3) {
    throw new Error(`Invalid .cube entry count: got ${values.length / 3} triplets, expected ${size * size * size}`);
  }
  const slug = options?.preserveRawId
    ? title
    : title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "custom";
  return { id: `custom:${slug}`, name: title, intensity: 100, size, cubeData: values };
}

export function serializeCubeLut(title: string, size: number, data: Float32Array | readonly number[]): string {
  if (size !== 17 && size !== 33) throw new Error(`Unsupported .cube export size ${size} (expected 17 or 33)`);
  const count = size * size * size;
  if (data.length !== count * 3) throw new Error(`Expected ${count * 3} floats for ${size}^3 LUT, got ${data.length}`);
  const safeTitle = (title.trim() || "DarkKnight Grade").replace(/"/g, "'").slice(0, 96);
  const lines: string[] = [
    "# Created by DarkKnight Studio v0.26.0",
    `TITLE "${safeTitle}"`,
    "DOMAIN_MIN 0.0 0.0 0.0",
    "DOMAIN_MAX 1.0 1.0 1.0",
    `LUT_3D_SIZE ${size}`,
  ];
  for (let i = 0; i < count; i++) {
    const o = i * 3;
    lines.push(`${clamp01(data[o]).toFixed(6)} ${clamp01(data[o + 1]).toFixed(6)} ${clamp01(data[o + 2]).toFixed(6)}`);
  }
  return `${lines.join("\n")}\n`;
}

function evalGlobalGradePixel(inR: number, inG: number, inB: number, edits: EditSettings): [number, number, number] {
  let r = clamp01(inR), g = clamp01(inG), b = clamp01(inB);
  if (edits.cameraProfile !== "standard") [r, g, b] = applyCameraProfileToRgb(r, g, b, edits.cameraProfile);
  [r, g, b] = applyBasicStagesToRgb(r, g, b, edits);
  if (hasCalibrationEdits(edits)) [r, g, b] = applyCameraCalibrationToRgb(r, g, b, edits);
  if (edits.curveShadows !== 0 || edits.curveDarks !== 0 || edits.curveLights !== 0 || edits.curveHighlights !== 0) {
    r = applyToneCurveChannel(r, edits.curveShadows, edits.curveDarks, edits.curveLights, edits.curveHighlights);
    g = applyToneCurveChannel(g, edits.curveShadows, edits.curveDarks, edits.curveLights, edits.curveHighlights);
    b = applyToneCurveChannel(b, edits.curveShadows, edits.curveDarks, edits.curveLights, edits.curveHighlights);
  }
  if (hasPointCurveEdits(edits)) {
    const mr = evaluateMonotonicSpline(edits.pointCurveRgb, r);
    const mg = evaluateMonotonicSpline(edits.pointCurveRgb, g);
    const mb = evaluateMonotonicSpline(edits.pointCurveRgb, b);
    r = evaluateMonotonicSpline(edits.pointCurveRed, mr);
    g = evaluateMonotonicSpline(edits.pointCurveGreen, mg);
    b = evaluateMonotonicSpline(edits.pointCurveBlue, mb);
  }
  if (hasHslEdits(edits.hsl)) [r, g, b] = applyHslToRgb(r, g, b, edits.hsl);
  if (edits.bwEnabled) [r, g, b] = applyBwMixToRgb(r, g, b, edits.bwMix);
  if (edits.dehaze !== 0) {
    if (edits.processVersion <= 1) [r, g, b] = applyDehazeToRgb(r, g, b, edits.dehaze);
    else [r, g, b] = applyDcpDehazePixel(r, g, b, Math.min(r, g, b), edits.dehaze);
  }
  if (
    edits.splitHighlightSat > 1e-4 || edits.splitShadowSat > 1e-4 || edits.splitMidtoneSat > 1e-4 ||
    Math.abs(edits.splitShadowLum) > 1e-4 || Math.abs(edits.splitMidtoneLum) > 1e-4 || Math.abs(edits.splitHighlightLum) > 1e-4
  ) {
    [r, g, b] = applySplitToningToRgb(
      r, g, b, edits.splitHighlightHue, edits.splitHighlightSat, edits.splitShadowHue, edits.splitShadowSat,
      edits.splitBalance, edits.splitMidtoneHue, edits.splitMidtoneSat,
      edits.splitShadowLum, edits.splitMidtoneLum, edits.splitHighlightLum, edits.splitBlending
    );
  }
  return [clamp01(r), clamp01(g), clamp01(b)];
}

export function exportDevelopGradeToCube(
  rawEdits: Partial<EditSettings>,
  size: 17 | 33 = 17,
  title = "DarkKnight Grade",
  includeActiveLut = false
): string {
  const activeLut = includeActiveLut ? normalizeLut3dForUi(rawEdits.lut3d) : null;
  const lutMix = activeLut?.id ? clamp01(activeLut.intensity / 100) : 0;
  const edits = normalizeEditSettings({ ...rawEdits, lut3d: { id: null, name: null, intensity: 100 } });
  const n = size === 33 ? 33 : 17, inv = 1 / (n - 1);
  const data = new Float32Array(n * n * n * 3);
  let off = 0;
  for (let bi = 0; bi < n; bi++) {
    const b = bi * inv;
    for (let gi = 0; gi < n; gi++) {
      const g = gi * inv;
      for (let ri = 0; ri < n; ri++) {
        let [or, og, ob] = evalGlobalGradePixel(ri * inv, g, b, edits);
        if (activeLut?.id && lutMix > 0) {
          const [lr, lg, lb] =
            activeLut.size && activeLut.cubeData
              ? sampleLut3dTrilinear(activeLut.cubeData, activeLut.size, or, og, ob)
              : evaluateBuiltinLut3dRgb(activeLut.id, or, og, ob);
          or = clamp01(or + (lr - or) * lutMix);
          og = clamp01(og + (lg - og) * lutMix);
          ob = clamp01(ob + (lb - ob) * lutMix);
        }
        data[off++] = or; data[off++] = og; data[off++] = ob;
      }
    }
  }
  return serializeCubeLut(title, n, data);
}
