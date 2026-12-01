# Sprint 04 Specification — Studio & RAW Workflow (RAW Engine, Virtual Copies, Collections, Compare View, Batch Export & Color Grading)

**Sprint Status:** Spec Ready — Pipelined 3-Branch Execution  
**Depends On:** Sprint 01, Sprint 02 & Sprint 03 (`v0.3.0`) on `main`  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Automation  
**QA Verification:** Rust unit/integration tests + Frontend Vitest/TSC + Playwright E2E against `AC-4.1` through `AC-4.10` *(plus Sprint 1–3 regression suite)*

---

## 1. Sprint Goal & Photographer Value

Sprint 4 upgrades DarkKnight into a **studio-ready production darkroom** capable of real camera RAW shoots, structured project organization, side-by-side burst culling, multi-photo client delivery, and cinematic finishing:

1. **Native Camera RAW Support (Pure-Rust)**: Ingest, preview, edit, and export real camera RAW files (`.dng`, `.cr2`, `.nef`, `.arw`, `.raf`, `.orf`, `.rw2`) directly in Rust with zero external C/C++ runtime dependencies.
2. **Non-Destructive Virtual Copies (`Ctrl/Cmd+'`)**: Create lightweight Virtual Copies of any photo to explore Color vs. B&W or 3:2 vs. 1:1 crops side-by-side without duplicating a single byte on disk.
3. **Collections & Multi-Select**: Organize shoots into named **Collections** from the Library Left Sidebar, and multi-select bursts (`Shift+Click`, `Ctrl/Cmd+Click`, `Ctrl/Cmd+A`) across Grid and Filmstrip.
4. **Side-by-Side Compare View (`C`)**: Lock a hero **Select** frame on the left while cycling **Candidate** shots on the right with Arrow keys and instant Pick/Reject/Star culling.
5. **Batch Export Studio**: Export one or dozens of selected photos at once with output naming templates (`{original}_edited`, `{date}_{seq}`), longest-edge resizing (`Original`, `3840px`, `2048px`, `1920px`, `1080px`, custom), format selection (`JPEG`, `PNG`, `WebP`), and live progress tracking.
6. **Color Grading (Split Toning) & Detail/Grain**: Sculpt cinematic shadow/highlight color casts (`Split Toning` Highlights Hue/Sat, Shadows Hue/Sat, Balance) plus tactile `Sharpness` and `Film Grain`—matched between WebGL2 preview and Rust export.

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- |
| **Branch A**<br>`feat/s4-raw-batch-rust` | **Rust Dev** | `src-tauri/Cargo.toml` *(adds `rawloader`)*<br>`src-tauri/src/raw.rs` *(new — pure-Rust RAW decoder & demosaicer)*<br>`src-tauri/src/models.rs`<br>`src-tauri/src/db.rs` *(Virtual Copy schema migration + Collections tables)*<br>`src-tauri/src/imaging.rs` *(RAW hook + Split Toning/Sharpness/Grain + Resize/WebP + Batch Export)*<br>`src-tauri/src/commands.rs`, `src-tauri/src/lib.rs`<br>`src-tauri/tests/backend_integration_tests.rs` |
| **Branch B**<br>`feat/s4-library-studio` | **Frontend Dev 1** | `src/types/darkknight.ts` *(adds ALL Sprint 4 types verbatim per Section 3)*<br>`src/services/backend.ts` *(wires all 7 new commands in Tauri & Browser fallback)*<br>`src/store/useDarkKnightStore.tsx` *(Multi-Select, Compare View, Collections, Virtual Copies)*<br>`src/components/LeftPanel.tsx` *(Collections + Folder Tree)*<br>`src/components/LibraryGrid.tsx`, `src/components/Filmstrip.tsx`, `src/components/InspectorPanel.tsx`, `src/components/FilterBar.tsx`<br>`src/components/CompareView.tsx` *(new)*<br>`src/components/KeyboardShortcuts.ts`<br>`src/styles/libraryStudio.css` *(new)* |
| **Branch C**<br>`feat/s4-batch-export-polish` | **Frontend Dev 2** | **100% new isolated files — zero edits to existing Sprint 1–3 files!**<br>`src/types/studioExport.ts` *(new — standalone types matching Section 3 verbatim)*<br>`src/engine/colorGradingMath.ts` *(new — Split Toning, Sharpness, Film Grain math + Export Filename Template formatter + GLSL snippet)*<br>`src/components/BatchExportModal.tsx` *(new — unified single & batch export modal preserving Sprint 1 `AC-11` `data-testid`s)*<br>`src/components/ColorGradingPanel.tsx` *(new — Split Toning + Detail/Grain Develop accordion)*<br>`src/styles/batchExportGrading.css` *(new)*<br>`src/engine/__tests__/colorGradingMath.test.ts` *(new)* |

