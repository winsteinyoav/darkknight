# Deepening Sprint D6 Specification (`v0.16.0`) — Multi-Photo Batch Develop Sync, Pro RGB Parade Scopes & Modularity Wave 5 (`ARCH-030`–`ARCH-033`)

**Sprint Type:** **Full-Time Pro Colorist Scopes, Multi-Photo Sync & Modularity Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Spec Ready — Runs Immediately After Deepening Sprint D5 (`v0.15.0`)  
**Architect Tasks Closed:** `ARCH-030` (Modularity Wave 5: `pipeline_hdr16.rs`, `browserIdbCache.ts`, `ExportWatermarkSection.tsx`, `MaskLayerList.tsx`), `ARCH-031` (Atomic SQLite & Frontend Multi-Photo Batch Develop Sync `Ctrl+Shift+S`), `ARCH-032` (Pro Scopes: RGB Overlay / RGB Parade / Luminance + Zero-Re-Render Under-Cursor `R% G% B%` / `L*` Readout), `ARCH-033` (Sync & Scopes Verification Suite)  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Quality & Full Regression Gate  
**Quality Gate:** Rust Atomic Batch Sync & HDR16 Tests + Vitest (`syncScopes.test.tsx` + 0 stderr) + Playwright E2E (`AC-D6.1` through `AC-D6.8`) *(100% zero-regression across all 91 Sprint 1–D5 E2E tests & perf records)*

---

## 1. Sprint Goal & Photographer Value

Real commercial shoots rarely edit one frame in isolation—photographers grade one hero shot under a given lighting setup, inspect its channel balance on professional scopes, and **Sync** those exact adjustments across the entire 20-shot sequence in one click. Deepening Sprint D6 (`v0.16.0`) delivers that iconic pro darkroom studio workflow alongside Modularity Wave 5:

1. **Multi-Photo Batch Develop Sync (`Ctrl/Cmd+Shift+S`, `ARCH-031`)**: Multi-select 2–500 photos in Grid or Filmstrip, press `Ctrl/Cmd+Shift+S` (or click **`Sync...`**), pick the exact adjustment groups to synchronize (Basic, Tone Curve, Point Curves, HSL, Effects, Color Grading, Detail/Grain, Noise Reduction, Lens Corrections, Calibration, Crop, Spots, Masks), and commit all target photos atomically in a single SQLite `BEGIN IMMEDIATE ... COMMIT` transaction (`< 20 ms` / 100 photos!) with full per-photo Undo History!
2. **Pro Colorist Scopes (`RGB Overlay` / `RGB Parade` / `Luminance`) & Live Under-Cursor `R% G% B% / L*` (`ARCH-032`)**: Switch the Histogram panel cleanly between **RGB Overlay**, **RGB Parade** (side-by-side Red | Green | Blue channel columns for instant color-cast spotting), and **Luminance**—and hover anywhere on `develop-canvas` to read live `R% G% B%` & perceptual `L*` values beneath the cursor with **ZERO extra GPU `readPixels` calls** and **ZERO React tree re-renders**!
3. **Modularity Wave 5 (`ARCH-030`)**: Decompose the final four `> 650 LOC` production modules cleanly below target ceilings (`pipeline.rs` → `pipeline_hdr16.rs`, `browserCr3Import.ts` → `browserIdbCache.ts`, `BatchExportModal.tsx` → `ExportWatermarkSection.tsx`, `MasksPanel.tsx` → `MaskLayerList.tsx`) with 100% preserved exports and `data-testid`s.

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d6-rust-batch-sync-pipeline16` | **Rust Dev** | `ARCH-031` *(Rust)* + `ARCH-030` *(Rust)* | `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` *(version `0.16.0`)*<br>`src-tauri/src/imaging/pipeline_hdr16.rs` *(new, `< 320 LOC` — extracted 16-bit HDR export pipeline)*<br>`src-tauri/src/imaging/{mod.rs, pipeline.rs, export.rs}` *(`pipeline.rs` drops **`< 420 LOC`**)*<br>`src-tauri/src/models/catalog.rs` *(add `BatchEditUpdateItem`, `BatchSyncEditsResult`)*<br>`src-tauri/src/db/photos.rs` *(add atomic `update_photo_edits_batch` single SQLite tx)*<br>`src-tauri/src/commands/{mod.rs, develop.rs}` + `src-tauri/src/lib.rs` *(register IPC Command **#35 `sync_photo_edits_batch`**)*<br>`src-tauri/tests/backend_integration_tests.rs` |
| **Branch B**<br>`deep/d6-scopes-cursor-idb-modular` | **Frontend Dev 1** | `ARCH-032` + `ARCH-030` *(IDB)* | `package.json` *(version `0.16.0`)*<br>`src/store/histogramChannel.ts` *(add zero-re-render `cursorRgb` external store channel: `publishCursorRgb` + `useCursorRgb`)*<br>`src/engine/webglRenderer.ts` *(add `sampleRenderedPixelAtUv(u, v)` reading cached `160×120` FBO buffer — 0 extra GPU readbacks!)*<br>`src/components/DevelopView.tsx` *(wire `pointermove`/`pointerleave` → `publishCursorRgb`)*<br>`src/components/Histogram.tsx` *(3-mode Scope Switcher: `Overlay` / `Parade` / `Luminance` + live `cursor-rgb-readout` pill)*<br>`src/services/backend/browserIdbCache.ts` *(new, `< 350 LOC` — extracted IndexedDB LRU storage engine)*<br>`src/services/backend/browserCr3Import.ts` *(shrunk `861 → < 450 LOC`, 100% exports preserved)*<br>`src/styles/sprint16-scopes.css` *(new)* |
| **Branch C**<br>`deep/d6-batch-sync-ui-panel-modular` | **Frontend Dev 2** | `ARCH-031` *(Frontend)* + `ARCH-030` *(UI)* + `ARCH-033` | **ZERO overlap with Branch A or Branch B!**<br>`src/types/ipc.ts` *(add `BatchEditUpdateItem`, `BatchSyncEditsResult`)*<br>`src/services/backend/{types.ts, browserCatalog.ts, tauriClient.ts}` *(add `syncPhotoEditsBatch`)*<br>`src/store/{UiContext.tsx, DevelopContext.tsx, developWorkflowActions.ts}` *(`copyModalMode: "copy" \| "sync"`, `openSyncSettingsModal`, `syncSettingsToSelectedPhotos`)*<br>`src/components/CopySettingsModal.tsx` *(dual `"copy"` / `"sync"` mode + target count badge + `btn-confirm-sync-settings`)*<br>`src/components/{DevelopPanel.tsx, Filmstrip.tsx, KeyboardShortcuts.ts, ShortcutsModal.tsx}` *(`btn-sync-settings`, `Ctrl/Cmd+Shift+S`)*<br>`src/components/ExportWatermarkSection.tsx` *(new, `< 280 LOC`)* + `src/components/BatchExportModal.tsx` *(`786 → < 500 LOC`)*<br>`src/components/MaskLayerList.tsx` *(new, `< 280 LOC`)* + `src/components/MasksPanel.tsx` *(`768 → < 500 LOC`)*<br>`src/components/__tests__/syncScopes.test.tsx` *(new)* |

### Post-Merge Integration Wiring (Tiny ~4-Line Step After Merging A + B + C)
1. Import `src/styles/sprint16-scopes.css` in `src/main.tsx`.
2. Confirm `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json` all report `"0.16.0"`.
3. Run `npx tsc --noEmit`, `npm test` (0 stderr warnings), `npm run bench`, `npm run build`, and full Playwright E2E suite (all 91 Sprint 1–D5 tests + new D6 tests).

---

## 3. Frozen Data Contract & Engineering Specifications

### 3.1 IPC Command #35: `sync_photo_edits_batch` (`ARCH-031`)

```ts
export interface BatchEditUpdateItem {
  photoId: string;
  edits: EditSettings;
}

export interface BatchSyncEditsResult {
  updatedCount: number;
  photos: PhotoRecord[];
}
```

| # | Command Name | Rust Parameters | JS `invoke` Payload Keys | Return Type (`T`) | Behavior |
| :- | :--- | :--- | :--- | :--- | :--- |
| 35 | `sync_photo_edits_batch` | `items: Vec<BatchEditUpdateItem>` | `{ items: BatchEditUpdateItem[] }` | `BatchSyncEditsResult` | Clamps every `item.edits` cleanly, updates all matching `photo_id` rows inside a **single atomic `BEGIN IMMEDIATE ... COMMIT` SQLite transaction** (`< 20 ms` for 100 photos), returns updated `PhotoRecord[]` and `updatedCount`. Unknown photo IDs are skipped safely without aborting valid updates (or error if `items` is empty). |

### 3.2 Pro Scopes & Zero-Readback Under-Cursor `R% G% B% / L*` (`ARCH-032` — Branch B)

```ts
export type ScopeMode = "overlay" | "parade" | "luma";

