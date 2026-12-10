import {
  BrushStrokeSegment,
  MAX_ALPHA_MAP_DIM,
  MAX_BRUSH_STROKES,
  MAX_MASK_LAYERS,
  MAX_SUB_MASKS,
  MaskAlphaMap,
  MaskLayer,
  MaskSubComponent,
} from "../types/darkknight";

/**
 * High-Speed GPU 2D Mask Texture Atlas (`2x4` tiled `2048x4096` R8 texture, 8 slots of `1024x1024`;
 * automatic `1024x2048` / `512x512`-tile fallback on GPUs with `MAX_TEXTURE_SIZE < 4096`).
 *
 * Replaces O(pixels * 32) per-pixel capsule SDF loops in Pass 2 with O(1) hardware
 * bilinear texture fetches (`texture(u_maskAtlasTex, atlasUv).r`), while also powering
 * pixel-accurate 2D soft-alpha mattes (`type === "alphaMap"`) and composable Add / Subtract /
 * Intersect sub-masks for Auto Sky, Auto Subject, Linear, Radial, and Brush layers!
 */
export const MASK_ATLAS_TILE_W = 1024;
export const MASK_ATLAS_TILE_H = 1024;
export const MASK_ATLAS_FALLBACK_TILE_W = 512;
export const MASK_ATLAS_FALLBACK_TILE_H = 512;
export const MASK_BRUSH_BAKE_DIM = 1024;
export const MASK_ATLAS_COLS = 2;
export const MASK_ATLAS_ROWS = 4;
export const MASK_ATLAS_WIDTH = MASK_ATLAS_TILE_W * MASK_ATLAS_COLS;
export const MASK_ATLAS_HEIGHT = MASK_ATLAS_TILE_H * MASK_ATLAS_ROWS;

export interface DecodedAlphaMap {
  width: number;
  height: number;
  pixels: Uint8Array;
}

const DECODED_OBJ_CACHE = new WeakMap<MaskAlphaMap, DecodedAlphaMap>();
const DECODED_STR_CACHE = new Map<string, DecodedAlphaMap>();
const MAX_DECODED_STR_CACHE = 16;

