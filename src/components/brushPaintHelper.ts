import { useSyncExternalStore } from "react";
import type { MaskLayer, MaskSubComponent, MaskType } from "../types/maskTypes";

export interface BrushStrokeSegment {
  x0: number; y0: number; x1: number; y1: number;
  radius: number; feather: number; flow: number; erase: boolean;
}

export type D11MaskType = MaskType | "brush";
export type D11MaskLayer = Omit<MaskLayer, "type"> & {
  type: D11MaskType;
  brushStrokes?: BrushStrokeSegment[];
};

export interface BrushPoint { x: number; y: number; }
export interface BrushToolSettings {
  radiusPct: number; // 1..25 -> 0.01..0.25 normalized radius
  feather: number;   // 0..100
  flow: number;      // 1..100
  erase: boolean;
  refineAlphaMap: boolean;
  activeSubMaskId: string | null;
}

export const MAX_BRUSH_SEGMENTS = 32;
export const DEFAULT_BRUSH_TOOL_SETTINGS: Readonly<BrushToolSettings> = Object.freeze({
  radiusPct: 6, feather: 50, flow: 80, erase: false, refineAlphaMap: false, activeSubMaskId: null,
});

let currentBrushSettings: BrushToolSettings = { ...DEFAULT_BRUSH_TOOL_SETTINGS };
const brushListeners = new Set<() => void>();
const emitBrushChange = () => { for (const fn of brushListeners) fn(); };

export function clampBrushToolSettings(
  prev: BrushToolSettings,
  patch: Partial<BrushToolSettings>
): BrushToolSettings {
  const radiusPct = typeof patch.radiusPct === "number" && Number.isFinite(patch.radiusPct)
    ? Math.min(25, Math.max(1, Math.round(patch.radiusPct))) : prev.radiusPct;
  const feather = typeof patch.feather === "number" && Number.isFinite(patch.feather)
    ? Math.min(100, Math.max(0, Math.round(patch.feather))) : prev.feather;
  const flow = typeof patch.flow === "number" && Number.isFinite(patch.flow)
    ? Math.min(100, Math.max(1, Math.round(patch.flow))) : prev.flow;
  const erase = typeof patch.erase === "boolean" ? patch.erase : prev.erase;
  const refineAlphaMap = typeof patch.refineAlphaMap === "boolean" ? patch.refineAlphaMap : prev.refineAlphaMap;
  const activeSubMaskId =
    patch.activeSubMaskId !== undefined ? patch.activeSubMaskId : prev.activeSubMaskId;
  return { radiusPct, feather, flow, erase, refineAlphaMap, activeSubMaskId };
}

export const getBrushToolSettings = (): BrushToolSettings => currentBrushSettings;

export function setBrushToolSettings(patch: Partial<BrushToolSettings>): void {
  const next = clampBrushToolSettings(currentBrushSettings, patch);
  if (
    next.radiusPct === currentBrushSettings.radiusPct &&
    next.feather === currentBrushSettings.feather &&
    next.flow === currentBrushSettings.flow &&
    next.erase === currentBrushSettings.erase &&
    next.refineAlphaMap === currentBrushSettings.refineAlphaMap &&
    next.activeSubMaskId === currentBrushSettings.activeSubMaskId
  ) return;
  currentBrushSettings = next;
  emitBrushChange();
}

export const stepBrushRadius = (delta: number): void =>
  setBrushToolSettings({ radiusPct: currentBrushSettings.radiusPct + delta });

export function resetBrushToolSettings(): void {
  currentBrushSettings = { ...DEFAULT_BRUSH_TOOL_SETTINGS };
  emitBrushChange();
}

const subscribeBrushTool = (listener: () => void): (() => void) => {
  brushListeners.add(listener);
  return () => { brushListeners.delete(listener); };
};

export const useBrushToolSettings = (): BrushToolSettings =>
  useSyncExternalStore(subscribeBrushTool, getBrushToolSettings, getBrushToolSettings);

export const isBrushMask = (
  mask: Pick<MaskLayer, "type"> | { type?: string } | null | undefined
): boolean => Boolean(mask && (mask.type as string) === "brush");

export function getActiveBrushSubMask(
  mask: Pick<MaskLayer, "subMasks"> | null | undefined,
  settings: Pick<BrushToolSettings, "activeSubMaskId"> = currentBrushSettings
): MaskSubComponent | null {
  if (!mask || !settings.activeSubMaskId || !Array.isArray(mask.subMasks)) return null;
  const found = mask.subMasks.find(
    (s) => s.id === settings.activeSubMaskId && s.type === "brush"
  );
  return found ?? null;
}