### Post-Merge Integration Wiring (Small ~20-Line Step After Merging A + B + C)
1. Import `libraryStudio.css` and `batchExportGrading.css` in `src/main.tsx`.
2. Mount `<CompareView />` in `src/App.tsx` when `activeModule === "library" && libraryView === "compare"`, and replace `<ExportModal />` with `<BatchExportModal />` in `src/App.tsx`.
3. Mount `<ColorGradingPanel />` inside `src/components/DevelopPanel.tsx` and hook its 7 uniforms (`splitHighlightHue`, `splitHighlightSat`, `splitShadowHue`, `splitShadowSat`, `splitBalance`, `sharpness`, `grainAmount`) into `src/engine/webglRenderer.ts` and `src/engine/colorPipeline.ts`.
4. Add `C`, `Ctrl/Cmd+'`, and `Ctrl/Cmd+A` to `ShortcutsModal.tsx`.

---

## 3. Frozen Shared Data Model & IPC Contract (Sprint 4 Additions)

> **Contract Rule:** Every Rust struct derives `#[derive(Debug, Clone, Serialize, Deserialize)]` with `#[serde(rename_all = "camelCase")]`. All new fields on `PhotoRecord` and `EditSettings` MUST use `#[serde(default)]` for seamless backward compatibility.

### 3.1 Extended `PhotoRecord` & `EditSettings`

```ts
// Added to PhotoRecord (all optional/defaulted for legacy rows):
export interface PhotoRecord {
  // ...all Sprint 1 fields unchanged...
  isVirtualCopy: boolean;        // default false
  parentPhotoId: string | null;  // null for masters; master PhotoRecord.id for virtual copies
  copyName: string | null;       // null for masters; e.g., "Copy 1", "B&W Print"
}

// Added to EditSettings (all #[serde(default)] = 0.0):
export interface EditSettings {
  // ...all Sprint 1 + Sprint 3 fields unchanged...
  splitHighlightHue: number;     // 0.0..360.0 degrees, default 0
  splitHighlightSat: number;     // 0.0..100.0, default 0
  splitShadowHue: number;        // 0.0..360.0 degrees, default 0
  splitShadowSat: number;        // 0.0..100.0, default 0
  splitBalance: number;          // -100.0..100.0, default 0
  sharpness: number;             // 0.0..100.0, default 0
  grainAmount: number;           // 0.0..100.0, default 0
}

// Extended ListPhotosFilter:
export interface ListPhotosFilter {
  minRating?: number | null;
  flag?: Flag | "all" | null;
  colorLabel?: ColorLabel | "all" | null;
  searchQuery?: string | null;
  folderPath?: string | null;
  collectionId?: string | null;  // NEW: filter photos belonging to a collection
}

export type LibraryView = "grid" | "loupe" | "compare";
```

### 3.2 New Collections & Batch Export Types

```ts
export interface CollectionRecord {
  id: string;            // UUID v4
  name: string;          // Non-empty trimmed name (max 64 chars)
  photoCount: number;    // Computed count of photos in collection
  createdAt: string;     // ISO-8601 UTC timestamp
}

export interface CreateCollectionInput {
  name: string;
}

export interface CollectionPhotosInput {
  collectionId: string;
  photoIds: string[];
}

export type ExportFormat = "jpeg" | "png" | "webp";

export interface BatchExportOptions {
  photoIds: string[];            // Non-empty list of photo IDs to export
  outputDir: string;             // Target output directory path (or label in Browser fallback)
  format: ExportFormat;          // "jpeg" | "png" | "webp"
  quality: number;               // 1..=100 (used for JPEG & WebP)
  maxEdge: number | null;        // null = full original resolution; else max longest edge px (e.g. 2048)
  namingTemplate: string;        // Supports {original}, {date}, {seq} (default "{original}_edited")
}

export interface BatchExportItemResult {
  photoId: string;
  fileName: string;
  outputPath: string;
  width: number;
  height: number;
  fileSize: number;
  success: boolean;
  error: string | null;
}

export interface BatchExportResult {
  totalCount: number;
  succeededCount: number;
  failedCount: number;
  outputDir: string;
  items: BatchExportItemResult[];
}
```

