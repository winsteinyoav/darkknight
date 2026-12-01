/**
 * Deepening Sprint D11 — Ramer-Douglas-Peucker Brush Stroke Simplifier (ARCH-047)
 * Compresses dense pointer-drag polylines into <= 32 Capsule-SDF segments (< 1.5 KB JSON).
 */
import { BrushStrokeSegment, MAX_BRUSH_STROKES, clampBrushStrokeSegment } from "../types/maskTypes";

export interface BrushPoint {
  x: number;
  y: number;
}

export interface BrushStrokeParams {
  radius: number;
  feather: number;
  flow: number;
  erase: boolean;
}

const clamp01 = (v: number): number => (!Number.isFinite(v) || v <= 0 ? 0 : v >= 1 ? 1 : v);
const round4 = (v: number): number => {
  const r = Math.round(v * 10_000) / 10_000;
  return Math.abs(r) < 1e-7 ? 0 : r;
};

function pointToSegmentDistance(
  px: number, py: number, ax: number, ay: number, bx: number, by: number
): number {
  const dx = bx - ax, dy = by - ay, lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

function rdpSimplify(pts: readonly BrushPoint[], epsilon: number): BrushPoint[] {
  const n = pts.length;
  if (n <= 2) return pts.slice();
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack: Array<[number, number]> = [[0, n - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    if (end - start <= 1) continue;
    const a = pts[start], b = pts[end];
    let maxDist = -1, maxIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const d = pointToSegmentDistance(pts[i].x, pts[i].y, a.x, a.y, b.x, b.y);
      if (d > maxDist) { maxDist = d; maxIdx = i; }
    }
    if (maxDist > epsilon && maxIdx > start && maxIdx < end) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }
  const out: BrushPoint[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i]);
  return out;
}

export function simplifyBrushPolyline(
  points: readonly BrushPoint[],
  params: BrushStrokeParams,
  maxSegments = MAX_BRUSH_STROKES,
  epsilon = 0.003
): BrushStrokeSegment[] {
  const cap = Math.max(0, Math.min(MAX_BRUSH_STROKES, Math.floor(maxSegments)));
  if (cap === 0 || !Array.isArray(points) || points.length === 0) return [];

  const cleanPts: BrushPoint[] = [];
  for (const pt of points) {
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    const x = clamp01(pt.x), y = clamp01(pt.y);
    if (cleanPts.length === 0 || Math.hypot(x - cleanPts[cleanPts.length - 1].x, y - cleanPts[cleanPts.length - 1].y) > 1e-6) {
      cleanPts.push({ x, y });
    }
  }
  if (cleanPts.length === 0) return [];

  const style = clampBrushStrokeSegment({
    x0: 0.5, y0: 0.5, x1: 0.5, y1: 0.5,
    radius: params.radius, feather: params.feather, flow: params.flow, erase: params.erase,
  });
  const radius = round4(style.radius), feather = Math.round(style.feather);
  const flow = Math.round(style.flow), erase = style.erase;
  const makeDot = (p: BrushPoint): BrushStrokeSegment[] => {
    const x = round4(p.x), y = round4(p.y);
    return [{ x0: x, y0: y, x1: x, y1: y, radius, feather, flow, erase }];
  };
  if (cleanPts.length === 1) return makeDot(cleanPts[0]);

  const baseEps = Number.isFinite(epsilon) && epsilon > 0 ? epsilon : 0.003;
  let simplified = rdpSimplify(cleanPts, baseEps);
  if (simplified.length - 1 > cap) {
    let lo = baseEps, hi = Math.max(baseEps * 1.5, 0.005);
    while (hi < 1.5 && rdpSimplify(cleanPts, hi).length - 1 > cap) { lo = hi; hi *= 1.6; }
    let best = rdpSimplify(cleanPts, hi);
    for (let iter = 0; iter < 12; iter++) {
      const mid = (lo + hi) * 0.5, cand = rdpSimplify(cleanPts, mid);
      if (cand.length - 1 <= cap) { best = cand; hi = mid; } else { lo = mid; }
    }
    simplified = best;
  }
  if (simplified.length - 1 > cap) {
    simplified = Array.from({ length: cap + 1 }, (_, i) =>
      simplified[Math.min(simplified.length - 1, Math.round((i / cap) * (simplified.length - 1)))]
    );
  }

  const segments: BrushStrokeSegment[] = [];
  for (let i = 0; i < simplified.length - 1 && segments.length < cap; i++) {
    segments.push({
      x0: round4(simplified[i].x), y0: round4(simplified[i].y),
      x1: round4(simplified[i + 1].x), y1: round4(simplified[i + 1].y),
      radius, feather, flow, erase,
    });
  }
  return segments.length > 0 ? segments : makeDot(cleanPts[0]);
}

export function appendBrushStrokeSegments(
  existing: readonly BrushStrokeSegment[] | undefined,
  incoming: readonly BrushStrokeSegment[],
  maxSegments = MAX_BRUSH_STROKES
): BrushStrokeSegment[] {
  const cap = Math.max(0, Math.min(MAX_BRUSH_STROKES, Math.floor(maxSegments)));
  if (cap === 0) return [];
  const prev = Array.isArray(existing) ? existing.map((s) => clampBrushStrokeSegment(s)) : [];
  const next = Array.isArray(incoming) ? incoming.map((s) => clampBrushStrokeSegment(s)) : [];
  const combined = [...prev, ...next];
  return combined.length <= cap ? combined : combined.slice(combined.length - cap);
}

export function measurePolylineSimplificationError(
  points: readonly BrushPoint[],
  segments: readonly BrushStrokeSegment[]
): number {
  if (points.length === 0 || segments.length === 0) return 0;
  let maxErr = 0;
  for (const pt of points) {
    let minD = Infinity;
    for (const seg of segments) {
      const d = pointToSegmentDistance(pt.x, pt.y, seg.x0, seg.y0, seg.x1, seg.y1);
      if (d < minD) minD = d;
    }
    if (minD > maxErr) maxErr = minD;
  }
  return maxErr;
}