export const isBrushPaintActive = (
  mask: Pick<MaskLayer, "type" | "subMasks"> | { type?: string; subMasks?: MaskSubComponent[] } | null | undefined,
  settings: Pick<BrushToolSettings, "refineAlphaMap" | "activeSubMaskId"> = currentBrushSettings
): boolean =>
  Boolean(
    mask &&
      ((mask.type as string) === "brush" ||
        ((mask.type as string) === "alphaMap" && settings.refineAlphaMap) ||
        getActiveBrushSubMask(mask as Pick<MaskLayer, "subMasks">, settings) !== null)
  );

export function getMaskBrushStrokes(
  mask: MaskLayer | D11MaskLayer | null | undefined
): BrushStrokeSegment[] {
  const raw = (mask as D11MaskLayer | null | undefined)?.brushStrokes;
  return Array.isArray(raw) ? raw : [];
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
const round3 = (v: number): number => Math.round(clamp01(v) * 1000) / 1000;

function pointToSegmentDist(p: BrushPoint, a: BrushPoint, b: BrushPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
}

/** Ramer-Douglas-Peucker polyline simplification in normalized UV space. */
export function simplifyPolylineRdp(points: readonly BrushPoint[], epsilon = 0.004): BrushPoint[] {
  if (points.length <= 2) return points.map((p) => ({ x: clamp01(p.x), y: clamp01(p.y) }));
  const first = points[0];
  const last = points[points.length - 1];
  let maxDist = -1;
  let splitIdx = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const d = pointToSegmentDist(points[i], first, last);
    if (d > maxDist) { maxDist = d; splitIdx = i; }
  }
  if (maxDist > epsilon && splitIdx > 0) {
    const left = simplifyPolylineRdp(points.slice(0, splitIdx + 1), epsilon);
    const right = simplifyPolylineRdp(points.slice(splitIdx), epsilon);
    return [...left.slice(0, -1), ...right];
  }
  return [{ x: clamp01(first.x), y: clamp01(first.y) }, { x: clamp01(last.x), y: clamp01(last.y) }];
}

/** Simplifies raw UV drag points via RDP into `<= maxSegments` capsule segments. */
export function buildBrushStrokeSegments(
  rawPoints: readonly BrushPoint[],
  settings: BrushToolSettings,
  maxSegments = MAX_BRUSH_SEGMENTS,
  baseEpsilon = 0.005
): BrushStrokeSegment[] {
  if (rawPoints.length === 0 || maxSegments <= 0) return [];
  const radius = Math.min(0.25, Math.max(0.005, Math.round(settings.radiusPct) / 100));
  const feather = Math.min(100, Math.max(0, Math.round(settings.feather)));
  const flow = Math.min(100, Math.max(1, Math.round(settings.flow)));
  const erase = Boolean(settings.erase);

  if (rawPoints.length === 1) {
    const p = rawPoints[0];
    return [{ x0: round3(p.x), y0: round3(p.y), x1: round3(p.x), y1: round3(p.y), radius, feather, flow, erase }];
  }

  let eps = Math.max(0.0005, baseEpsilon);
  let pts = simplifyPolylineRdp(rawPoints, eps);
  for (let iter = 0; iter < 8 && pts.length - 1 > maxSegments; iter++) {
    eps *= 1.65;
    pts = simplifyPolylineRdp(rawPoints, eps);
  }
  if (pts.length - 1 > maxSegments) {
    const lastIdx = pts.length - 1;
    pts = Array.from({ length: maxSegments + 1 }, (_, i) => pts[Math.round((i / maxSegments) * lastIdx)]);
  }

  return pts.slice(0, -1).map((a, i) => ({
    x0: round3(a.x), y0: round3(a.y),
    x1: round3(pts[i + 1].x), y1: round3(pts[i + 1].y),
    radius, feather, flow, erase,
  }));
}

/** Appends new segments while enforcing the `<= maxTotal` WebGL2 uniform cap. */
export function mergeBrushStrokes(
  existing: readonly BrushStrokeSegment[],
  added: readonly BrushStrokeSegment[],
  maxTotal = MAX_BRUSH_SEGMENTS
): BrushStrokeSegment[] {
  const combined = [...existing, ...added];
  return combined.length <= maxTotal ? combined : combined.slice(combined.length - maxTotal);
}