### 3.3 SQLite Schema Migrations (`src-tauri/src/db.rs`)

> **CRITICAL MIGRATION NOTE (Virtual Copies & `UNIQUE(file_path)`):**  
> Sprint 1 created `photos` with `file_path TEXT NOT NULL UNIQUE`. Because Virtual Copies share the exact same `file_path` on disk as their master photo, `CatalogDb::open` MUST run an idempotent migration checking `PRAGMA table_info(photos)`:
> 1. If `is_virtual_copy` column does not exist, migrate `photos` inside a transaction (`CREATE TABLE photos_v4 (...)` WITHOUT inline `UNIQUE` on `file_path`, `INSERT INTO photos_v4 SELECT ..., 0, NULL, NULL FROM photos`, `DROP TABLE photos`, `ALTER TABLE photos_v4 RENAME TO photos`) — temporarily disabling `foreign_keys` around the swap or preserving `snapshots` cleanly!
> 2. Create a **partial unique index** so master photos remain strictly deduplicated on `import_folder` while Virtual Copies can freely share `file_path`:
>    `CREATE UNIQUE INDEX IF NOT EXISTS idx_photos_master_file_path ON photos(file_path) WHERE is_virtual_copy = 0;`
> 3. Create Collections tables:
>    ```sql
>    CREATE TABLE IF NOT EXISTS collections (
>        id TEXT PRIMARY KEY NOT NULL,
>        name TEXT NOT NULL,
>        created_at TEXT NOT NULL
>    );
>    CREATE TABLE IF NOT EXISTS collection_photos (
>        collection_id TEXT NOT NULL,
>        photo_id TEXT NOT NULL,
>        added_at TEXT NOT NULL,
>        PRIMARY KEY (collection_id, photo_id),
>        FOREIGN KEY (collection_id) REFERENCES collections(id) ON DELETE CASCADE,
>        FOREIGN KEY (photo_id) REFERENCES photos(id) ON DELETE CASCADE
>    );
>    ```

### 3.4 New Tauri IPC Commands (Commands #16 – #22)

All 7 new commands MUST be registered in `src-tauri/src/lib.rs`, use `spawn_blocking`, and return `Result<T, String>`.

| # | Command Name | Rust Parameters | JS `invoke` Payload Keys | Return Type (`T`) | Behavior |
| :- | :--- | :--- | :--- | :--- | :--- |
| 16 | `create_virtual_copy` | `photo_id: String, copy_name: Option<String>` | `{ photoId: string, copyName?: string \| null }` | `PhotoRecord` | Clones the source photo's metadata, EXIF, and current `EditSettings` into a new `PhotoRecord` with a fresh UUID, `isVirtualCopy = true`, `parentPhotoId = masterId` (resolving root master if copying a copy), and auto-incremented `copyName` (`"Copy 1"`, `"Copy 2"`, ...) if omitted. Zero disk file duplication! |
| 17 | `export_batch` | `options: BatchExportOptions` | `{ options: BatchExportOptions }` | `BatchExportResult` | Iterates `options.photoIds`, decodes full-res image (including RAW), applies complete EditSettings pipeline, resizes longest edge to `options.maxEdge` if set (Lanczos3 / Triangle, never upscaling beyond natural size), formats filename via `options.namingTemplate` (`{original}`, `{date}`, `{seq}` zero-padded 3-digit `001`), encodes JPEG/PNG/WebP atomically into `options.outputDir` (refusing to overwrite source files), and returns per-item & summary counts. |
| 18 | `list_collections` | *(none)* | `{}` | `CollectionRecord[]` | Returns all collections with accurate `photoCount`, ordered by `name ASC`. |
| 19 | `create_collection` | `input: CreateCollectionInput` | `{ input: CreateCollectionInput }` | `CollectionRecord` | Validates non-empty trimmed `name`, inserts with UUID v4, returns `CollectionRecord` (`photoCount: 0`). |
| 20 | `delete_collection` | `collection_id: String` | `{ collectionId: string }` | `bool` | Deletes collection (cascading `collection_photos` memberships only — NEVER deletes photos!). Returns `true` if deleted. |
| 21 | `add_to_collection` | `input: CollectionPhotosInput` | `{ input: CollectionPhotosInput }` | `CollectionRecord` | Inserts `(collection_id, photo_id)` pairs via `INSERT OR IGNORE` and returns updated `CollectionRecord` with refreshed `photoCount`. |
| 22 | `remove_from_collection` | `input: CollectionPhotosInput` | `{ input: CollectionPhotosInput }` | `CollectionRecord` | Deletes `(collection_id, photo_id)` pairs and returns updated `CollectionRecord`. |

