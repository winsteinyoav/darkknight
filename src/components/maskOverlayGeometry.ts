import { MaskLayer } from "../types/darkknight";

export type DragHandleKind =
  | "linear-start"
  | "linear-end"
  | "radial-center"
  | "radial-rx"
  | "radial-ry"
  | "radial-feather";

export interface DragAnchorSnapshot {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  centerX: number;
  centerY: number;
  radiusX: number;
  radiusY: number;
  feather: number;
}

export const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
export const clampRadius = (v: number): number => Math.min(1.5, Math.max(0.02, v));
export const clampFeather = (v: number): number => Math.min(100, Math.max(0, Math.round(v)));

/** Normalized inner feather ellipse scale in `[0.02, 0.99]`. */
export function computeRadialFeatherRingScale(feather: number): number {
  const safe = Math.min(100, Math.max(0, feather));
  return Math.min(0.99, Math.max(0.02, 1 - safe / 100));
}

/** Computes gradient angle in `[0, 360)` degrees from Linear Start to End pin. */
export function computeLinearAngleDeg(
  startX: number,
  startY: number,
  endX: number,
  endY: number
): number {
  const raw = Math.round((Math.atan2(endY - startY, endX - startX) * 180) / Math.PI);
  const normalized = ((raw % 360) + 360) % 360;
  return normalized === 360 ? 0 : normalized;
}

/** Snaps `(anchor -> target)` onto the nearest 45° increment inside `[0, 1]^2`. */
export function snapLinearPoint45(
  anchorX: number,
  anchorY: number,
  targetX: number,
  targetY: number
): { x: number; y: number } {
  const dx = targetX - anchorX;
  const dy = targetY - anchorY;
  const len = Math.hypot(dx, dy);
  if (len <= 1e-4) return { x: clamp01(targetX), y: clamp01(targetY) };
  const snappedAngle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const dirX = Math.cos(snappedAngle);
  const dirY = Math.sin(snappedAngle);
  let maxT = len;
  if (dirX > 1e-6) maxT = Math.min(maxT, (1 - anchorX) / dirX);
  else if (dirX < -1e-6) maxT = Math.min(maxT, -anchorX / dirX);
  if (dirY > 1e-6) maxT = Math.min(maxT, (1 - anchorY) / dirY);
  else if (dirY < -1e-6) maxT = Math.min(maxT, -anchorY / dirY);
  const t = Math.max(0, maxT);
  return { x: clamp01(anchorX + dirX * t), y: clamp01(anchorY + dirY * t) };
}

/** Maps a normalized point `(normX, normY)` to Radial `feather` (`0..100`). */
export function computeRadialFeatherFromPoint(
  centerX: number,
  centerY: number,
  radiusX: number,
  radiusY: number,
  normX: number,
  normY: number
): number {
  const rx = Math.max(radiusX, 0.02);
  const ry = Math.max(radiusY, 0.02);
  const d = Math.hypot((normX - centerX) / rx, (normY - centerY) / ry);
  return clampFeather((1 - d) * 100);
}

export function formatInitialHud(kind: DragHandleKind, anchor: DragAnchorSnapshot): string {
  switch (kind) {
    case "linear-start":
    case "linear-end":
      return `Angle ${computeLinearAngleDeg(anchor.startX, anchor.startY, anchor.endX, anchor.endY)}°`;
    case "radial-center":
      return `Center ${Math.round(anchor.centerX * 100)}%, ${Math.round(anchor.centerY * 100)}%`;
    case "radial-rx":
    case "radial-ry":
      return `Radius ${Math.round(anchor.radiusX * 100)}% × ${Math.round(anchor.radiusY * 100)}%`;
    case "radial-feather":
      return `Feather ${clampFeather(anchor.feather)}%`;
  }
}

export function computeDragUpdate(
  kind: DragHandleKind,
  anchor: DragAnchorSnapshot,
  normX: number,
  normY: number,
  shiftKey: boolean
): { patch: Partial<MaskLayer>; hudLabel: string } {
  switch (kind) {
    case "linear-start": {
      const pt = shiftKey
        ? snapLinearPoint45(anchor.endX, anchor.endY, normX, normY)
        : { x: clamp01(normX), y: clamp01(normY) };
      const deg = computeLinearAngleDeg(pt.x, pt.y, anchor.endX, anchor.endY);
      return {
        patch: { startX: pt.x, startY: pt.y },
        hudLabel: shiftKey ? `Angle ${deg}° · Snapped` : `Angle ${deg}°`,
      };
    }
    case "linear-end": {
      const pt = shiftKey
        ? snapLinearPoint45(anchor.startX, anchor.startY, normX, normY)
        : { x: clamp01(normX), y: clamp01(normY) };
      const deg = computeLinearAngleDeg(anchor.startX, anchor.startY, pt.x, pt.y);
      return {
        patch: { endX: pt.x, endY: pt.y },
        hudLabel: shiftKey ? `Angle ${deg}° · Snapped` : `Angle ${deg}°`,
      };
    }
    case "radial-center": {
      const cx = clamp01(normX);
      const cy = clamp01(normY);
      return {
        patch: { centerX: cx, centerY: cy },
        hudLabel: `Center ${Math.round(cx * 100)}%, ${Math.round(cy * 100)}%`,
      };
    }
    case "radial-rx": {
      const rx = clampRadius(Math.abs(normX - anchor.centerX));
      const ry = shiftKey ? rx : anchor.radiusY;
      return {
        patch: shiftKey ? { radiusX: rx, radiusY: ry } : { radiusX: rx },
        hudLabel: shiftKey
          ? `Radius ${Math.round(rx * 100)}% × ${Math.round(ry * 100)}% · Circle`
          : `Radius ${Math.round(rx * 100)}% × ${Math.round(ry * 100)}%`,
      };
    }
    case "radial-ry": {
      const ry = clampRadius(Math.abs(normY - anchor.centerY));
      const rx = shiftKey ? ry : anchor.radiusX;
      return {
        patch: shiftKey ? { radiusX: rx, radiusY: ry } : { radiusY: ry },
        hudLabel: shiftKey
          ? `Radius ${Math.round(rx * 100)}% × ${Math.round(ry * 100)}% · Circle`
          : `Radius ${Math.round(rx * 100)}% × ${Math.round(ry * 100)}%`,
      };
    }
    case "radial-feather": {
      const feather = computeRadialFeatherFromPoint(
        anchor.centerX,
        anchor.centerY,
        anchor.radiusX,
        anchor.radiusY,
        normX,
        normY
      );
      return { patch: { feather }, hudLabel: `Feather ${feather}%` };
    }
  }
}