function fnv1aHashStr(str: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 255);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16)}_${(h2 >>> 0).toString(16)}`;
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function smoothstep01(edge0: number, edge1: number, x: number): number {
  const denom = edge1 - edge0;
  if (Math.abs(denom) < 1e-12) return x < edge0 ? 0 : 1;
  const t = clamp01((x - edge0) / denom);
  return t * t * (3.0 - 2.0 * t);
}

/** Encodes a raw R8 alpha buffer (`width * height` bytes, 0..255) into a compact base64 `MaskAlphaMap`. */
export function encodeMaskAlphaMap(
  pixels: Uint8Array,
  width: number,
  height: number
): MaskAlphaMap {
  const w = Math.max(2, Math.min(MAX_ALPHA_MAP_DIM, Math.round(width)));
  const h = Math.max(2, Math.min(MAX_ALPHA_MAP_DIM, Math.round(height)));
  const expected = w * h;
  const view = pixels.length === expected ? pixels : pixels.subarray(0, expected);

  const CHUNK = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < view.length; i += CHUNK) {
    parts.push(String.fromCharCode(...view.subarray(i, Math.min(view.length, i + CHUNK))));
  }
  const b64 = btoa(parts.join(""));
  const map: MaskAlphaMap = { width: w, height: h, data: b64 };
  DECODED_OBJ_CACHE.set(map, { width: w, height: h, pixels: new Uint8Array(view) });
  return map;
}

/** Decodes a `MaskAlphaMap` into raw R8 bytes with memoized object + string caching. */
export function decodeMaskAlphaMap(
  alphaMap?: MaskAlphaMap | null
): DecodedAlphaMap | null {
  if (!alphaMap || !alphaMap.data) return null;
  const objHit = DECODED_OBJ_CACHE.get(alphaMap);
  if (objHit) return objHit;

  const w = Math.round(alphaMap.width);
  const h = Math.round(alphaMap.height);
  if (w < 2 || h < 2 || w > MAX_ALPHA_MAP_DIM || h > MAX_ALPHA_MAP_DIM) return null;
  const expected = w * h;

  const cacheKey = `${w}x${h}:${alphaMap.data.length}:${fnv1aHashStr(alphaMap.data)}`;
  const strHit = DECODED_STR_CACHE.get(cacheKey);
  if (strHit) {
    DECODED_OBJ_CACHE.set(alphaMap, strHit);
    return strHit;
  }

  try {
    const bin = atob(alphaMap.data);
    const raw = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) raw[i] = bin.charCodeAt(i);
    if (raw.length < expected) return null;
    const pixels = raw.length === expected ? new Uint8Array(raw) : raw.slice(0, expected);
    const decoded: DecodedAlphaMap = { width: w, height: h, pixels };
    DECODED_OBJ_CACHE.set(alphaMap, decoded);
    if (DECODED_STR_CACHE.size >= MAX_DECODED_STR_CACHE) {
      const oldest = DECODED_STR_CACHE.keys().next().value;
      if (oldest !== undefined) DECODED_STR_CACHE.delete(oldest);
    }
    DECODED_STR_CACHE.set(cacheKey, decoded);
    return decoded;
  } catch {
    return null;
  }
}

/** Bilinearly samples a decoded R8 alpha map at normalized UV `(u, v)` in `[0, 1]^2`. */
export function sampleDecodedAlphaMapBilinear(
  decoded: DecodedAlphaMap | null,
  u: number,
  v: number
): number {
  if (!decoded) return 0;
  const { width: w, height: h, pixels } = decoded;
  const fx = clamp01(u) * (w - 1);
  const fy = clamp01(v) * (h - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = x0 + 1 < w ? x0 + 1 : w - 1;
  const y1 = y0 + 1 < h ? y0 + 1 : h - 1;
  const tx = fx - x0;
  const ty = fy - y0;
  const r0 = y0 * w;
  const r1 = y1 * w;
  const top = pixels[r0 + x0] + (pixels[r0 + x1] - pixels[r0 + x0]) * tx;
  const bot = pixels[r1 + x0] + (pixels[r1 + x1] - pixels[r1 + x0]) * tx;
  return clamp01((top + (bot - top) * ty) / 255);
}

/**
 * Applies soft-edge refine shift (`-100..100`) and overall density (`0..100`)
 * monotonically so 0.0 stays 0.0 and 1.0 stays 1.0 (zero background halo leak!).
 */
export function applyMaskEdgeAndDensity(
  rawAlpha: number,
  refineEdge = 0,
  density = 100
): number {
  let a = clamp01(rawAlpha);
  if (Math.abs(refineEdge) > 1e-4 && a > 1e-5 && a < 1 - 1e-5) {
    const gamma = Math.pow(2.0, -refineEdge / 50.0);
    a = Math.pow(a, gamma);
  }
  const d = clamp01(density / 100.0);
  return clamp01(a * d);
}

/** Evaluates a single composable sub-mask's alpha in `[0, 1]` (or `null` if disabled / empty brush). */
export function evaluateSubMaskAlpha(
  sub: MaskSubComponent,
  u: number,
  v: number,
  aspect = 1.0
): number | null {
  if (sub.enabled === false) return null;
  let raw = 0.0;
  if (sub.type === "linear") {
    const sx = sub.startX ?? 0.5;
    const sy = sub.startY ?? 0.15;
    const ex = sub.endX ?? 0.5;
    const ey = sub.endY ?? 0.65;
    const dx = ex - sx;
    const dy = ey - sy;
    const lenSq = Math.max(dx * dx + dy * dy, 1e-6);
    const t = clamp01(((u - sx) * dx + (v - sy) * dy) / lenSq);
    raw = 1.0 - smoothstep01(0.0, 1.0, t);
  } else if (sub.type === "radial") {
    const cx = sub.centerX ?? 0.5;
    const cy = sub.centerY ?? 0.5;
    const rx = Math.max(sub.radiusX ?? 0.32, 0.02);
    const ry = Math.max(sub.radiusY ?? 0.32, 0.02);
    const nx = (u - cx) / rx;
    const ny = (v - cy) / ry;
    const dist = Math.sqrt(nx * nx + ny * ny);
    const feather = Math.min(100.0, Math.max(0.0, sub.feather ?? 50));
    const inner = Math.min(0.999, Math.max(0.0, 1.0 - feather / 100.0));
    raw = 1.0 - smoothstep01(inner, 1.0, dist);
  } else {
    const strokes = sub.brushStrokes;
    if (!Array.isArray(strokes) || strokes.length === 0) return null;
    const safeAspect = Number.isFinite(aspect) && aspect > 1e-4 ? aspect : 1.0;
    const px = u * safeAspect;
    const py = v;
    const n = Math.min(strokes.length, MAX_BRUSH_STROKES);
    let acc = 0.0;
    for (let i = 0; i < n; i++) {
      const s = strokes[i];
      const ax = s.x0 * safeAspect;
      const ay = s.y0;
      const bx = s.x1 * safeAspect;
      const by = s.y1;
      const pax = px - ax;
      const pay = py - ay;
      const bax = bx - ax;
      const bay = by - ay;
      const h = clamp01((pax * bax + pay * bay) / Math.max(bax * bax + bay * bay, 1e-6));
      const dx = pax - bax * h;
      const dy = pay - bay * h;
      const rad = Math.min(0.25, Math.max(0.005, s.radius));
      const feather = Math.min(100.0, Math.max(0.0, s.feather));
      const flow = Math.min(100.0, Math.max(1.0, s.flow)) / 100.0;
      const inner = rad * Math.min(0.999, Math.max(0.0, 1.0 - feather / 100.0));
      const outer = Math.max(rad, inner + 1e-4);
      const distSq = dx * dx + dy * dy;
      if (distSq >= outer * outer) continue;
      const sa = (1.0 - smoothstep01(inner, outer, Math.sqrt(distSq))) * flow;
      acc = !s.erase ? clamp01(acc + (1.0 - acc) * sa) : clamp01(acc * (1.0 - sa));
    }
    raw = acc;
  }
  return sub.inverted ? clamp01(1.0 - raw) : clamp01(raw);
}

/** Applies composable boolean Add / Subtract / Intersect sub-masks onto `baseAlpha`. */
export function applyComposableSubMasks(
  baseAlpha: number,
  subMasks: readonly MaskSubComponent[] | undefined,
  u: number,
  v: number,
  aspect = 1.0
): number {
  let acc = clamp01(baseAlpha);
  if (!Array.isArray(subMasks) || subMasks.length === 0) return acc;
  const count = Math.min(subMasks.length, MAX_SUB_MASKS);
  for (let i = 0; i < count; i++) {
    const sub = subMasks[i];
    const sa = evaluateSubMaskAlpha(sub, u, v, aspect);
    if (sa === null) continue;
    if (sub.op === "add") {
      acc = clamp01(acc + (1.0 - acc) * sa);
    } else if (sub.op === "subtract") {
      acc = clamp01(acc * (1.0 - sa));
    } else {
      acc = clamp01(acc * sa);
    }
  }
  return acc;
}

/** Returns true if the mask layer has at least one active composable sub-mask with geometry. */
export function hasActiveComposableSubMasks(mask: MaskLayer): boolean {
  const subs = mask.subMasks;
  if (!Array.isArray(subs) || subs.length === 0) return false;
  const count = Math.min(subs.length, MAX_SUB_MASKS);
  for (let i = 0; i < count; i++) {
    const s = subs[i];
    if (s.enabled === false) continue;
    if (s.type === "brush") {
      if (Array.isArray(s.brushStrokes) && s.brushStrokes.length > 0) return true;
    } else {
      return true;
    }
  }
  return false;
}

/** Returns true if a mask layer uses the GPU 2D Mask Texture Atlas (Brush, AI AlphaMap, or composable sub-masks). */
export function maskUsesAtlas(mask: MaskLayer): boolean {
  return mask.type === "brush" || mask.type === "alphaMap" || hasActiveComposableSubMasks(mask);
}

function appendStrokesSignature(strokes: readonly BrushStrokeSegment[] | undefined): string {
  if (!Array.isArray(strokes) || strokes.length === 0) return "";
  const n = Math.min(strokes.length, MAX_BRUSH_STROKES);
  let sig = `B:${n}:`;
  for (let i = 0; i < n; i++) {
    const s = strokes[i];
    sig += `${s.x0},${s.y0},${s.x1},${s.y1},${s.radius},${s.feather},${s.flow},${s.erase ? 1 : 0};`;
  }
  return sig;
}

function computeMaskAtlasSlotSignature(mask: MaskLayer, aspect: number): string {
  const aspectKey = Math.round(aspect * 1000);
  let sig = `${mask.type}|${aspectKey}|${mask.inverted ? 1 : 0}|${mask.refineEdge ?? 0}|`;
  if (mask.type === "linear") {
    sig += `L:${mask.startX},${mask.startY},${mask.endX},${mask.endY}|`;
  } else if (mask.type === "radial") {
    sig += `R:${mask.centerX},${mask.centerY},${mask.radiusX},${mask.radiusY},${mask.feather}|`;
  }
  if (mask.alphaMap) {
    const d = mask.alphaMap.data;
    sig += `A:${mask.alphaMap.width}x${mask.alphaMap.height}:${d.length}:${fnv1aHashStr(d)}|`;
  }
  sig += appendStrokesSignature(mask.brushStrokes);
  if (Array.isArray(mask.subMasks) && mask.subMasks.length > 0) {
    const count = Math.min(mask.subMasks.length, MAX_SUB_MASKS);
    sig += `|SUB:${count}:`;
    for (let i = 0; i < count; i++) {
      const sub = mask.subMasks[i];
      sig += `${sub.op},${sub.type},${sub.enabled === false ? 0 : 1},${sub.inverted ? 1 : 0},`;
      if (sub.type === "linear") {
        sig += `${sub.startX ?? 0.5},${sub.startY ?? 0.15},${sub.endX ?? 0.5},${sub.endY ?? 0.65};`;
      } else if (sub.type === "radial") {
        sig += `${sub.centerX ?? 0.5},${sub.centerY ?? 0.5},${sub.radiusX ?? 0.32},${sub.radiusY ?? 0.32},${sub.feather ?? 50};`;
      } else {
        sig += `${appendStrokesSignature(sub.brushStrokes)};`;
      }
    }
  }
  return sig;
}

function combineSubTileOp(
  dstTile: Uint8Array,
  subTile: Uint8Array,
  op: MaskSubComponent["op"],
  inverted: boolean
): void {
  const len = dstTile.length;
  const inv255 = 1.0 / 255.0;
  for (let idx = 0; idx < len; idx++) {
    const cur = dstTile[idx] * inv255;
    let sa = subTile[idx] * inv255;
    if (inverted) sa = 1.0 - sa;
    let next: number;
    if (op === "add") next = cur + (1.0 - cur) * sa;
    else if (op === "subtract") next = cur * (1.0 - sa);
    else next = cur * sa;
    dstTile[idx] = (clamp01(next) * 255.0 + 0.5) | 0;
  }
}

function rasterizeSubMaskIntoTile(
  sub: MaskSubComponent,
  safeAspect: number,
  invAspect: number,
  outTile: Uint8Array,
  tileW: number,
  tileH: number
): void {
  if (sub.enabled === false) return;

  if (sub.type === "brush") {
    const strokes = sub.brushStrokes;
    if (!Array.isArray(strokes) || strokes.length === 0) return;
    const n = Math.min(strokes.length, MAX_BRUSH_STROKES);
    const hasInternalErase = strokes.slice(0, n).some((s) => s.erase);
    if (!sub.inverted && !hasInternalErase && (sub.op === "add" || sub.op === "subtract")) {
      const forceErase = sub.op === "subtract";
      for (let i = 0; i < n; i++) {
        const s = forceErase ? { ...strokes[i], erase: true } : strokes[i];
        rasterizeStrokeIntoTile(s, safeAspect, invAspect, outTile, tileW, tileH);
      }
      return;
    }
    const subTile = new Uint8Array(tileW * tileH);
    for (let i = 0; i < n; i++) {
      rasterizeStrokeIntoTile(strokes[i], safeAspect, invAspect, subTile, tileW, tileH);
    }
    combineSubTileOp(outTile, subTile, sub.op, Boolean(sub.inverted));
    return;
  }

  const invW = 1.0 / Math.max(1, tileW - 1);
  const invH = 1.0 / Math.max(1, tileH - 1);
  const inv255 = 1.0 / 255.0;
  const inv = Boolean(sub.inverted);
  if (sub.type === "linear") {
    const sx = sub.startX ?? 0.5;
    const sy = sub.startY ?? 0.15;
    const ex = sub.endX ?? 0.5;
    const ey = sub.endY ?? 0.65;
    const dx = ex - sx;
    const dy = ey - sy;
    const invLenSq = 1.0 / Math.max(dx * dx + dy * dy, 1e-6);
    for (let y = 0; y < tileH; y++) {
      const v = y * invH;
      const vy = (v - sy) * dy;
      const row = y * tileW;
      for (let x = 0; x < tileW; x++) {
        const u = x * invW;
        const t = clamp01(((u - sx) * dx + vy) * invLenSq);
        let sa = 1.0 - t * t * (3.0 - 2.0 * t);
        if (inv) sa = 1.0 - sa;
        const idx = row + x;
        const cur = outTile[idx] * inv255;
        const next =
          sub.op === "add" ? cur + (1.0 - cur) * sa : sub.op === "subtract" ? cur * (1.0 - sa) : cur * sa;
        outTile[idx] = (clamp01(next) * 255.0 + 0.5) | 0;
      }
    }
  } else {
    const cx = sub.centerX ?? 0.5;
    const cy = sub.centerY ?? 0.5;
    const invRx = 1.0 / Math.max(sub.radiusX ?? 0.32, 0.02);
    const invRy = 1.0 / Math.max(sub.radiusY ?? 0.32, 0.02);
    const feather = Math.min(100.0, Math.max(0.0, sub.feather ?? 50));
    const inner = Math.min(0.999, Math.max(0.0, 1.0 - feather / 100.0));
    const invSpan = 1.0 / Math.max(1.0 - inner, 1e-6);
    for (let y = 0; y < tileH; y++) {
      const ny = (y * invH - cy) * invRy;
      const ny2 = ny * ny;
      const row = y * tileW;
      for (let x = 0; x < tileW; x++) {
        const nx = (x * invW - cx) * invRx;
        const dist = Math.sqrt(nx * nx + ny2);
        const st = clamp01((dist - inner) * invSpan);
        let sa = 1.0 - st * st * (3.0 - 2.0 * st);
        if (inv) sa = 1.0 - sa;
        const idx = row + x;
        const cur = outTile[idx] * inv255;
        const next =
          sub.op === "add" ? cur + (1.0 - cur) * sa : sub.op === "subtract" ? cur * (1.0 - sa) : cur * sa;
        outTile[idx] = (clamp01(next) * 255.0 + 0.5) | 0;
      }
    }
  }
}

/**
 * Rasterizes a single mask layer (`brush`, `alphaMap`, or geometric mask with composable
 * `subMasks`) into a high-res R8 tile (`1024x1024` default, `512x512` fallback) using per-stroke AABB culling.
 */
export function rasterizeMaskTileR8(
  mask: MaskLayer,
  aspect: number,
  outTile: Uint8Array,
  tileW = MASK_ATLAS_TILE_W,
  tileH = MASK_ATLAS_TILE_H
): void {
  const safeAspect = Number.isFinite(aspect) && aspect > 1e-4 ? aspect : 1.0;
  const invAspect = 1.0 / safeAspect;

  if (mask.type === "alphaMap") {
    const decoded = decodeMaskAlphaMap(mask.alphaMap);
    if (decoded) {
      const refineEdge = mask.refineEdge ?? 0;
      const hasRefine = Math.abs(refineEdge) > 1e-4;
      const gamma = hasRefine ? Math.pow(2.0, -refineEdge / 50.0) : 1.0;
      const invW = 1 / Math.max(1, tileW - 1);
      const invH = 1 / Math.max(1, tileH - 1);
      for (let y = 0; y < tileH; y++) {
        const v = y * invH;
        const row = y * tileW;
        for (let x = 0; x < tileW; x++) {
          let a = sampleDecodedAlphaMapBilinear(decoded, x * invW, v);
          if (hasRefine && a > 1e-5 && a < 1 - 1e-5) a = Math.pow(a, gamma);
          outTile[row + x] = (clamp01(a) * 255 + 0.5) | 0;
        }
      }
    } else {
      outTile.fill(0);
    }
  } else if (mask.type === "linear") {
    const invW = 1 / Math.max(1, tileW - 1);
    const invH = 1 / Math.max(1, tileH - 1);
    const dx = mask.endX - mask.startX;
    const dy = mask.endY - mask.startY;
    const invLenSq = 1.0 / Math.max(dx * dx + dy * dy, 1e-6);
    for (let y = 0; y < tileH; y++) {
      const vy = (y * invH - mask.startY) * dy;
      const row = y * tileW;
      for (let x = 0; x < tileW; x++) {
        const t = clamp01(((x * invW - mask.startX) * dx + vy) * invLenSq);
        const a = 1.0 - t * t * (3.0 - 2.0 * t);
        outTile[row + x] = (a * 255.0 + 0.5) | 0;
      }
    }
  } else if (mask.type === "radial") {
    const invW = 1 / Math.max(1, tileW - 1);
    const invH = 1 / Math.max(1, tileH - 1);
    const invRx = 1.0 / Math.max(mask.radiusX, 0.02);
    const invRy = 1.0 / Math.max(mask.radiusY, 0.02);
    const inner = Math.min(0.999, Math.max(0.0, 1.0 - mask.feather / 100.0));
    const invSpan = 1.0 / Math.max(1.0 - inner, 1e-6);
    for (let y = 0; y < tileH; y++) {
      const ny = (y * invH - mask.centerY) * invRy;
      const ny2 = ny * ny;
      const row = y * tileW;
      for (let x = 0; x < tileW; x++) {
        const nx = (x * invW - mask.centerX) * invRx;
        const st = clamp01((Math.sqrt(nx * nx + ny2) - inner) * invSpan);
        const a = 1.0 - st * st * (3.0 - 2.0 * st);
        outTile[row + x] = (a * 255.0 + 0.5) | 0;
      }
    }
  } else if (mask.type === "luminance" || mask.type === "colorRange") {
    // Range primary mask with composable spatial sub-masks: rasterize combined spatial modifier
    const firstActive = (mask.subMasks ?? []).find(
      (s) => s.enabled !== false && (s.type !== "brush" || (s.brushStrokes?.length ?? 0) > 0)
    );
    outTile.fill(firstActive?.op === "intersect" ? 255 : 0);
    if (Array.isArray(mask.subMasks)) {
      const count = Math.min(mask.subMasks.length, MAX_SUB_MASKS);
      for (let i = 0; i < count; i++) {
        const sub = mask.subMasks[i];
        const effectiveSub =
          firstActive?.op === "subtract" && sub.op === "subtract"
            ? { ...sub, op: "add" as const }
            : sub;
        rasterizeSubMaskIntoTile(effectiveSub, safeAspect, invAspect, outTile, tileW, tileH);
      }
    }
    return;
  } else {
    outTile.fill(0);
  }

  const strokes = mask.brushStrokes;
  if (Array.isArray(strokes) && strokes.length > 0) {
    const n = Math.min(strokes.length, MAX_BRUSH_STROKES);
    for (let i = 0; i < n; i++) {
      rasterizeStrokeIntoTile(strokes[i], safeAspect, invAspect, outTile, tileW, tileH);
    }
  }

  // Apply primary mask inversion BEFORE composable boolean sub-masks (matches TS & Rust!)
  if (mask.inverted) {
    for (let p = 0; p < outTile.length; p++) {
      outTile[p] = 255 - outTile[p];
    }
  }

  if (Array.isArray(mask.subMasks) && mask.subMasks.length > 0) {
    const count = Math.min(mask.subMasks.length, MAX_SUB_MASKS);
    for (let i = 0; i < count; i++) {
      rasterizeSubMaskIntoTile(mask.subMasks[i], safeAspect, invAspect, outTile, tileW, tileH);
    }
  }
}

/**
 * Bakes a mask's existing `alphaMap` (if any) plus ALL accumulated brush strokes
 * (unlimited count!) into a single high-res R8 `MaskAlphaMap` (`dim x dim`, default `1024`)
 * so painting > 32 strokes never silently drops earlier strokes and evaluates in O(1) on GPU & Rust.
 */
export function bakeMaskStrokesToAlphaMap(
  mask: MaskLayer,
  extraStrokes: readonly BrushStrokeSegment[],
  aspect: number,
  dim = MASK_BRUSH_BAKE_DIM
): MaskAlphaMap {
  const safeDim = Math.max(64, Math.min(MAX_ALPHA_MAP_DIM, Math.round(dim)));
  const safeAspect = Number.isFinite(aspect) && aspect > 1e-4 ? aspect : 1.0;
  const invAspect = 1.0 / safeAspect;
  const tile = new Uint8Array(safeDim * safeDim);

  // Start from existing alphaMap if present (without re-applying refineEdge so slider stays non-destructive)
  const decoded = decodeMaskAlphaMap(mask.alphaMap);
  if (decoded) {
    const invW = 1 / Math.max(1, safeDim - 1);
    const invH = 1 / Math.max(1, safeDim - 1);
    for (let y = 0; y < safeDim; y++) {
      const v = y * invH;
      const row = y * safeDim;
      for (let x = 0; x < safeDim; x++) {
        tile[row + x] = (sampleDecodedAlphaMapBilinear(decoded, x * invW, v) * 255 + 0.5) | 0;
      }
    }
  }

  const allStrokes: BrushStrokeSegment[] = [
    ...(Array.isArray(mask.brushStrokes) ? mask.brushStrokes : []),
    ...extraStrokes,
  ];
  for (let i = 0; i < allStrokes.length; i++) {
    rasterizeStrokeIntoTile(allStrokes[i], safeAspect, invAspect, tile, safeDim, safeDim);
  }
  return encodeMaskAlphaMap(tile, safeDim, safeDim);
}

function rasterizeStrokeIntoTile(
  s: BrushStrokeSegment,
  aspect: number,
  invAspect: number,
  tile: Uint8Array,
  tileW: number,
  tileH: number
): void {
  const rad = Math.min(0.25, Math.max(0.005, s.radius));
  const feather = Math.min(100.0, Math.max(0.0, s.feather));
  const flow = Math.min(100.0, Math.max(1.0, s.flow)) / 100.0;
  const inner = rad * Math.min(0.999, Math.max(0.0, 1.0 - feather / 100.0));
  const outer = Math.max(rad, inner + 1e-4);

  // Tight AABB culling in tile pixel coordinates
  const radU = outer * invAspect;
  const minU = Math.min(s.x0, s.x1) - radU;
  const maxU = Math.max(s.x0, s.x1) + radU;
  const minV = Math.min(s.y0, s.y1) - outer;
  const maxV = Math.max(s.y0, s.y1) + outer;

  const x0Px = Math.max(0, Math.floor(minU * tileW) - 1);
  const x1Px = Math.min(tileW - 1, Math.ceil(maxU * tileW) + 1);
  const y0Px = Math.max(0, Math.floor(minV * tileH) - 1);
  const y1Px = Math.min(tileH - 1, Math.ceil(maxV * tileH) + 1);
  if (x0Px > x1Px || y0Px > y1Px) return;

  const ax = s.x0 * aspect;
  const ay = s.y0;
  const bx = s.x1 * aspect;
  const by = s.y1;
  const bax = bx - ax;
  const bay = by - ay;
  const invBaLenSq = 1.0 / Math.max(bax * bax + bay * bay, 1e-6);
  const invTileW = 1.0 / tileW;
  const invTileH = 1.0 / tileH;
  const isErase = Boolean(s.erase);
  const outerSq = outer * outer;
  const invSpan = 1.0 / Math.max(outer - inner, 1e-6);
  const inv255 = 1.0 / 255.0;

  for (let y = y0Px; y <= y1Px; y++) {
    const py = (y + 0.5) * invTileH;
    const pay = py - ay;
    const rowOff = y * tileW;
    for (let x = x0Px; x <= x1Px; x++) {
      const px = (x + 0.5) * invTileW * aspect;
      const pax = px - ax;
      const h = clamp01((pax * bax + pay * bay) * invBaLenSq);
      const dx = pax - bax * h;
      const dy = pay - bay * h;
      const distSq = dx * dx + dy * dy;
      if (distSq >= outerSq) continue;
      const dist = Math.sqrt(distSq);
      const st = clamp01((dist - inner) * invSpan);
      const sa = (1.0 - st * st * (3.0 - 2.0 * st)) * flow;
      const idx = rowOff + x;
      const cur = tile[idx] * inv255;
      const next = isErase ? cur * (1.0 - sa) : cur + (1.0 - cur) * sa;
      tile[idx] = (clamp01(next) * 255.0 + 0.5) | 0;
    }
  }
}

function resolveAtlasTileDim(gl: WebGL2RenderingContext): number {
  if (typeof gl.getParameter === "function" && typeof gl.MAX_TEXTURE_SIZE === "number") {
    const maxTex = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE));
    if (Number.isFinite(maxTex) && maxTex > 0 && maxTex < 4096) {
      return MASK_ATLAS_FALLBACK_TILE_W;
    }
  }
  return MASK_ATLAS_TILE_W;
}

/**
 * Lazily manages one `2048x4096` `R8` (or `1024x2048` fallback on GPUs with `MAX_TEXTURE_SIZE < 4096`)
 * GPU texture holding up to 8 `1024x1024` (or `512x512`) mask tiles, uploading only dirty slots via `gl.texSubImage2D`.
 */
export class WebglMaskAtlasManager {
  private texture: WebGLTexture | null = null;
  private useR8 = true;
  private tileW = MASK_ATLAS_TILE_W;
  private tileH = MASK_ATLAS_TILE_H;
  private readonly slotSigs: string[] = new Array<string>(MAX_MASK_LAYERS).fill("");
  private tileScratchR8: Uint8Array | null = null;
  private tileScratchRgba: Uint8Array | null = null;

  public getTileSize(): { width: number; height: number } {
    return { width: this.tileW, height: this.tileH };
  }

  public ensureAndSync(
    gl: WebGL2RenderingContext,
    masks: readonly MaskLayer[],
    aspect: number
  ): WebGLTexture | null {
    const count = Math.min(masks.length, MAX_MASK_LAYERS);
    let anyAtlasMask = false;
    for (let i = 0; i < count; i++) {
      if (maskUsesAtlas(masks[i])) {
        anyAtlasMask = true;
        break;
      }
    }
    if (!anyAtlasMask) return null;

    if (!this.texture) {
      const tileDim = resolveAtlasTileDim(gl);
      this.tileW = tileDim;
      this.tileH = tileDim;
      const atlasW = this.tileW * MASK_ATLAS_COLS;
      const atlasH = this.tileH * MASK_ATLAS_ROWS;
      const tex = gl.createTexture();
      if (!tex) return null;
      if (typeof gl.activeTexture === "function" && typeof gl.TEXTURE0 === "number") {
        gl.activeTexture(gl.TEXTURE0);
      }
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      const hasR8 = typeof gl.R8 === "number" && typeof gl.RED === "number";
      this.useR8 = hasR8;
      if (hasR8) {
        gl.texImage2D(
          gl.TEXTURE_2D, 0, gl.R8, atlasW, atlasH,
          0, gl.RED, gl.UNSIGNED_BYTE, null
        );
      } else {
        gl.texImage2D(
          gl.TEXTURE_2D, 0, gl.RGBA, atlasW, atlasH,
          0, gl.RGBA, gl.UNSIGNED_BYTE, null
        );
      }
      this.texture = tex;
      this.slotSigs.fill("");
    }

    const neededPixels = this.tileW * this.tileH;
    if (!this.tileScratchR8 || this.tileScratchR8.length !== neededPixels) {
      this.tileScratchR8 = new Uint8Array(neededPixels);
      this.tileScratchRgba = null;
    }

    let bound = false;
    for (let i = 0; i < count; i++) {
      const m = masks[i];
      if (!maskUsesAtlas(m)) continue;
      const sig = computeMaskAtlasSlotSignature(m, aspect);
      if (this.slotSigs[i] === sig) continue;

      rasterizeMaskTileR8(m, aspect, this.tileScratchR8, this.tileW, this.tileH);
      if (!bound) {
        if (typeof gl.activeTexture === "function" && typeof gl.TEXTURE0 === "number") {
          gl.activeTexture(gl.TEXTURE0);
        }
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        bound = true;
      }
      const col = i & 1;
      const row = i >> 1;
      const xOff = col * this.tileW;
      const yOff = row * this.tileH;
      if (this.useR8) {
        gl.texSubImage2D(
          gl.TEXTURE_2D, 0, xOff, yOff, this.tileW, this.tileH,
          gl.RED, gl.UNSIGNED_BYTE, this.tileScratchR8
        );
      } else {
        if (!this.tileScratchRgba) {
          this.tileScratchRgba = new Uint8Array(neededPixels * 4);
        }
        const rgba = this.tileScratchRgba;
        for (let p = 0; p < this.tileScratchR8.length; p++) {
          const v = this.tileScratchR8[p];
          const p4 = p << 2;
          rgba[p4] = v;
          rgba[p4 + 1] = v;
          rgba[p4 + 2] = v;
          rgba[p4 + 3] = 255;
        }
        gl.texSubImage2D(
          gl.TEXTURE_2D, 0, xOff, yOff, this.tileW, this.tileH,
          gl.RGBA, gl.UNSIGNED_BYTE, rgba
        );
      }
      this.slotSigs[i] = sig;
    }

    return this.texture;
  }

  public clearGlHandleRefs(): void {
    this.texture = null;
    this.slotSigs.fill("");
  }

  public dispose(gl: WebGL2RenderingContext | null): void {
    if (gl && this.texture && !(typeof gl.isContextLost === "function" && gl.isContextLost())) {
      gl.deleteTexture(this.texture);
    }
    this.clearGlHandleRefs();
  }
}