---

## 4. Technical Specifications (RAW Engine & Color Grading Math)

### 4.1 Pure-Rust Native RAW Decoding (`src-tauri/src/raw.rs` — Branch A)
- Add `rawloader = "0.37"` to `src-tauri/Cargo.toml` (pure Rust, zero C compiler/LibRaw dependency, Rust 1.85 compatible).
- Supported RAW extensions in `import_folder` & `imaging.rs`: `.dng`, `.cr2`, `.nef`, `.arw`, `.raf`, `.orf`, `.rw2`.
- Decoding pipeline (`decode_raw_image(path: &Path) -> Result<DynamicImage, String>`):
  1. Decode raw CFA sensor buffer via `rawloader::decode_file(path)`.
  2. Normalize raw 12/14/16-bit integer samples using `blacklevels` and `whitelevels` into linear `[0.0, 1.0]`, applying `wb_coeffs` (normalized to green channel = `1.0`).
  3. Perform fast 3×3 bilinear Bayer demosaicing using the image's `cfa` pattern (`RGGB`/`BGGR`/`GRBG`/`GBRG`) to produce linear RGB pixels.
  4. Apply sRGB transfer curve (`c <= 0.0031308 ? 12.92*c : 1.055*pow(c, 1/2.4) - 0.055`) and pack into `DynamicImage::ImageRgb8` for cached thumbnails (400px), Develop previews (2048px), and full-res export.
  5. Keep `format` in `PhotoRecord` as the lowercase RAW extension (e.g., `"dng"`, `"cr2"`, `"nef"`, `"arw"`) so the UI can display a crisp `RAW` / `DNG` badge!

### 4.2 Color Grading (Split Toning), Sharpness & Film Grain Math (WebGL2 & Rust Parity)
Applied after Stage F (Post-Crop Vignette) and before Stage G (display-only Clipping):
1. **Split Toning / Color Grading** (skip if `splitHighlightSat == 0 && splitShadowSat == 0`):
   - Compute luminance `lum = 0.2126*r + 0.7152*g + 0.722*b` (`0.0722*b`).
   - Compute balance pivot `pivot = 0.5 - (splitBalance / 100.0) * 0.35` (`[0.15, 0.85]`).
   - `shadowWeight = smoothstep(pivot + 0.25, max(0.0, pivot - 0.25), lum)` (1 in shadows, 0 in highlights)
   - `highlightWeight = 1.0 - shadowWeight`
   - Convert `(splitShadowHue, 1.0, 0.5)` -> `shadowTintRgb` and `(splitHighlightHue, 1.0, 0.5)` -> `highlightTintRgb`.
   - Blend softly using overlay/soft-tint mix:
     - `rgb = mix(rgb, rgb * (0.65 + 0.70 * shadowTintRgb), (splitShadowSat / 100.0) * 0.45 * shadowWeight)`
     - `rgb = mix(rgb, mix(rgb, highlightTintRgb, 0.45), (splitHighlightSat / 100.0) * 0.45 * highlightWeight)`
   - Clamp `[0.0, 1.0]`.
2. **Sharpness (`sharpness ∈ [0, 100]`, skip if `0`)**:
   - Unsharp mask using 4-tap neighbor blur (`radius = 1.0px`):
     `rgb = clamp(rgb + (rgb - blur1px) * (sharpness / 100.0) * 1.2, 0.0, 1.0)`.