export interface CursorRgbSample {
  rPct: number;   // 0.0..100.0 (1 decimal or integer %)
  gPct: number;   // 0.0..100.0
  bPct: number;   // 0.0..100.0
  lStar: number;  // CIE L* 0..100 computed from sRGB -> linear Y -> 116 * f(Y) - 16
}
```

1. **Three Scope Modes in `Histogram.tsx`** (reusing existing `160×120` `HistogramData` bins — **0 extra GPU readbacks!**):
   - **`overlay`** (default, preserving 100% of Sprint 1–D5 tests!): Classic overlapping translucent R/G/B + Luminance histogram.
   - **`parade`**: Splits the HiDPI canvas into **3 clean side-by-side vertical panels** (`Red | Green | Blue`, separated by subtle `#3a3a3a` hairlines) plotting each channel's 256-bin distribution independently in crisp `#e04848`, `#4cb866`, and `#4a89dc` so colorists spot cast imbalances instantly!
   - **`luma`**: Plots pure Rec.709 Luminance distribution with crisp `#e0e0e0` silhouette + 4-stop tonal zone dividers.
   - Direct 5-zone Histogram scrubbing continues working seamlessly across all 3 modes!
2. **Live Under-Cursor `R% G% B% / L*` Readout (`cursor-rgb-readout`)**:
   - In `DevelopRenderer`, retain the already-copied `160×120` `histReadbackBuffer` (`Uint8Array`) from the latest Histogram FBO render (and mirror in Canvas2D fallback) — sampling pixel `(u, v)` is a pure O(1) typed-array lookup (`0.001 ms`, **zero** `gl.readPixels`!).
   - Convert `(r, g, b)` `[0..255]` → `rPct/gPct/bPct = Math.round((c / 255) * 100)` and CIE `L*`:
     `Y = 0.2126*srgbToLin(r) + 0.7152*srgbToLin(g) + 0.0722*srgbToLin(b)`
     `lStar = Math.round(Y > 0.008856 ? 116 * Math.cbrt(Y) - 16 : 903.3 * Y)`.
   - Published exclusively through `histogramChannel.ts` (`useCursorRgb()`) so moving the mouse at 120 Hz across `develop-canvas` causes **0 re-renders** in `DevelopView`, `DevelopPanel`, `Filmstrip`, or `TopBar`!

### 3.3 Multi-Photo Batch Develop Sync UX (`ARCH-031` — Branch C)
- **Trigger Points**:
  - Keyboard shortcut **`Ctrl/Cmd+Shift+S`** (when `selectedPhotoIds.length >= 2` in Library or Develop; if `< 2` photos selected, shows gentle non-blocking hint toast `"Select 2 or more photos to Sync Settings"`!).
  - **`Sync...`** button (`data-testid="btn-sync-settings"`) in `DevelopPanel.tsx` footer (next to `Copy...` / `Paste`) AND in `Filmstrip.tsx` header when `selectedPhotoIds.length >= 2` (disabled with clear tooltip `"Select 2+ photos to sync"` when `< 2` selected).
