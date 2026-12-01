import {
  BUILTIN_LUT3D_PRESETS,
  type BuiltinLut3dPreset,
  evaluateBuiltinLut3dRgb,
  exportDevelopGradeToCube,
  normalizeLut3dForUi,
  parseCubeLut,
} from "../engine/lut3dEngine";
import { DEFAULT_LUT3D_SETTINGS, type EditSettings, type Lut3dSettings } from "../types/darkknight";

export type Lut3dSettingsLocal = Lut3dSettings;
export type BuiltinLut3dOption = BuiltinLut3dPreset;
export type ParseCubeResult = { ok: true; lut: Lut3dSettingsLocal } | { ok: false; error: string };
export const DEFAULT_LUT3D_LOCAL: Readonly<Lut3dSettingsLocal> = DEFAULT_LUT3D_SETTINGS;
export const BUILTIN_LUT3D_OPTIONS: readonly BuiltinLut3dOption[] = BUILTIN_LUT3D_PRESETS;
export { evaluateBuiltinLut3dRgb, normalizeLut3dForUi as normalizeLut3d };

export function parseCubeLutText(rawText: string, fileName?: string): ParseCubeResult {
  try {
    const fallback = fileName ? fileName.replace(/\.cube$/i, "").trim() : "";
    return {
      ok: true,
      lut: parseCubeLut(rawText, fallback || "Custom LUT", { allowAnySize: true, preserveRawId: true }),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function generateCubeLut17(edits: EditSettings, title = "DarkKnight Grade"): string {
  return exportDevelopGradeToCube(edits, 17, title, true);
}

export function triggerCubeFileDownload(cubeText: string, fileName: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
  const url = URL.createObjectURL(new Blob([cubeText], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName.endsWith(".cube") ? fileName : `${fileName}.cube`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
}