3. **Film Grain (`grainAmount ∈ [0, 100]`, skip if `0`)**:
   - Deterministic spatial hash per pixel coordinate `(px, py)`:
     `n = fract(sin(dot(vec2(px, py), vec2(12.9898, 78.233))) * 43758.5453) * 2.0 - 1.0`
   - Midtone-weighted organic grain: `lumMask = 0.35 + 0.65 * (4.0 * lum * (1.0 - lum))`
   - `rgb = clamp(rgb + n * (grainAmount / 100.0) * 0.14 * lumMask, 0.0, 1.0)`.

### 4.3 Batch Export Naming Templates (`src/engine/colorGradingMath.ts` & Rust `imaging.rs`)
Supported tokens:
- `{original}` — original filename stem without extension (e.g., `DSC04210`)
- `{date}` — `YYYYMMDD` from `capturedAt` (fallback `importedAt` or today UTC)
- `{seq}` — 1-based zero-padded 3-digit sequence number (`001`, `002`, ...)
- Preset templates in dropdown: `{original}_edited`, `{date}_{seq}_{original}`, `DarkKnight_{seq}`, plus free-text custom input. Appends `.jpg`, `.png`, or `.webp` automatically.

---

## 5. UI / UX Specification by Branch

### 5.1 Branch B — Library Studio (`LeftPanel`, `LibraryGrid`, `CompareView`, Multi-Select)
- **Collections Section in Library Left Sidebar (`data-testid="panel-collections"`)**:
  - Below `Folders`, show `Collections` with a `+` Create Collection button (`data-testid="btn-create-collection"`).
  - Clicking `+` reveals inline input (`data-testid="collection-name-input"`) + Save (`data-testid="btn-save-collection"`).
  - Each collection row (`data-testid="collection-item-{id}"`) shows name + live `photoCount`, filters the Grid/Filmstrip on click (clicking active clears filter), has a `+ Add Selected` action button (`data-testid="btn-add-to-collection-{id}"`, enabled when >= 1 photo selected), and a Delete icon (`data-testid="btn-delete-collection-{id}"`).
- **Multi-Select in Grid & Filmstrip**:
  - Plain click: selects single photo (`selectedPhotoIds = [id]`).
  - `Ctrl/Cmd+Click`: toggles `id` in `selectedPhotoIds`.
  - `Shift+Click`: selects contiguous range between anchor and clicked card in current filtered list.
  - `Ctrl/Cmd+A` (in Library Grid): selects all currently visible filtered photos.
  - Shows subtle selection pill (`data-testid="selection-count"`, e.g. `"3 selected"`) in FilterBar when `selectedPhotoIds.length > 1`.
- **Virtual Copies (`Ctrl/Cmd+'`)**:
  - `Create Virtual Copy` button in Inspector (`data-testid="btn-create-virtual-copy"`) and `Ctrl/Cmd+'` shortcut clones the active photo as an independent Virtual Copy right beside it.
  - Virtual Copy cards in Grid & Filmstrip show a crisp folded-corner / `VC` badge (`data-testid="virtual-copy-badge-{id}"`) and copy label (`Copy 1`). Editing, rating, flagging, or removing a Virtual Copy NEVER alters the master photo!
- **Compare View (`C` key & `btn-view-compare` in FilterBar)**:
  - Side-by-side split stage (`data-testid="library-compare"`):
    - Left pane (**Select**, `data-testid="compare-select-pane"`): locked reference photo with `SELECT` badge, filename, EXIF summary, and rating/flag controls.
    - Right pane (**Candidate**, `data-testid="compare-candidate-pane"`): comparison photo with `CANDIDATE` badge, filename, EXIF summary, and rating/flag controls.
    - Bottom Compare toolbar: **Swap (`btn-compare-swap`)**, **Make Candidate Select (`btn-compare-make-select`)**, **Prev/Next Candidate (`btn-compare-prev` / `btn-compare-next`)**, and direct `Pick (P)` / `Reject (X)` targeting the Candidate! Pressing `ArrowRight`/`ArrowLeft` in Compare View cycles the Candidate photo smoothly while keeping Select locked.

