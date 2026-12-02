import { clampNumber, cleanZero, generateMaskId } from "./editsPrimitives";

export interface CurvePoint {
  x: number; // 0.0..1.0, sorted strictly ascending
  y: number; // 0.0..1.0
}

export type PointCurveChannel = "rgb" | "red" | "green" | "blue";

export type SpotMode = "heal" | "clone" | "remove" | "redeye" | "peteye";

export interface SpotRemoval {
  id: string;
  mode: SpotMode;
  targetX: number;
  targetY: number;
  sourceX: number;
  sourceY: number;
  radius: number; // 0.005..0.15 normalized to image height, default 0.028
  feather: number; // 0..100, default 50
  opacity: number; // 1..100, default 100
  points?: Array<[number, number]>;
  seed?: number;
  eyeDarken?: number;
  eyeCatchlight?: boolean;
}

export const MAX_CURVE_POINTS = 16;
export const MAX_SPOTS = 64;

export const DEFAULT_IDENTITY_CURVE: readonly CurvePoint[] = Object.freeze([
  Object.freeze({ x: 0, y: 0 }),
  Object.freeze({ x: 1, y: 1 }),
]);

export function createIdentityCurve(): CurvePoint[] {
  return [{ x: 0, y: 0 }, { x: 1, y: 1 }];
}

export function sanitizeCurvePoints(
  pts?: readonly Partial<CurvePoint>[] | null
): CurvePoint[] {
  if (!Array.isArray(pts) || pts.length < 2) return createIdentityCurve();
  const valid: CurvePoint[] = [];
  for (const pt of pts) {
    if (!pt || typeof pt.x !== "number" || typeof pt.y !== "number") continue;
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    valid.push({
      x: cleanZero(clampNumber(pt.x, 0, 1, 0), 1_000_000),
      y: cleanZero(clampNumber(pt.y, 0, 1, 0), 1_000_000),
    });
  }
  if (valid.length < 2) return createIdentityCurve();
  valid.sort((a, b) => a.x - b.x);

  const merged: CurvePoint[] = [];
  for (const pt of valid) {
    const prev = merged[merged.length - 1];
    if (prev && pt.x - prev.x < 0.005) {
      if (merged.length === 1 && prev.x <= 1e-4) {
        merged[0] = { x: prev.x, y: pt.y };
      } else {
        merged[merged.length - 1] = pt;
      }
    } else {
      merged.push(pt);
    }
  }
  if (merged.length < 2) return createIdentityCurve();
  if (merged.length > MAX_CURVE_POINTS) {
    const capped: CurvePoint[] = [merged[0]];
    const innerCount = MAX_CURVE_POINTS - 2;
    for (let i = 1; i <= innerCount; i++) {
      const idx = Math.round((i * (merged.length - 1)) / (MAX_CURVE_POINTS - 1));
      capped.push(merged[idx]);
    }
    capped.push(merged[merged.length - 1]);
    return capped;
  }
  return merged;
}

export function cloneCurvePoints(pts?: readonly CurvePoint[] | null): CurvePoint[] {
  return sanitizeCurvePoints(pts).map((p) => ({ x: p.x, y: p.y }));
}

export function isIdentityCurve(pts?: readonly CurvePoint[] | null): boolean {
  if (!Array.isArray(pts) || pts.length < 2) return true;
  if (pts.length !== 2) return false;
  const [p0, p1] = pts;
  if (
    !p0 ||
    !p1 ||
    !Number.isFinite(p0.x) ||
    !Number.isFinite(p0.y) ||
    !Number.isFinite(p1.x) ||
    !Number.isFinite(p1.y)
  ) {
    return true;
  }
  return p0.x <= 0.001 && p0.y <= 0.001 && p1.x >= 0.999 && p1.y >= 0.999;
}

export function generateSpotId(): string {
  return generateMaskId();
}

export function clampSpotRemoval(input?: Partial<SpotRemoval> | null): SpotRemoval {
  const src = input ?? {};
  const coord = (v: unknown, fb: number): number =>
    cleanZero(
      typeof v === "number" && Number.isFinite(v) ? clampNumber(v, 0, 1, fb) : fb,
      1_000_000
    );
  const mode: SpotMode =
    src.mode === "clone" ||
    src.mode === "remove" ||
    src.mode === "redeye" ||
    src.mode === "peteye"
      ? src.mode
      : "heal";
  const result: SpotRemoval = {
    id:
      typeof src.id === "string" && src.id.trim().length > 0
        ? src.id.trim()
        : generateSpotId(),
    mode,
    targetX: coord(src.targetX, 0.5),
    targetY: coord(src.targetY, 0.5),
    sourceX: coord(src.sourceX, 0.57),
    sourceY: coord(src.sourceY, 0.47),
    radius: cleanZero(
      typeof src.radius === "number" && Number.isFinite(src.radius)
        ? clampNumber(src.radius, 0.005, 0.15, 0.028)
        : 0.028,
      10_000
    ),
    feather: cleanZero(
      typeof src.feather === "number" && Number.isFinite(src.feather)
        ? clampNumber(src.feather, 0, 100, 50)
        : 50,
      100
    ),
    opacity: cleanZero(
      typeof src.opacity === "number" && Number.isFinite(src.opacity)
        ? clampNumber(src.opacity, 1, 100, 100)
        : 100,
      100
    ),
  };
  if (Array.isArray(src.points) && src.points.length > 0) {
    result.points = src.points
      .slice(0, 64)
      .filter((p): p is [number, number] => Array.isArray(p) && p.length >= 2)
      .map((p) => [coord(p[0], 0.5), coord(p[1], 0.5)]);
  }
  if (typeof src.seed === "number" && Number.isFinite(src.seed)) {
    result.seed = Math.floor(Math.abs(src.seed)) >>> 0;
  }
  if (typeof src.eyeDarken === "number" && Number.isFinite(src.eyeDarken)) {
    result.eyeDarken = cleanZero(clampNumber(src.eyeDarken, 0, 100, 55), 100);
  }
  if (typeof src.eyeCatchlight === "boolean") {
    result.eyeCatchlight = src.eyeCatchlight;
  }
  return result;
}

export function cloneSpotRemoval(spot: SpotRemoval, newId?: string): SpotRemoval {
  const clamped = clampSpotRemoval(spot);
  return { ...clamped, id: newId ?? clamped.id };
}

export function cloneSpotRemovals(
  spots: readonly SpotRemoval[],
  regenerateIds = false
): SpotRemoval[] {
  return spots
    .slice(0, MAX_SPOTS)
    .map((s) => cloneSpotRemoval(s, regenerateIds ? generateSpotId() : undefined));
}

export function hasSpotEdits(spots?: readonly SpotRemoval[] | null): boolean {
  return Boolean(spots && spots.length > 0);
}
