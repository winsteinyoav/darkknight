import { clampNumber, cleanZero } from "./editsPrimitives";

export interface Lut3dSettings {
  id: string | null; // null = disabled (exact identity), built-in slug, or "custom:<name>"
  name: string | null; // display label
  intensity: number; // 0..100, default 100
  size?: number; // 17 or 33 (custom .cube only)
  cubeData?: number[]; // flat RGB float[size^3 * 3] Red-fastest (custom .cube only)
}

export const DEFAULT_LUT3D_SETTINGS: Readonly<Lut3dSettings> = Object.freeze({
  id: null,
  name: null,
  intensity: 100,
});

export function createDefaultLut3d(): Lut3dSettings {
  return { id: null, name: null, intensity: 100 };
}

export function normalizeLut3d(
  input?: Partial<Lut3dSettings> | null
): Lut3dSettings {
  if (!input || typeof input !== "object") {
    return createDefaultLut3d();
  }
  const id =
    typeof input.id === "string" && input.id.trim().length > 0
      ? input.id.trim().slice(0, 128)
      : null;
  const intensity = cleanZero(
    typeof input.intensity === "number"
      ? clampNumber(input.intensity, 0, 100, 100)
      : 100,
    100
  );
  if (!id) {
    return { id: null, name: null, intensity };
  }
  const name =
    typeof input.name === "string" && input.name.trim().length > 0
      ? input.name.trim().slice(0, 96)
      : id;

  const size = input.size === 17 || input.size === 33 ? input.size : undefined;
  const expectedLen = size ? size * size * size * 3 : 0;
  if (
    size &&
    Array.isArray(input.cubeData) &&
    input.cubeData.length === expectedLen
  ) {
    const cleanData = new Array<number>(expectedLen);
    for (let i = 0; i < expectedLen; i++) {
      const v = input.cubeData[i];
      cleanData[i] = typeof v === "number" ? clampNumber(v, 0, 1, 0) : 0;
    }
    return { id, name, intensity, size, cubeData: cleanData };
  }

  return { id, name, intensity };
}

export function cloneLut3d(
  input?: Partial<Lut3dSettings> | null
): Lut3dSettings {
  return normalizeLut3d(input);
}

export function hasLut3dEdits(
  lut?: Partial<Lut3dSettings> | null
): boolean {
  if (!lut || typeof lut.id !== "string" || lut.id.trim().length === 0) {
    return false;
  }
  if (typeof lut.intensity === "number" && Number.isFinite(lut.intensity)) {
    return lut.intensity > 1e-4;
  }
  return true;
}

export function areLut3dEqual(a: Lut3dSettings, b: Lut3dSettings): boolean {
  if (
    a.id !== b.id ||
    a.name !== b.name ||
    Math.abs(a.intensity - b.intensity) >= 1e-4 ||
    a.size !== b.size
  ) {
    return false;
  }
  const da = a.cubeData;
  const db = b.cubeData;
  if (da === db) return true;
  if (!da || !db || da.length !== db.length) return false;
  for (let i = 0; i < da.length; i++) {
    if (Math.abs(da[i] - db[i]) >= 1e-4) return false;
  }
  return true;
}
