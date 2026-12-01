# Sprint 02 Specification — Confidence & Speed (History, Presets, Snapshots, Copy/Paste & Auto Tone)

**Sprint Status:** Ready for Implementation  
**Depends On:** Sprint 01 (*Darkroom Genesis* — Approved & Committed on `main`)  
**Parallel Workstreams:** Rust Backend (`src-tauri/`) & React/TypeScript/WebGL2 Frontend (`src/`)  
**QA Verification:** Rust unit/integration tests + Frontend Vitest/TSC + Playwright E2E against `AC-2.1` through `AC-2.10` *(plus full Sprint 01 regression pass)*

---

## 1. Sprint Goal & Photographer Value

Sprint 1 gave photographers a clean darkroom canvas and fast keyboard culling. Sprint 2 transforms DarkKnight from a basic editor into a **fearless, high-velocity workflow tool**:

1. **Fearless Experimentation (History & Undo/Redo)**: Scrub sliders, try bold looks, press `Ctrl/Cmd+Z` / `Ctrl/Cmd+Shift+Z` (`Ctrl+Y`), or click any timestamped step in the Develop Left Sidebar **History** panel to time-travel instantly—with continuous slider drags cleanly coalesced into a single undoable step.
2. **Named Alternate Looks (Snapshots)**: Save persistent named **Snapshots** per photo (e.g., *"Warm Sunset"*, *"High-Contrast B&W"*) to compare creative directions without losing work.
3. **One-Click Visual Language (Presets + Live Hover Preview)**: Browse 8 curated built-in DarkKnight film/color/B&W presets, hover any preset to preview it live on the WebGL2 canvas before committing, and save/delete custom **User Presets** persisted in SQLite.
4. **Consistent Sets (Copy / Paste Develop Settings)**: Press `Ctrl/Cmd+Shift+C` to pick exactly which adjustments to copy (White Balance, Tone, Presence), then `Ctrl/Cmd+Shift+V` on any other photo to match a shoot in seconds.
5. **Intelligent Baseline (Auto Tone)**: Click **Auto** in the Basic panel to analyze the active photo's unmodified luminance histogram and automatically balance Exposure, Contrast, Highlights, Shadows, Whites, and Blacks in one undoable step.
6. **Darkroom Craft Polish**: Drag a live WebGL2 **Split-Screen Before/After (`Y`)** wipe across the image, and press **`?`** anywhere to view the complete **Keyboard Shortcuts Cheat Sheet**.