### 5.2 Branch C — Batch Export Modal & Color Grading / Detail Panel
- **Batch Export Modal (`BatchExportModal.tsx`, `data-testid="export-modal"`)**:
  - Preserves ALL Sprint 1 `AC-11` `data-testid`s (`export-modal`, `export-format-jpeg`, `export-format-png`, `export-quality-slider`, `export-filename-input`, `btn-confirm-export`, `export-toast`) when exporting 1 photo!
  - Adds:
    - Photo count summary badge (`data-testid="export-photo-count"`, e.g. `"1 photo"` or `"3 selected photos"`).
    - Third format option: **`WebP`** (`data-testid="export-format-webp"`).
    - **Resize Longest Edge**: checkbox (`data-testid="export-resize-toggle"`) + preset/pixel input (`data-testid="export-max-edge-input"`, options `1080`, `1920`, `2048`, `3840`, or custom px).
    - **Naming Template** (shown in Batch mode or toggleable): template input (`data-testid="export-template-input"`, default `{original}_edited`) + live preview (`data-testid="export-filename-preview"`, e.g., `20261130_001_golden_hour.jpg`).
    - **Progress Bar** (`data-testid="export-progress-bar"`) during multi-photo export + confirmation toast (`export-toast`) showing `"Exported N of N photos..."`.
- **Color Grading & Detail Panel (`ColorGradingPanel.tsx`)**:
  - Collapsible **`Color Grading`** section (`data-testid="panel-color-grading"`):
    - **Highlights**: Hue (`0°–360°`, rainbow hue track) & Saturation (`0–100`) + live color dot preview.
    - **Shadows**: Hue (`0°–360°`, rainbow hue track) & Saturation (`0–100`) + live color dot preview.
    - **Balance** (`-100` to `+100`) + Reset Color Grading button (`data-testid="btn-reset-grading"`).
  - Collapsible **`Detail & Grain`** section (`data-testid="panel-detail"`):
    - **Sharpness** (`0` to `100`) and **Film Grain** (`0` to `100`) + Reset Detail button (`data-testid="btn-reset-detail"`).

---

## 6. Keyboard Shortcuts (Sprint 4 Additions)

| Key | Scope | Action |
| :--- | :--- | :--- |
| `C` | Global (Library / Develop) | Switch to **Library -> Compare View** (Select vs Candidate) |
| `Ctrl/Cmd+'` | Photo Selected | **Create Virtual Copy** of selected photo |
| `Ctrl/Cmd+A` | Library Grid View | **Select All** visible filtered photos |
| `ArrowRight` / `ArrowLeft` | Compare View | Cycle **Candidate** photo while keeping Select locked |

---

## 7. Required `data-testid` Hooks (Sprint 4 Additions)

- **Collections & Multi-Select (Branch B)**:
  - `panel-collections`, `btn-create-collection`, `collection-name-input`, `btn-save-collection`, `collection-item-{id}`, `btn-add-to-collection-{id}`, `btn-delete-collection-{id}`, `selection-count`
- **Virtual Copies & Compare View (Branch B)**:
  - `btn-create-virtual-copy`, `virtual-copy-badge-{id}`, `btn-view-compare`, `library-compare`, `compare-select-pane`, `compare-candidate-pane`, `btn-compare-swap`, `btn-compare-make-select`, `btn-compare-prev`, `btn-compare-next`
- **Batch Export (Branch C — extends Sprint 1 `export-modal`)**:
  - `export-photo-count`, `export-format-webp`, `export-resize-toggle`, `export-max-edge-input`, `export-template-input`, `export-filename-preview`, `export-progress-bar`
- **Color Grading & Detail (Branch C)**:
  - `panel-color-grading`, `btn-reset-grading`, `slider-splitHighlightHue`, `slider-value-splitHighlightHue`, `slider-splitHighlightSat`, `slider-value-splitHighlightSat`, `slider-splitShadowHue`, `slider-value-splitShadowHue`, `slider-splitShadowSat`, `slider-value-splitShadowSat`, `slider-splitBalance`, `slider-value-splitBalance`
  - `panel-detail`, `btn-reset-detail`, `slider-sharpness`, `slider-value-sharpness`, `slider-grainAmount`, `slider-value-grainAmount`

---