- **Modal Behavior (`CopySettingsModal.tsx`, `mode = "sync"`)**:
  - Uses the exact same full Sprint 1–8 adjustment checklist (Basic 10 sliders + Tone Curve, Point Curves, HSL, Effects, Color Grading, Detail/Grain, Noise Reduction, Lens Corrections, Calibration, Crop & Transform, Spots, Masks) with `Check All`, `Check None`, and `Modified Only`.
  - Displays header `"Sync Develop Settings"` and target count pill `data-testid="sync-target-count"` (e.g., `"Syncing from <fileName> to M other selected photos"`).
  - Clicking **`Sync`** (`data-testid="btn-confirm-sync-settings"`):
    1. Builds patched `EditSettings` for every other photo in `selectedPhotoIds` (deep-cloning `masks` and `spots` with fresh UUIDs so synced photos never alias each other's mask/spot IDs!).
    2. Persists all target photos in **one single `syncPhotoEditsBatch` call**.
    3. Pushes an undoable `"Sync Settings"` History step onto each target photo so any target photo can individually `Ctrl+Z`!
    4. Updates Library/Filmstrip edited badges immediately and shows confirmation toast (`"Synced N settings to M photos"`).

---

## 4. Required `data-testid` Hooks (D6 Additions)

*(All Sprint 1–10 & D1–D5 `data-testid`s MUST remain 100% intact.)*
- **Pro Scopes & Cursor Readout (Branch B)**:
  - `btn-scope-overlay`, `btn-scope-parade`, `btn-scope-luma`
  - `data-scope-mode="overlay" | "parade" | "luma"` attribute on `develop-histogram`
  - `cursor-rgb-readout` (below Histogram displaying live `R% G% B% · L*` or `—`)
- **Multi-Photo Batch Develop Sync (Branch C)**:
  - `btn-sync-settings` (in `DevelopPanel.tsx` footer)
  - `sync-target-count` (inside `copy-settings-modal` when in sync mode)
  - `btn-confirm-sync-settings` (primary confirm button when in sync mode)

---

## 5. Acceptance Criteria (`AC-D6.1` through `AC-D6.8`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D6.1** | **A** | **Rust `pipeline_hdr16.rs` Split & `sync_photo_edits_batch`** | `src-tauri/src/imaging/pipeline_hdr16.rs` (`< 320 LOC`) cleanly extracts the 16-bit HDR export pipeline so `pipeline.rs` drops `< 420 LOC`. IPC Command **#35 `sync_photo_edits_batch`** updates 100 catalog photos atomically inside one SQLite `BEGIN IMMEDIATE ... COMMIT` transaction in **`< 20 ms`**, clamps all edit values, and passes Rust integration tests! |
| **AC-D6.2** | **B** | **Pro Scopes (`Overlay` / `Parade` / `Luminance`)** | Clicking `btn-scope-parade` sets `data-scope-mode="parade"` on `develop-histogram` and renders 3 distinct R, G, B channel regions on canvas; clicking `btn-scope-luma` sets `data-scope-mode="luma"` rendering luminance; clicking `btn-scope-overlay` restores `"overlay"` — all with **0 extra GPU `readPixels` calls** and preserved 5-zone drag scrubbing! |
| **AC-D6.3** | **B** | **Live Under-Cursor `R% G% B% / L*` Readout** | Hovering/moving pointer over `develop-canvas` updates `cursor-rgb-readout` live with numeric `R%`, `G%`, `B%`, and `L*` values matching the hovered region (and resets cleanly to `—` on `pointerleave`), causing **0** React tree re-renders in `DevelopView`, `DevelopPanel`, `Filmstrip`, or `TopBar`! |
| **AC-D6.4** | **B** | **Modularity Wave 5 IDB (`browserIdbCache.ts`)** | `src/services/backend/browserIdbCache.ts` (`< 350 LOC`) extracts the IndexedDB LRU engine so `browserCr3Import.ts` drops **`< 450 LOC`**, preserving 100% exports and lazy 8-slot RAM LRU behavior. |
| **AC-D6.5** | **C** | **Multi-Photo Batch Develop Sync (`Ctrl+Shift+S`)** | After editing Photo 1 (e.g., `exposure = +1.40`, `saturation = -50`, `highlights = -35`) and multi-selecting Photos 1, 2, and 3 (`Shift+Click` / `Ctrl+Click`), clicking `btn-sync-settings` (or pressing `Ctrl+Shift+S`) opens `copy-settings-modal` in Sync mode displaying `sync-target-count` (`2` target photos) and `btn-confirm-sync-settings`. Confirming applies the checked settings to Photos 2 and 3 in one `syncPhotoEditsBatch` call, persists across `page.reload()`, shows edited badges on Photos 2 & 3, and supports individual `Ctrl+Z` undo on Photo 2! |
| **AC-D6.6** | **C** | **Modularity Wave 5 UI (`ExportWatermarkSection` & `MaskLayerList`)** | `ExportWatermarkSection.tsx` (`< 280 LOC`) shrinks `BatchExportModal.tsx` to **`< 500 LOC`**, and `MaskLayerList.tsx` (`< 280 LOC`) shrinks `MasksPanel.tsx` to **`< 500 LOC`**, preserving 100% of existing Sprint 5/6/D4 `data-testid`s! |
| **AC-D6.7** | **C** | **Unit Tests (`syncScopes.test.tsx`) & Zero-Stderr Hygiene** | `src/components/__tests__/syncScopes.test.tsx` passes 100% covering Batch Sync deep-cloning, selective group sync, `cursorRgb` CIE `L*` conversion, and scope mode switching; `npm test` remains **0 stderr warnings**. |
| **AC-D6.8** | **All** | **Full Zero-Regression Gate (`v0.16.0`)** | `package.json`, `Cargo.toml`, `Cargo.lock`, and `tauri.conf.json` all synced to `0.16.0`; `npx tsc --noEmit` (0 errors), 100% Vitest + quality + perf + resilience suites green (0 stderr), Vite build green, and **100% pass across all Sprint 1–10 + D1–D6 Playwright E2E tests** with 0 console/page errors! |