> **Zero-Regression Rule:** All 9 Sprint 1 IPC commands, all Sprint 1 `data-testid` hooks, and all Sprint 1 shortcuts (including `\` full-frame Before/After) MUST remain 100% intact and passing.

---

## 2. Parallel Ownership Boundaries (Zero Merge Conflicts)

| Workstream | Owned Directories / Files | Scope |
| :--- | :--- | :--- |
| **Rust Dev** | `src-tauri/src/models.rs`, `src-tauri/src/db.rs`, `src-tauri/src/commands.rs`, `src-tauri/src/lib.rs`, `src-tauri/tests/backend_integration_tests.rs` | Add `PresetRecord`, `CreatePresetInput`, `SnapshotRecord`, `CreateSnapshotInput`; add idempotent `presets` & `snapshots` SQLite tables + 8 built-in presets seed; implement & register all 6 new IPC commands; add integration tests. |
| **Frontend Dev** | `src/types/darkknight.ts`, `src/engine/autoTone.ts`, `src/engine/webglRenderer.ts`, `src/services/backend.ts`, `src/store/useDarkKnightStore.tsx`, `src/components/**`, `src/styles/darkroom.css`, `src/**/__tests__/**` | Implement Undo/Redo History stack, Develop Left Sidebar (Presets / Snapshots / History accordions), Live Preset Hover Preview, Copy/Paste Settings Modal & clipboard, Auto Tone engine, Split-Screen Before/After (`Y`), `?` Shortcuts Modal, and Vitest unit tests. |

---

## 3. Shared Data Model & IPC Contract (Sprint 2 Additions)

> **Contract Rule (Unchanged from Sprint 1):** All Rust structs derive `#[derive(Debug, Clone, Serialize, Deserialize)]` with `#[serde(rename_all = "camelCase")]`.

### 3.1 New Data Types (TypeScript & Rust Canonical Spec)

```ts
export interface PresetRecord {
  id: string;             // Built-in stable slug (e.g. "builtin-portra-warm") or UUID v4 for user presets
  name: string;           // Non-empty trimmed display name (max 64 chars)
  category: string;       // e.g., "Film" | "B&W" | "Color" | "Cinema" | "Landscape" | "Balanced" | "User"
  isBuiltin: boolean;     // true for the 8 built-in presets; false for user-created presets
  edits: EditSettings;    // Clamped EditSettings
  createdAt: string;      // ISO-8601 UTC timestamp
}

export interface CreatePresetInput {
  name: string;           // Trimmed; must be non-empty
  category?: string | null; // Defaults to "User" when omitted or blank
  edits: EditSettings;
}

export interface SnapshotRecord {
  id: string;             // UUID v4 string
  photoId: string;        // Foreign key referencing PhotoRecord.id
  name: string;           // Non-empty trimmed display name (max 64 chars)
  edits: EditSettings;    // Clamped EditSettings captured at snapshot time
  createdAt: string;      // ISO-8601 UTC timestamp
}

export interface CreateSnapshotInput {
  photoId: string;
  name: string;           // Trimmed; must be non-empty
  edits: EditSettings;
}
```

#### Frontend-Only Workflow Types (Defined in `src/types/darkknight.ts`)

```ts
export interface HistoryEntry {
  id: string;
  label: string;          // e.g., "Original", "Exposure +1.25", "Preset: Portra Warm", "Auto Tone"
  edits: EditSettings;
  timestamp: string;      // ISO-8601 UTC timestamp
}

export type BeforeAfterMode = "off" | "before" | "split";

export interface EditClipboard {
  sourcePhotoId: string;
  sourcePhotoName: string;
  selectedKeys: EditSettingKey[];
  edits: Partial<EditSettings>;
}
```

### 3.2 Curated Built-In Presets (Canonical Across Rust SQLite Seed & Frontend Browser Fallback)

Both `src-tauri/src/db.rs` and `src/services/backend.ts` MUST seed these exact 8 built-in presets (`isBuiltin: true`) idempotently:

| `id` | `name` | `category` | `temp` | `tint` | `exp` | `con` | `high` | `shad` | `wht` | `blk` | `vib` | `sat` |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `builtin-portra-warm` | `Portra Warm` | `Film` | `+16` | `+4` | `+0.20` | `-10` | `-25` | `+28` | `-10` | `+15` | `+12` | `-8` |
| `builtin-trix-mono` | `Tri-X Monochrome` | `B&W` | `0` | `0` | `+0.10` | `+42` | `-15` | `-12` | `+25` | `-22` | `0` | `-100` |
| `builtin-velvia-vivid` | `Velvia Vivid` | `Color` | `+6` | `+8` | `0.00` | `+24` | `-20` | `+10` | `+12` | `-15` | `+38` | `+22` |
| `builtin-cine-teal-orange` | `Cine Teal & Orange` | `Cinema` | `-14` | `-6` | `-0.10` | `+28` | `-30` | `+18` | `-12` | `-18` | `+26` | `-6` |
| `builtin-matte-film` | `Matte Film` | `Film` | `+10` | `+3` | `+0.15` | `-22` | `-35` | `+22` | `-25` | `+38` | `-8` | `-16` |
| `builtin-golden-hour` | `Golden Hour` | `Landscape` | `+34` | `+8` | `+0.25` | `+12` | `-28` | `+30` | `+10` | `-8` | `+24` | `+8` |
| `builtin-moody-noir` | `Moody Noir` | `B&W` | `-8` | `0` | `-0.35` | `+58` | `+10` | `-38` | `+30` | `-40` | `0` | `-100` |
| `builtin-natural-clarity` | `Natural Clarity` | `Balanced` | `+2` | `0` | `+0.10` | `+16` | `-18` | `+20` | `+10` | `-10` | `+14` | `+4` |

### 3.3 SQLite Schema Migration (`src-tauri/src/db.rs`)

Add idempotent tables in `CatalogDb::open` (alongside existing `photos` table):

```sql
CREATE TABLE IF NOT EXISTS presets (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'User',
    is_builtin INTEGER NOT NULL DEFAULT 0,
    edits_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_presets_builtin_name ON presets(is_builtin DESC, category ASC, name ASC);

CREATE TABLE IF NOT EXISTS snapshots (
    id TEXT PRIMARY KEY NOT NULL,
    photo_id TEXT NOT NULL,
    name TEXT NOT NULL,
    edits_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY(photo_id) REFERENCES photos(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_snapshots_photo_id_created ON snapshots(photo_id, created_at DESC);
```

> **Note:** `PRAGMA foreign_keys = ON;` is already enabled in `CatalogDb::open`, so deleting a photo via `delete_photo_from_catalog` automatically cascades and cleans up its snapshots.

### 3.4 New Tauri IPC Commands (Commands #10 – #15)

All 6 new commands MUST be registered in `src-tauri/src/lib.rs` `tauri::generate_handler![...]` alongside the 9 Sprint 1 commands, use `spawn_blocking`, and return `Result<T, String>`.

| # | Command Name | Rust Parameters | JS `invoke` Payload Keys | Return Type (`T`) | Behavior |
| :- | :--- | :--- | :--- | :--- | :--- |
| 10 | `list_presets` | *(none)* | `{}` | `PresetRecord[]` | Returns all presets ordered by `is_builtin DESC`, `category ASC`, `name ASC` (user presets appear cleanly in their `"User"` section; built-ins always present). |
| 11 | `create_preset` | `input: CreatePresetInput` | `{ input: CreatePresetInput }` | `PresetRecord` | Validates trimmed `name` is non-empty (error if blank), clamps `edits`, sets `isBuiltin = false`, defaults `category` to `"User"`, inserts with new UUID v4, returns created `PresetRecord`. |
| 12 | `delete_preset` | `preset_id: String` | `{ presetId: string }` | `bool` | Rejects deletion of built-in presets with `Err("Cannot delete built-in preset")`. Deletes user preset by `id`; returns `Ok(true)` if deleted, `Ok(false)` if not found. |
| 13 | `list_snapshots` | `photo_id: String` | `{ photoId: string }` | `SnapshotRecord[]` | Returns all snapshots for `photo_id` ordered by `created_at DESC` (newest first). |
| 14 | `create_snapshot` | `input: CreateSnapshotInput` | `{ input: CreateSnapshotInput }` | `SnapshotRecord` | Validates `photoId` exists in `photos` (error if missing) and trimmed `name` is non-empty, clamps `edits`, inserts with new UUID v4, returns created `SnapshotRecord`. |
| 15 | `delete_snapshot` | `snapshot_id: String` | `{ snapshotId: string }` | `bool` | Deletes snapshot by `id`; returns `Ok(true)` if deleted, `Ok(false)` if not found. |

---

## 4. Detailed Functional & Algorithmic Specifications

### 4.1 Undo / Redo & History Stack Semantics
- **Per-Photo History**: Maintained in `useDarkKnightStore` keyed by `photoId` (`max 50 entries` per photo, oldest trimmed beyond 50 while preserving index consistency).
- **Initialization**:
  - When a photo is first interacted with or opened in Develop:
    - If `!hasEdits(photo.edits)`: initialize stack with `[{ id: "origin", label: "Original", edits: DEFAULT_EDIT_SETTINGS, timestamp }]`, `index = 0`.
    - If `hasEdits(photo.edits)` (e.g., restored from persistence/reload): initialize stack with `[Original (DEFAULT_EDIT_SETTINGS), Saved Edits (photo.edits)]`, `index = 1`.
- **Slider Drag Coalescing**:
  - Dragging a slider (`onChange`) updates `edits` and WebGL2 immediately at 60fps **without** pushing intermediate entries to History.
  - When the user finishes the drag (`onPointerUp` / `onMouseUp` / `onBlur` / `onKeyUp` for arrow keys on range inputs) — OR if a programmatic/Playwright `change`/`input` event updates a slider and settles via a 350ms idle commit fallback — the store commits **exactly one** history entry if the resulting `EditSettings` differs from `entries[index].edits`.
  - Label format for single-slider step: `"${spec.label} ${formatEditValue(key, value)}"` (e.g., `"Exposure +1.50"`, `"Saturation -100"`).
  - *Crucial for automated & keyboard reliability:* If the user clicks Undo (`Ctrl+Z`), switches photos, applies a preset, or clicks a history item while an uncommitted slider tweak is pending, flush/commit that pending step first (or on Undo, revert cleanly to the previous committed step!). Specifically: if an uncommitted slider change is active when pressing `Ctrl+Z`, finalize it as the current state first and immediately step back to the prior committed state so Undo always reverses the drag the user just made.
- **Discrete Steps** (push immediately, truncating any redo future `entries.slice(0, index + 1)`):
  - Double-click slider reset: `"Reset ${spec.label}"`
  - Reset All: `"Reset All"` (no-op if already all zeros)
  - Apply Preset: `"Preset: ${preset.name}"`
  - Apply Snapshot: `"Snapshot: ${snapshot.name}"`
  - Auto Tone: `"Auto Tone"`
  - Paste Settings: `"Paste Settings"`
- **Time Travel (`jumpToHistory(targetIndex)`)**:
  - Clicking any row in the History panel sets `index = targetIndex`, restores `entries[targetIndex].edits`, immediately renders WebGL2 + Histogram, and persists via `update_photo_edits`.
  - Entries after `index` remain visible in the History list in muted/dimmed styling (showing available Redo future) until a new edit branches and truncates them.

### 4.2 Histogram-Driven Auto Tone (`src/engine/autoTone.ts`)
- **Pure Function**: `computeAutoTone(sourceHistogram: HistogramData, currentEdits: EditSettings): EditSettings`
- **Input Requirement**: MUST analyze the **unmodified source image's luminance histogram** (`sourceHistogram.luma`, 256 bins) — NOT the already-edited histogram — so clicking `Auto` twice produces the exact same deterministic, stable result instead of drifting!
  - Implementation note: `DevelopRenderer` should expose `computeSourceHistogram()` (or cache the source histogram once on `setImage(...)`) so `Auto Tone` always has instant access to the unmodified photo's distribution.
- **Algorithm**:
  1. Compute total pixel count `N = sum(luma[0..255])`. If `N === 0`, return `currentEdits`.
  2. Find luminance percentiles normalized to `[0.0, 1.0]`:
     - `p01` (1st percentile — deep blacks)
     - `p05` (5th percentile — shadow floor)
     - `p50` (50th percentile — median midtone)
     - `p95` (95th percentile — bright highlights)
     - `p99` (99th percentile — specular whites)
  3. Compute target Tone adjustments (clamped safely to aesthetic bounds so Auto Tone never blows out or crushes an image):
     - **Exposure**: Target median midtone `0.48`. `exposure = clamp((0.48 - p50) * 2.2, -1.50, 1.50)` rounded to nearest `0.05`.
     - **Highlights**: If `p95 > 0.78`, recover highlights gently (`-Math.round((p95 - 0.78) * 220)` clamped `[-60, 0]`); if `p95 < 0.65`, lift slightly (`+Math.round((0.65 - p95) * 80)` clamped `[0, 25]`).
     - **Shadows**: If `p05 < 0.16`, open shadows (`+Math.round((0.16 - p05) * 240)` clamped `[0, 55]`); if `p05 > 0.30`, deepen slightly (`-Math.round((p05 - 0.30) * 100)` clamped `[-25, 0]`).
     - **Whites**: Expand headroom if `p99 < 0.94`: `clamp(Math.round((0.94 - p99) * 140), -25, 45)`.
     - **Blacks**: Anchor black point if `p01 > 0.04`: `clamp(-Math.round((p01 - 0.04) * 180), -45, 25)`.
     - **Contrast**: Estimate dynamic spread `spread = p95 - p05`. Target spread `0.72`: `contrast = clamp(Math.round((0.72 - spread) * 65), -20, 35)`.
  4. **Preserve Creative Color**: Keep `temperature`, `tint`, `vibrance`, and `saturation` unchanged from `currentEdits` (matching standard tone-focused Auto behavior, or gently nudging `vibrance` only if untouched—keeping WB/Color untouched is cleaner, predictable, and strictly testable!). Let's strictly preserve `temperature`, `tint`, `vibrance`, `saturation` unchanged and update the 6 Tone sliders (`exposure`, `contrast`, `highlights`, `shadows`, `whites`, `blacks`).
  5. Clamp the returned object via `clampEditSettings`.

### 4.3 Split-Screen Before / After (`Y`)
- Extend `DevelopRenderer.render(edits, showBefore, splitPosition?)`:
  - Existing behavior when `beforeAfterMode === "off"`: `splitPosition` disabled (`< 0`), `showBefore = false` -> renders full edited image.
  - Existing behavior when `beforeAfterMode === "before"` (`\` key): renders full unmodified original + displays `data-testid="before-badge"`.
  - New **Split Mode** (`beforeAfterMode === "split"`, `Y` key or `btn-split-view`):
    - WebGL2 fragment shader takes `uniform float u_splitX;` (`0.0..1.0` when active, `-1.0` when off). For fragment `v_texCoord.x < u_splitX`, outputs unmodified source pixel; for `v_texCoord.x >= u_splitX`, outputs full 7-step edited pixel! (Canvas2D fallback applies the exact same horizontal split at `Math.round(width * splitX)`.)
    - Renders an interactive vertical hairline divider (`data-testid="split-divider"`) overlaid cleanly on the canvas with a center circular drag handle (`↔`) positioned at `splitPosition * 100%` (default `50%`, draggable between `5%` and `95%` via pointer events).
    - Shows subtle `BEFORE` (`data-testid="split-before-label"`) on top-left and `AFTER` (`data-testid="split-after-label"`) on top-right of the canvas.
    - Pressing `\` while in Split mode switches cleanly to full-frame `"before"` mode (keeping AC-8 100% deterministic); pressing `Y` toggles `"split"` <-> `"off"`.

---

## 5. Detailed UI / UX Specification

### 5.1 Develop Left Sidebar Redesign (Pro Darkroom Architecture)
In Develop mode (`activeModule === "develop"`), `LeftPanel` (`width: 248px`, `#242424`) now houses three collapsible pro darkroom accordions plus a compact top photo readout:

1. **Compact Active Photo Strip** (top, ~44px): Filename + `W×H` + Format (replaces verbose sprint-1 cards so Presets/Snapshots/History get full breathing room).
2. **Presets Accordion** (`data-testid="panel-presets"`, expanded by default):
   - Header: `Presets` + **`+` Create Preset** icon button (`data-testid="btn-create-preset"`).
   - Clicking `+` toggles a sleek inline creation form (or clean modal): Name input (`data-testid="preset-name-input"`), Save button (`data-testid="btn-save-preset"`), Cancel button. Captures current photo's `EditSettings`.
   - Grouped list:
     - **User Presets** (shown first when >= 1 user preset exists): each row shows preset name, hover triggers **live canvas preview** (`previewEdits` overlay without mutating history), click applies preset, hover-revealed trash icon (`data-testid="btn-delete-preset-{id}"`) deletes user preset.
     - **DarkKnight Presets** (the 8 built-ins, grouped cleanly or with subtle category tag e.g. `Film`, `B&W`, `Color`): hover previews live on canvas, click applies preset, active matching preset highlighted with `#4c8bf5` left bar. Built-in presets have NO delete button.
3. **Snapshots Accordion** (`data-testid="panel-snapshots"`, expanded by default):
   - Header: `Snapshots` + **`+` Create Snapshot** icon button (`data-testid="btn-create-snapshot"`).
   - Clicking `+` opens inline input (`data-testid="snapshot-name-input"`, pre-filled with a smart timestamp default like `"Snapshot 1"` that the user can type over) + Save (`data-testid="btn-save-snapshot"`).
   - List of saved snapshots for the selected photo: click to apply snapshot (pushes `"Snapshot: <name>"` to History), delete icon (`data-testid="btn-delete-snapshot-{id}"`) removes it.
   - Empty state: subtle `"No snapshots saved"` hint.
4. **History Accordion** (`data-testid="panel-history"`, expanded by default):
   - Header: `History` + compact **Undo** (`data-testid="btn-undo"`) and **Redo** (`data-testid="btn-redo"`) icon buttons with tooltips (`Ctrl+Z` / `Ctrl+Shift+Z`).
   - Scrollable reverse-chronological (newest on top, following standard darkroom convention) OR chronological list — let's use **newest on top** with the active entry clearly marked (`is-active` + `#4c8bf5` accent) and future redo entries above it visibly dimmed (`is-redo-future`, `opacity: 0.45`). Each item has `data-testid="history-item-{index}"` (where `index` is the 0-based chronological index in `entries`, so `history-item-0` is always `"Original"`!).
   - Clicking any row jumps immediately to that history index.

### 5.2 Basic Panel & Develop Toolbar Enhancements
- **Basic Panel Header (`DevelopPanel.tsx`)**:
  - Alongside the `Basic` title (or `Tone` section header), add a sleek **`Auto`** button (`data-testid="btn-auto-tone"`, tooltip `"Auto Tone — balance tone from histogram"`).
  - In the footer next to `Reset All`, add compact **`Copy...`** (`data-testid="btn-copy-settings"`) and **`Paste`** (`data-testid="btn-paste-settings"`, disabled until settings are copied, tooltip shows source photo name & count of copied attributes) buttons!
- **Develop Bottom Stage Toolbar (`DevelopView.tsx`)**:
  - Keep existing `Before / After (\)` button (`data-testid="btn-before-after"`).
  - Add **`Split (Y)`** toggle button (`data-testid="btn-split-view"`).
  - Add Undo / Redo quick state indicator or keep them in History header & shortcuts.

### 5.3 Copy Settings Modal (`data-testid="copy-settings-modal"`)
- Opened via `Ctrl/Cmd+Shift+C` or `btn-copy-settings` (in Develop or Library when a photo is selected).
- Shows source photo filename and checkboxes for all 10 Basic adjustments grouped under **White Balance**, **Tone**, and **Presence** (all 10 checked by default, or only modified sliders easily selectable via quick buttons):
  - Quick buttons: **`Check All`** (`data-testid="copy-check-all"`), **`Check None`** (`data-testid="copy-check-none"`), **`Modified Only`** (`data-testid="copy-check-modified"`).
  - Each checkbox has `data-testid="copy-checkbox-{key}"` and displays the source photo's current formatted value next to the label (e.g., `Exposure (+1.25)`).
  - Footer: `Cancel` (`Escape`) and **`Copy`** (`data-testid="btn-confirm-copy"`, disabled if 0 boxes checked).
  - On confirm: stores `EditClipboard` in store, closes modal, shows toast `"Copied N settings from <fileName>"`.

### 5.4 TopBar & Keyboard Shortcuts Cheat Sheet Modal (`?`)
- Replace the `"MVP"` badge in `TopBar.tsx` with a sleek subtle version pill or remove `"MVP"` now that DarkKnight is growing past MVP, and add a compact **`?` Shortcuts** icon button (`data-testid="btn-shortcuts-help"`, title `"Keyboard Shortcuts (?)"`) in the top-right actions area.
- Pressing **`?`** (i.e. `Shift+/` or `e.key === "?"`) anywhere outside text inputs opens **`data-testid="shortcuts-modal"`**; pressing `Escape` or `?` again closes it.
- Organized in a clean 2-column darkroom grid covering:
  - **Modules & Views**: `G` Grid, `E` Loupe, `D` Develop, `←/→/↑/↓` Navigate
  - **Culling**: `P` Pick, `X` Reject, `U` Unflag, `0–5` Stars, `6–9` Color Labels
  - **Develop & Comparison**: `\` Before/After, `Y` Split-Screen Before/After, `Double-Click` Reset Slider
  - **History & Clipboard**: `Ctrl/Cmd+Z` Undo, `Ctrl/Cmd+Shift+Z` / `Ctrl+Y` Redo, `Ctrl/Cmd+Shift+C` Copy Settings, `Ctrl/Cmd+Shift+V` Paste Settings
  - **General**: `Ctrl/Cmd+Shift+E` Export, `?` Shortcuts Help, `Escape` Close Modal

---

## 6. Keyboard Shortcuts (Sprint 2 Additions)

All Sprint 1 shortcuts remain unchanged. Sprint 2 adds:

| Key | Scope | Action |
| :--- | :--- | :--- |
| `Ctrl/Cmd+Z` | Develop Module (photo selected) | **Undo** last edit step |
| `Ctrl/Cmd+Shift+Z` or `Ctrl+Y` | Develop Module (photo selected) | **Redo** undone edit step |
| `Ctrl/Cmd+Shift+C` | Photo Selected (Library or Develop) | Open **Copy Settings Modal** |
| `Ctrl/Cmd+Shift+V` | Photo Selected & Clipboard Non-Empty | **Paste** copied settings onto active photo |
| `Y` | Develop Module (photo selected) | Toggle **Split-Screen Before / After** |
| `?` | Global (outside text inputs) | Toggle **Keyboard Shortcuts Cheat Sheet Modal** |
| `Escape` | Any Sprint 2 Modal Open | Close Copy Settings Modal or Shortcuts Modal |

> **Modal Guard Rule:** While `copySettingsModalOpen` or `shortcutsModalOpen` (or `exportModalOpen` or `removeModalPhotoId`) is open, single-key darkroom shortcuts are blocked; `Escape` closes the topmost modal.

---

## 7. Required `data-testid` Hooks (Sprint 2 Additions)

*(All Sprint 1 `data-testid`s remain required and unchanged.)*

- **History & Undo/Redo**:
  - `panel-history`, `btn-undo`, `btn-redo`, `history-item-{index}` (0-based chronological index; `history-item-0` = Original)
- **Presets**:
  - `panel-presets`, `btn-create-preset`, `preset-name-input`, `btn-save-preset`, `preset-item-{id}`, `btn-delete-preset-{id}`
- **Snapshots**:
  - `panel-snapshots`, `btn-create-snapshot`, `snapshot-name-input`, `btn-save-snapshot`, `snapshot-item-{id}`, `btn-delete-snapshot-{id}`
- **Copy / Paste Settings**:
  - `btn-copy-settings`, `btn-paste-settings`, `copy-settings-modal`, `copy-checkbox-{key}` (for all 10 `EditSettingKey`s), `copy-check-all`, `copy-check-none`, `copy-check-modified`, `btn-confirm-copy`
- **Auto Tone**:
  - `btn-auto-tone`
- **Split-Screen Before/After**:
  - `btn-split-view`, `split-divider`, `split-before-label`, `split-after-label`
- **Shortcuts Cheat Sheet**:
  - `btn-shortcuts-help`, `shortcuts-modal`, `btn-close-shortcuts`

---

## 8. Acceptance Criteria (AC-2.1 through AC-2.10)

| ID | Category | Acceptance Criterion |
| :--- | :--- | :--- |
| **AC-2.1** | **Rust Presets & Snapshots Persistence** | Rust backend integration tests verify SQLite schema migration creates `presets` and `snapshots` tables, auto-seeds all 8 built-in presets (`isBuiltin: true`), supports `create_preset` / `list_presets` / `delete_preset` (rejecting deletion of built-in presets with error), supports `create_snapshot` / `list_snapshots` / `delete_snapshot`, cascades snapshot deletion when `delete_photo_from_catalog` runs, and serializes all fields in camelCase JSON. |
| **AC-2.2** | **Undo / Redo & Slider Coalescing** | In Develop, making two distinct edits (e.g., setting `exposure` to `+1.50` and then `saturation` to `-80`) appends discrete steps to `panel-history`. Pressing `Ctrl+Z` (or clicking `btn-undo`) reverts `saturation` to `0` while preserving `exposure = +1.50` and updating `develop-canvas`; pressing `Ctrl+Z` again reverts `exposure` to `0`. Pressing `Ctrl+Shift+Z` (or `Ctrl+Y` / `btn-redo`) restores `exposure = +1.50` cleanly. Dragging a slider continuously produces a single coalesced history entry rather than flooding History with dozens of intermediate ticks. |
| **AC-2.3** | **Clickable History Time Travel** | Clicking `history-item-0` ("Original") in `panel-history` immediately restores original zeroed edits on both sliders and `develop-canvas`, dims subsequent redo entries, and persists via `update_photo_edits`. Clicking a later history entry jumps forward cleanly; making a new edit after jumping back truncates the old redo branch. |
| **AC-2.4** | **Built-In Presets & Live Hover Preview** | `panel-presets` renders all 8 built-in DarkKnight presets (including `preset-item-builtin-trix-mono` and `preset-item-builtin-golden-hour`) with no delete buttons on built-ins. Hovering `preset-item-builtin-trix-mono` immediately previews grayscale on `develop-canvas` WITHOUT changing the saved edit state or pushing a history step; moving the mouse away restores the original colored canvas. Clicking `preset-item-builtin-trix-mono` applies `saturation = -100`, updates sliders & canvas, and appends a `"Preset: Tri-X Monochrome"` step to History. |
| **AC-2.5** | **Custom User Presets CRUD & Reload Persistence** | Clicking `btn-create-preset`, entering `"My Moody Look"` in `preset-name-input`, and clicking `btn-save-preset` creates a new user preset capturing the active photo's edits. It appears in `panel-presets`, persists across `page.reload()`, can be applied to another photo to reproduce the exact edits, and can be deleted via `btn-delete-preset-{id}` (persisting deletion across reload). |
| **AC-2.6** | **Per-Photo Snapshots CRUD & Reload Persistence** | Clicking `btn-create-snapshot`, entering `"Warm Cut"` in `snapshot-name-input`, and clicking `btn-save-snapshot` saves the current edits for the active photo. After further modifying or resetting sliders, clicking the saved snapshot restores `"Warm Cut"`'s exact `EditSettings` and pushes a history entry. Snapshots are scoped per photo, persist across `page.reload()`, and can be deleted cleanly via `btn-delete-snapshot-{id}`. |
| **AC-2.7** | **Copy & Paste Develop Settings** | Pressing `Ctrl+Shift+C` (or clicking `btn-copy-settings`) opens `copy-settings-modal` with all 10 checkboxes. Unchecking `saturation` (`copy-checkbox-saturation`), keeping `exposure` & `temperature` checked, and clicking `btn-confirm-copy` closes the modal. Switching to a second unedited photo and pressing `Ctrl+Shift+V` (or clicking `btn-paste-settings`) applies ONLY the checked settings (`exposure` & `temperature`), leaves `saturation` at `0`, pushes `"Paste Settings"` to History, and updates `develop-canvas`. |
| **AC-2.8** | **Histogram-Driven Auto Tone** | Clicking `btn-auto-tone` computes deterministic Tone adjustments from the unmodified source histogram (verified in both Vitest unit tests on synthetic dark/bright/low-contrast histograms and Playwright E2E), updates at least one Tone slider (`exposure`, `contrast`, `highlights`, `shadows`, `whites`, or `blacks`), preserves `temperature`/`tint`/`vibrance`/`saturation`, logs `"Auto Tone"` in History (undoable with `Ctrl+Z`), and clicking `btn-auto-tone` a second time produces the exact same idempotent values. |
| **AC-2.9** | **Split-Screen Before / After (`Y`)** | After applying a stark edit (e.g., `Tri-X Monochrome` preset with `saturation = -100`), pressing `Y` (or clicking `btn-split-view`) displays `split-divider`, `split-before-label`, and `split-after-label`. Pixel sampling on `develop-canvas` verifies the left half (`x = 20%`) renders original color pixels while the right half (`x = 80%`) renders edited grayscale pixels. Dragging `split-divider` shifts the split boundary dynamically. Pressing `Y` again exits Split mode; Sprint 1 `\` full-frame Before/After continues passing untouched. |
| **AC-2.10** | **Keyboard Shortcuts Cheat Sheet (`?`) & Zero Regressions** | Pressing `?` (or clicking `btn-shortcuts-help`) opens `shortcuts-modal` displaying categorized Sprint 1 & Sprint 2 shortcuts; pressing `Escape` closes it. Zero console/page errors across the entire app, and all 11 Sprint 1 Playwright E2E tests (`AC-1` through `AC-12`) continue passing 100%. |
