# Sprint 08 Specification — Studio Finishing & Colorist Ergonomics (Noise Reduction, Export Presets, WB Eyedropper, Reference View & Auto-Advance Culling)

**Sprint Status:** Spec Ready — Pipelined 3-Branch Execution  
**Depends On:** Sprint 01–07 + Stabilization S4.5 & S6.5 (`v0.7.0`) on `main`  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Automation  
**QA Verification:** Rust unit/integration tests + Frontend Vitest/TSC + Playwright E2E against `AC-8.1` through `AC-8.10` *(plus full Sprint 1–7 regression suite)*

---

## 1. Sprint Goal & Photographer Value

Sprint 8 delivers **high-speed colorist ergonomics and studio finishing workflows** that cut repetitive clicks in half during real client deliveries:

1. **Edge-Preserving Noise Reduction (`Luminance NR` & `Color NR`)**: Tame high-ISO RAW grain cleanly with edge-preserving bilateral luminance denoising and YCbCr chroma smoothing—parallelized via `rayon` in Rust exports and live at 60fps in WebGL2.
2. **One-Click White Balance Eyedropper (`W`)**: Hover a live RGB reticle over any neutral gray/white surface on the photo and click once to neutralize color casts cleanly—auto-computing balanced `Temperature` and `Tint` in a single undoable step.
3. **Side-by-Side Reference View (`Shift+R`)**: Pin any hero photo from the Filmstrip on the left as a locked color-grading **Reference** while interactively editing the active photo on the right—matching skin tones and lighting across an entire session effortlessly.
4. **Auto-Advance Culling Mode (`CapsLock` / Toggle)**: Flip Auto-Advance on during high-volume culling so every `P` (Pick), `X` (Reject), `U` (Unflag), or `0–5` star rating immediately jumps to the next frame without touching the Arrow keys.
5. **Saved Export Presets**: Choose from 4 built-in studio delivery profiles (*Web 2048px JPEG*, *Print Full-Res PNG*, *Social 1080px WebP*, *Client Proof Watermarked*) or save custom reusable Export Presets persisted in SQLite (`v4`) & Browser storage.

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- |
| **Branch A**<br>`feat/s8-denoise-presets-rust` | **Rust Dev** | `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` *(version `0.8.0`)*<br>`src-tauri/src/models.rs` *(adds `nr_luminance`, `nr_color` on `EditSettings` + `ExportPresetRecord`, `CreateExportPresetInput`)*<br>`src-tauri/src/imaging/denoise.rs` *(new — `rayon`-parallel bilateral luminance NR & YCbCr chroma NR)*<br>`src-tauri/src/imaging/{mod.rs, pipeline.rs}` *(wires `denoise::apply_noise_reduction`)*<br>`src-tauri/src/migrations.rs` *(`v4` migration: `export_presets` table + 4 built-in presets)*<br>`src-tauri/src/db.rs` *(Export Presets CRUD + built-in guard)*<br>`src-tauri/src/commands.rs`, `src-tauri/src/lib.rs` *(commands #31–#33)*<br>`src-tauri/tests/backend_integration_tests.rs` |
| **Branch B**<br>`feat/s8-wb-eyedropper-reference` | **Frontend Dev 1** | `package.json` *(version `0.8.0`)*<br>`src/types/darkknight.ts` *(adds `nrLuminance`, `nrColor`, `ExportPresetRecord`, `CreateExportPresetInput`, `BUILT_IN_EXPORT_PRESETS`)*<br>`src/services/backend.ts` *(wires `listExportPresets`, `createExportPreset`, `deleteExportPreset` in Tauri & Browser fallback)*<br>`src/engine/shaders/spatialDisplayPass.frag.ts`, `src/engine/webglRenderer.ts`, `src/engine/pipeline/{spatial.ts, index.ts}` *(WebGL2/Canvas2D Luminance & Color NR + `sampleSourcePixelAtUv`)*<br>`src/store/{ViewportContext.tsx, UiContext.tsx, DevelopContext.tsx}` *(`wbPickerMode`, `referenceViewMode`, `referencePhotoId`, `autoAdvance`, `exportPresets`)*<br>`src/components/DevelopView.tsx` *(WB Eyedropper loupe overlay + Reference View split stage)*<br>`src/components/Filmstrip.tsx` *(Pin as Reference action)*<br>`src/components/FilterBar.tsx` *(Auto-Advance toggle pill)*<br>`src/components/KeyboardShortcuts.ts` *(`W`, `Shift+R`, `CapsLock` / Auto-Advance hook)*<br>`src/styles/sprint08-ergonomics.css` *(new)* |
| **Branch C**<br>`feat/s8-denoise-export-presets-ui` | **Frontend Dev 2** | **100% new isolated files — zero edits to existing Sprint 1–7 files!**<br>`src/types/denoiseExportPresets.ts` *(new — standalone types matching Section 3 verbatim)*<br>`src/engine/denoiseMath.ts` *(new — pure TS YCbCr Color NR, bilateral Luminance NR, and `computeNeutralizingWb(r, g, b)`)*<br>`src/components/NoiseReductionSection.tsx` *(new — drop-in Luminance NR & Color NR sliders)*<br>`src/components/ExportPresetsBar.tsx` *(new — drop-in Export Presets selector + save/delete bar)*<br>`src/styles/denoiseExportPresets.css` *(new)*<br>`src/engine/__tests__/denoiseMath.test.ts` *(new — comprehensive Vitest unit suite)* |

### Post-Merge Integration Wiring (Tiny ~16-Line Step After Merging A + B + C)
1. Import `sprint08-ergonomics.css` and `denoiseExportPresets.css` in `src/main.tsx`.
2. Mount `<NoiseReductionSection />` inside `src/components/ColorGradingPanel.tsx` (in the `Detail & Grain` section) or `DevelopPanel.tsx`.
3. Mount `<ExportPresetsBar />` at the top of `src/components/BatchExportModal.tsx` (selecting a preset populates `format`, `quality`, `resize/maxEdge`, `namingTemplate`, and `watermark` cleanly!).
4. Add `W` (WB Eyedropper), `Shift+R` (Reference View), and `Auto-Advance` to `ShortcutsModal.tsx`.

---

## 3. Frozen Shared Data Model & IPC Contract (Sprint 8 Additions)

> **Contract Rule:** All Rust structs derive `#[derive(Debug, Clone, Serialize, Deserialize)]` with `#[serde(rename_all = "camelCase")]`. `nr_luminance` and `nr_color` on `EditSettings` MUST use `#[serde(default)]` (`0.0`).

### 3.1 Extended `EditSettings` & Export Preset Types

```ts
// Added to EditSettings (all #[serde(default)] = 0.0, clamped 0..100):
export interface EditSettings {
  // ...all Sprint 1–7 fields unchanged...
  nrLuminance: number; // 0..100, default 0 (edge-preserving bilateral luminance NR)
  nrColor: number;     // 0..100, default 0 (YCbCr chrominance smoothing)
}

export interface ExportPresetRecord {
  id: string;                        // Built-in slug or UUID v4
  name: string;                      // Non-empty trimmed name (max 64 chars)
  isBuiltin: boolean;                // true for the 4 built-in presets
  format: "jpeg" | "png" | "webp";
  quality: number;                   // 1..100
  maxEdge: number | null;            // null = full resolution
  namingTemplate: string;            // e.g. "{original}_web"
  watermark: ExportWatermark | null; // optional watermark configuration
  createdAt: string;                 // ISO-8601 UTC timestamp
}

export interface CreateExportPresetInput {
  name: string;
  format: "jpeg" | "png" | "webp";
  quality: number;
  maxEdge: number | null;
  namingTemplate: string;
  watermark?: ExportWatermark | null;
}
```

### 3.2 Canonical Built-In Export Presets (Seeded Idempotently in Rust `v4` Migration & Browser Fallback)

| `id` | `name` | `format` | `quality` | `maxEdge` | `namingTemplate` | `watermark` |
| :--- | :--- | :---: | :---: | :---: | :--- | :--- |
| `export-web-2048-jpeg` | `Web 2048px JPEG` | `jpeg` | `85` | `2048` | `{original}_web` | `null` |
| `export-print-full-png` | `Print Full-Res PNG` | `png` | `100` | `null` | `{original}_print` | `null` |
| `export-instagram-webp` | `Social 1080px WebP` | `webp` | `82` | `1080` | `{date}_{seq}_{original}` | `null` |
| `export-client-proof` | `Client Proof Watermarked` | `jpeg` | `78` | `1600` | `{original}_proof` | `{ enabled: true, text: "© Proof — Do Not Print", opacity: 55, position: "bottom-right", fontSize: 28 }` |

### 3.3 SQLite `v4` Migration (`src-tauri/src/migrations.rs`)
Increment `CURRENT_SCHEMA_VERSION` from `3` → `4`:
```sql
CREATE TABLE IF NOT EXISTS export_presets (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    is_builtin INTEGER NOT NULL DEFAULT 0,
    format TEXT NOT NULL DEFAULT 'jpeg',
    quality INTEGER NOT NULL DEFAULT 90,
    max_edge INTEGER,
    naming_template TEXT NOT NULL DEFAULT '{original}_edited',
    watermark_json TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_export_presets_order ON export_presets(is_builtin DESC, name ASC);
```

### 3.4 New Tauri IPC Commands (Commands #31 – #33)

All 3 commands MUST be registered in `src-tauri/src/lib.rs`, use `spawn_blocking`, and return `Result<T, String>`.

| # | Command Name | Rust Parameters | JS `invoke` Payload Keys | Return Type (`T`) | Behavior |
| :- | :--- | :--- | :--- | :--- | :--- |
| 31 | `list_export_presets` | *(none)* | `{}` | `ExportPresetRecord[]` | Returns all export presets ordered by `is_builtin DESC, name ASC`. |
| 32 | `create_export_preset` | `input: CreateExportPresetInput` | `{ input: CreateExportPresetInput }` | `ExportPresetRecord` | Validates non-empty trimmed `name`, clamps `quality` `1..=100`, inserts with UUID v4 & `is_builtin = 0`, returns `ExportPresetRecord`. |
| 33 | `delete_export_preset` | `preset_id: String` | `{ presetId: string }` | `bool` | Rejects built-in preset deletion with `Err("Cannot delete built-in export preset")`; deletes user export preset and returns `true`. |

---

## 4. Shared Math Specifications (WebGL2, TypeScript & Rust Parity)

### 4.1 Noise Reduction (Applied in Spatial Stage Before Sharpness & Film Grain)
1. **Color Noise Reduction (`nrColor ∈ [0, 100]`, skip if `0`)**:
   - Sampling radius: `rad = max(1, round(0.0015 * max(w, h)))`.
   - Sample center pixel + 4-tap cross neighbors `(±rad, 0), (0, ±rad)`.
   - Convert center and neighbors to BT.601 **YCbCr**:
     - `Y  =  0.299000*r + 0.587000*g + 0.114000*b`
     - `Cb = -0.168736*r - 0.331264*g + 0.500000*b`
     - `Cr =  0.500000*r - 0.418688*g - 0.081312*b`
   - Average chroma (`avgCb`, `avgCr`) across the 5 samples; keep center `Y` untouched!
   - `blendC = (nrColor / 100.0) * 0.85`
   - `Cb' = mix(Cb, avgCb, blendC)`, `Cr' = mix(Cr, avgCr, blendC)`
   - Convert `(Y, Cb', Cr')` back to RGB:
     - `r = clamp(Y + 1.402000 * Cr', 0, 1)`
     - `g = clamp(Y - 0.344136 * Cb' - 0.714136 * Cr', 0, 1)`
     - `b = clamp(Y + 1.772000 * Cb', 0, 1)`
2. **Luminance Noise Reduction (`nrLuminance ∈ [0, 100]`, skip if `0`)**:
   - Edge-preserving bilateral filter over 5-tap cross (or 3×3) at radius `rad = max(1, round(0.0015 * max(w, h)))`:
   - `sigmaR = 0.03 + (nrLuminance / 100.0) * 0.18`
   - For each neighbor `q`: `w_q = exp(-pow((lum(q) - lum(p)) / sigmaR, 2.0))`
   - `bilateralRgb = sum(w_q * q) / sum(w_q)`
   - `rgb = clamp(mix(rgb, bilateralRgb, (nrLuminance / 100.0) * 0.85), 0.0, 1.0)`.

### 4.2 White Balance Eyedropper Neutralization (`computeNeutralizingWb(r, g, b)`)
Given sampled unmodified source RGB `r, g, b ∈ [0.0, 1.0]`:
- Floor channels at `0.02` (`rc = max(r, 0.02)`, `gc = max(g, 0.02)`, `bc = max(b, 0.02)`).
- `temperature = clamp(Math.round(((bc - rc) / (rc + bc)) * 140), -100, 100)`
- `rbMean = 0.5 * (rc + bc)`
- `tint = clamp(Math.round(((gc - rbMean) / (gc + rbMean)) * 150), -100, 100)`
- Notice: Neutral gray `(0.5, 0.5, 0.5)` returns `{ temperature: 0, tint: 0 }`; cool blue cast `(0.3, 0.4, 0.7)` warms `temperature > 0`; warm orange cast `(0.8, 0.5, 0.3)` cools `temperature < 0`; green cast `(0.4, 0.7, 0.4)` shifts magenta `tint > 0`!

---

## 5. UI / UX Specification by Branch

### 5.1 Branch B — WB Eyedropper (`W`), Reference View (`Shift+R`) & Auto-Advance
- **WB Eyedropper (`DevelopView.tsx` & `DevelopPanel.tsx`)**:
  - Toggle via `W` key or **`WB Picker (W)`** icon button (`data-testid="btn-wb-eyedropper"`, placed in Develop bottom toolbar & White Balance header).
  - While active (`data-wb-picker="true"` on `develop-canvas`): cursor becomes crosshair and moving over `develop-canvas` displays floating live RGB reticle pill (`data-testid="wb-eyedropper-loupe"`) showing sampled `R / G / B %` and swatch dot.
  - Clicking canvas computes `computeNeutralizingWb`, updates `temperature` & `tint`, pushes `"WB Eyedropper"` to History, exits picker mode, and displays toast (`"White Balance neutralized"`).
- **Reference View (`DevelopView.tsx`, `Shift+R` or `btn-reference-view`)**:
  - Splits the Develop center stage into two balanced side-by-side panes:
    - Left: **`develop-reference-pane`** displaying locked `REFERENCE` badge (`data-testid="reference-badge"`), reference photo filename, and edited preview of `referencePhotoId`.
    - Right: **`develop-active-pane`** displaying the live interactive `develop-canvas` with `ACTIVE` badge.
  - Clicking the pin button (`data-testid="btn-pin-reference-{id}"`) on any Filmstrip thumbnail sets it as the Reference photo without changing the Active photo being edited!
  - Exiting Reference View (`Shift+R` or `btn-reference-view`) restores full-width single Develop canvas cleanly.
- **Auto-Advance Toggle (`FilterBar.tsx`)**:
  - Compact toggle pill (`data-testid="btn-auto-advance"`, `aria-pressed="true" | "false"`, default `false` so existing Sprint 1–7 shortcuts remain 100% deterministic!).
  - Pressing `CapsLock` or clicking `btn-auto-advance` toggles Auto-Advance; when ON, pressing `P`/`X`/`U` or `0–5` applies metadata AND advances to the next photo (`selectRelativePhoto(1)`).

### 5.2 Branch C — Noise Reduction Controls & Export Presets Bar
- **Noise Reduction (`NoiseReductionSection.tsx`, `data-testid="panel-noise-reduction"`)**:
  - `Luminance NR` (`slider-nrLuminance`, `slider-value-nrLuminance`, `slider-label-nrLuminance`, `0–100`)
  - `Color NR` (`slider-nrColor`, `slider-value-nrColor`, `slider-label-nrColor`, `0–100`)
  - Double-click label resets single slider; `Reset NR` button (`btn-reset-nr`).
- **Export Presets Bar (`ExportPresetsBar.tsx`, `data-testid="export-presets-bar"`)**:
  - Dropdown / pill selector (`data-testid="export-preset-select"`) listing all built-in and custom user Export Presets. Selecting a preset immediately populates the modal's Format, Quality, Resize/Max Edge, Naming Template, and Watermark controls!
  - **`+ Save Preset`** button (`data-testid="btn-save-export-preset-toggle"`) reveals inline name input (`export-preset-name-input`) + Save (`btn-confirm-save-export-preset`).
  - **`Delete`** button (`data-testid="btn-delete-export-preset"`, enabled only when a user-created export preset is selected — disabled/hidden for built-in presets).

---

## 6. Keyboard Shortcuts (Sprint 8 Additions)

| Key | Scope | Action |
| :--- | :--- | :--- |
| `W` | Develop Module (photo selected) | Toggle **White Balance Eyedropper Picker** |
| `Shift+R` | Develop Module (photo selected) | Toggle **Reference View** (Reference vs Active split) |
| `CapsLock` | Library / Develop | Toggle **Auto-Advance** culling mode |
| `Escape` | WB Eyedropper Active | Exit **WB Eyedropper** mode |

---

## 7. Required `data-testid` Hooks (Sprint 8 Additions)

- **WB Eyedropper, Reference View & Auto-Advance (Branch B)**:
  - `btn-wb-eyedropper`, `wb-eyedropper-loupe` (`data-wb-picker="true" | "false"` on `develop-canvas`)
  - `btn-reference-view`, `develop-reference-pane`, `reference-badge`, `develop-active-pane`, `btn-pin-reference-{id}`
  - `btn-auto-advance` (`aria-pressed="true" | "false"`)
- **Noise Reduction & Export Presets (Branch C)**:
  - `panel-noise-reduction`, `btn-reset-nr`, `slider-nrLuminance`, `slider-value-nrLuminance`, `slider-label-nrLuminance`, `slider-nrColor`, `slider-value-nrColor`, `slider-label-nrColor`
  - `export-presets-bar`, `export-preset-select`, `btn-save-export-preset-toggle`, `export-preset-name-input`, `btn-confirm-save-export-preset`, `btn-delete-export-preset`

---

## 8. Acceptance Criteria (`AC-8.1` through `AC-8.10`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-8.1** | **A** | **Rust Noise Reduction (`denoise.rs`)** | Rust integration tests verify: (a) legacy Sprint 1–7 `EditSettings` JSON deserializes cleanly with `nrLuminance == 0.0` and `nrColor == 0.0`; (b) `nrLuminance = 100` reduces flat-region Gaussian noise variance by `>= 30%` while preserving a sharp high-contrast step edge; (c) `nrColor = 100` reduces red/blue chroma speckle variance by `>= 40%` while keeping luminance `Y` unchanged (`<= 2/255`). |
| **AC-8.2** | **A** | **Rust Export Presets SQLite (`v4`)** | Rust integration tests verify `migrations.rs` upgrades `v3 -> v4` cleanly, seeds all 4 built-in Export Presets (`isBuiltin: true`), creates & lists custom Export Presets (including nested `ExportWatermark`), deletes user presets, and rejects deleting built-in presets with an error. |
| **AC-8.3** | **B** | **White Balance Eyedropper (`W`)** | Pressing `W` (or clicking `btn-wb-eyedropper`) sets `data-wb-picker="true"` on `develop-canvas` and displays `wb-eyedropper-loupe` on hover. Clicking a non-neutral region of the canvas updates `temperature` and/or `tint`, logs `"WB Eyedropper"` in History (undoable via `Ctrl+Z`), and auto-exits Eyedropper mode. |
| **AC-8.4** | **B** | **Reference View (`Shift+R`) & Filmstrip Pinning** | Pressing `Shift+R` (or clicking `btn-reference-view`) splits Develop into `develop-reference-pane` (with `reference-badge`) and `develop-active-pane`. Clicking `btn-pin-reference-{id}` on another Filmstrip photo updates the Reference photo without switching the Active photo; moving sliders in Develop updates ONLY the Active canvas while Reference stays locked. |
| **AC-8.5** | **B** | **Auto-Advance Culling Mode** | With `btn-auto-advance` toggled ON (`aria-pressed="true"`), pressing `P` flags the current photo as Pick AND automatically advances selection to the next photo in the filtered list; pressing `5` rates that photo 5 stars AND advances again. Toggling `btn-auto-advance` OFF restores normal stay-on-photo culling. |
| **AC-8.6** | **C** | **Noise Reduction Controls & WebGL2 Output** | Expanding `panel-noise-reduction` renders `slider-nrLuminance` and `slider-nrColor`. Adjusting `slider-nrLuminance` to `90` and `slider-nrColor` to `90` updates readouts, visibly smooths canvas pixels, persists across photo switches & reload, and `btn-reset-nr` zeroes both sliders cleanly. |
| **AC-8.7** | **C** | **Export Presets Selector, Save & Delete in Modal** | Opening `export-modal` displays `export-presets-bar` with all 4 built-in presets in `export-preset-select`. Choosing `"Client Proof Watermarked"` populates `JPEG`, quality `78`, resize `1600`, `{original}_proof`, and enables watermark! Saving a custom preset (`"My 4K WebP"`) persists across `page.reload()`, can be re-applied cleanly, and can be deleted via `btn-delete-export-preset` (while built-ins cannot be deleted). |
| **AC-8.8** | **C** | **Denoise & WB Math Unit Suite** | `src/engine/__tests__/denoiseMath.test.ts` passes 100%, verifying YCbCr color denoising preserves luminance, bilateral luminance NR preserves sharp step edges while smoothing flat noise, and `computeNeutralizingWb` neutralizes warm, cool, and green casts while keeping neutral gray at `(0, 0)`. |
| **AC-8.9** | **All** | **Undo/Redo, Before/After & Reset Integration** | Noise Reduction and WB Eyedropper integrate cleanly with Undo/Redo (`Ctrl+Z`/`Ctrl+Shift+Z`), Before/After (`\` & `Y`), and Reset All (`btn-reset-edits`). |
| **AC-8.10** | **All** | **End-to-End Integration & Zero Regressions** | After merging Branches A + B + C: `tsc --noEmit` (0 errors), 100% Vitest tests green, Vite production build green, and full Playwright E2E suite across Sprint 1–8 + S4.5/S6.5 passes with 0 console errors and 0 page errors. |
