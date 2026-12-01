/**
 * Sprint 07 / Deepening D12 (ARCH-053) — `.dkpreset` JSON Codec
 *
 * Canonical DarkKnight `.dkpreset` v1 schema validator & serializer.
 */

import type { DkPresetFilePayload } from "../types/masteryTools";

export type DkPresetValidationResult<
  TEdits extends Record<string, unknown> = Record<string, unknown>,
> =
  | { ok: true; preset: DkPresetFilePayload<TEdits> }
  | { ok: false; error: string };

/**
 * Validates an unknown parsed JSON value (or raw JSON string) against the canonical
 * DarkKnight `.dkpreset` v1 schema (`format: "darkknight-preset"`, `version: 1`).
 */
export function validateDkPresetJson(raw: unknown): DkPresetValidationResult {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: "Invalid JSON syntax in .dkpreset file." };
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Preset root must be a JSON object." };
  }

  const obj = parsed as Record<string, unknown>;

  if (obj.format !== "darkknight-preset") {
    return {
      ok: false,
      error: 'Unsupported preset format (expected "darkknight-preset").',
    };
  }

  if (obj.version !== 1) {
    return {
      ok: false,
      error: `Unsupported preset version (expected 1, got ${String(obj.version)}).`,
    };
  }

  if (typeof obj.name !== "string" || obj.name.trim().length === 0) {
    return { ok: false, error: "Preset name must be a non-empty string." };
  }

  if (typeof obj.category !== "string" || obj.category.trim().length === 0) {
    return { ok: false, error: "Preset category must be a non-empty string." };
  }

  if (
    !obj.edits ||
    typeof obj.edits !== "object" ||
    Array.isArray(obj.edits)
  ) {
    return { ok: false, error: "Preset edits payload must be an object." };
  }

  return {
    ok: true,
    preset: {
      format: "darkknight-preset",
      version: 1,
      name: obj.name.trim(),
      category: obj.category.trim(),
      edits: obj.edits as Record<string, unknown>,
    },
  };
}

/** Serializes a named preset into formatted canonical `.dkpreset` v1 JSON. */
export function serializeDkPreset<TEdits extends Record<string, unknown>>(
  name: string,
  category: string,
  edits: TEdits
): string {
  const payload: DkPresetFilePayload<TEdits> = {
    format: "darkknight-preset",
    version: 1,
    name: name.trim() || "Untitled Preset",
    category: category.trim() || "User",
    edits,
  };
  return JSON.stringify(payload, null, 2);
}
