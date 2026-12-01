import rawBuiltinPresets from "../../shared/builtin_presets.json";
import {
  EditSettings,
  PresetRecord,
  normalizeEditSettings,
} from "../types/darkknight";

interface RawBuiltinPreset {
  id: string;
  name: string;
  category: string;
  isBuiltin?: boolean;
  createdAt?: string;
  edits: Partial<EditSettings>;
}

const DEFAULT_BUILTIN_CREATED_AT = "2026-01-01T00:00:00.000Z";

/**
 * Canonical 8 built-in DarkKnight presets loaded from the single-source-of-truth
 * `shared/builtin_presets.json` shared across both Rust SQLite seed and Frontend.
 */
export const BUILTIN_PRESETS: readonly PresetRecord[] = Object.freeze(
  (rawBuiltinPresets as RawBuiltinPreset[]).map((preset) => ({
    id: preset.id,
    name: preset.name,
    category: preset.category,
    isBuiltin: true,
    createdAt: preset.createdAt ?? DEFAULT_BUILTIN_CREATED_AT,
    edits: normalizeEditSettings(preset.edits),
  }))
);

export const BUILTIN_PRESET_IDS = new Set(BUILTIN_PRESETS.map((p) => p.id));