## 8. Acceptance Criteria (AC-4.1 through AC-4.10)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-4.1** | **A** | **Rust RAW Decoding Module** | Rust unit/integration tests verify RAW extension detection (`.dng`, `.cr2`, `.nef`, `.arw`, `.raf`, `.orf`, `.rw2`), Bayer RGGB bilinear demosaicing + sRGB gamma conversion math on synthetic CFA buffers, and graceful error handling on corrupted RAW files without panicking. |
| **AC-4.2** | **A** | **Rust Virtual Copies & Collections SQLite** | Rust integration tests verify: (a) idempotent migration relaxes `file_path` uniqueness to master-only (`WHERE is_virtual_copy = 0`), allowing `create_virtual_copy` to create multiple copies pointing to the same `filePath` with independent `edits` and `rating`; (b) deleting a virtual copy preserves the master photo & source file; (c) `create_collection`, `add_to_collection`, `list_photos` filtered by `collectionId`, `remove_from_collection`, and `delete_collection` (never deleting photos) all work and serialize in camelCase JSON. |
| **AC-4.3** | **A** | **Rust Batch Export (Templates, Resize, WebP)** | Rust integration tests verify `export_batch` exports multiple photos to `outputDir` applying `{original}`, `{date}`, `{seq}` naming templates, resizes longest edge to `maxEdge` (e.g., `200px` without upscaling), supports JPEG/PNG/WebP, applies Split Toning & Grain math, and never modifies source files. |
| **AC-4.4** | **B** | **Collections CRUD & Filtering** | Creating a collection (`"Portfolio Selects"`) via `btn-create-collection` displays it in `panel-collections` with count `0`, persists across `page.reload()`, adds selected photos via `btn-add-to-collection-{id}` (updating count), filters the Grid to only those photos on click, and deletes cleanly without deleting photos from catalog. |
| **AC-4.5** | **B** | **Virtual Copies Workflow (`Ctrl+'`)** | Selecting a photo and pressing `Ctrl+'` (or clicking `btn-create-virtual-copy`) creates a Virtual Copy displaying `virtual-copy-badge-{id}` and increments total photo count by 1. Editing the Virtual Copy in Develop (e.g., `Tri-X Monochrome` B&W) leaves the master photo's edits completely untouched; both persist across `page.reload()`. |
| **AC-4.6** | **B** | **Multi-Select (`Ctrl+Click`, `Shift+Click`, `Ctrl+A`)** | In Library Grid, `Ctrl+Click` adds a second card and displays `selection-count` (`"2 selected"`). `Shift+Click` selects a contiguous range. `Ctrl+A` selects all visible filtered photos. Clicking a single card without modifiers returns to single selection. |
| **AC-4.7** | **B** | **Side-by-Side Compare View (`C`)** | Pressing `C` (or clicking `btn-view-compare`) opens `library-compare` showing `compare-select-pane` and `compare-candidate-pane`. Pressing `ArrowRight` (or `btn-compare-next`) advances ONLY the Candidate photo while Select stays locked. Clicking `btn-compare-swap` swaps Select and Candidate; pressing `P`/`X` flags the Candidate cleanly. |
| **AC-4.8** | **C** | **Batch Export Modal (Multi-Photo, Resize & Templates)** | With 3 photos multi-selected, opening Export (`Ctrl+Shift+E` or `btn-open-export`) shows `export-photo-count` (`"3 selected photos"`), allows choosing `WebP` (`export-format-webp`), toggling `export-resize-toggle` with `1920`, editing `export-template-input` (`{date}_{seq}_{original}`) with live `export-filename-preview`, and clicking `btn-confirm-export` completes batch export with `export-toast` confirming 3 exported files. Single-photo Sprint 1 `AC-11` export remains 100% compatible. |
| **AC-4.9** | **C** | **Color Grading (Split Toning) & Detail/Grain** | Expanding `panel-color-grading` and setting `splitHighlightHue = 40`, `splitHighlightSat = 85`, `splitShadowHue = 220`, `splitShadowSat = 85` visibly shifts bright pixels warmer and dark pixels cooler on `develop-canvas` (verified by pixel sampling & Vitest math tests). Expanding `panel-detail` and setting `grainAmount = 90` and `sharpness = 80` measurably alters canvas pixels; reset buttons restore defaults cleanly. |
| **AC-4.10** | **All** | **End-to-End Integration & Zero Regressions** | After merging Branches A + B + C: `tsc --noEmit` (0 errors), all Vitest tests (including `colorGradingMath.test.ts`), Vite production build, and Playwright E2E tests across Sprint 1, Sprint 2, Sprint 3, and Sprint 4 all pass with 0 console errors and 0 page errors. |
