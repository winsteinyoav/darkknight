# Sprint 01 Specification — Darkroom Genesis (MVP Foundation)

**Sprint Status:** Ready for Implementation  
**Parallel Workstreams:** Rust Backend (`src-tauri/`) & React/TypeScript/WebGL2 Frontend (`src/`)  
**QA Verification:** Rust unit/integration tests + Frontend Vitest/TSC + Playwright E2E against AC-1 through AC-12

---

## 1. Sprint Goal & User Value

Deliver a complete, usable, keyboard-first desktop darkroom MVP where a photographer can:
1. **Import a local folder** of photos (or launch immediately with the built-in **Demo Sample Gallery**).
2. **Browse & cull rapidly** across Grid (`G`), Loupe (`E`), and Filmstrip views using industry-standard star ratings (`0–5`), Pick/Reject flags (`P`/`X`/`U`), Color labels, and live Filters.
3. **Edit non-destructively in real time** inside the Develop (`D`) module using a GPU-accelerated WebGL2 Basic panel (White Balance, Tone, Presence), backed by a live RGB Histogram, instant Before/After (`\`), and Reset.
4. **Export a finished full-resolution JPEG or PNG** whose pixel edits match the on-screen WebGL2 preview—without ever modifying the original image file on disk.

---

## 2. Parallel Ownership Boundaries (Zero Merge Conflicts)

To let Rust Dev and Frontend Dev build simultaneously:

| Workstream | Owned Directories / Files | Notes |
| :--- | :--- | :--- |
| **Rust Dev** | `src-tauri/**` (`Cargo.toml`, `tauri.conf.json`, `src/main.rs`, `src/lib.rs`, `src/models.rs`, `src/db.rs`, `src/imaging.rs`, `src/commands.rs`, `icons/**`) | Implements Tauri v2 app, SQLite catalog, EXIF parser, thumbnail/preview cache, full-res CPU edit/export pipeline, and all 9 IPC commands matching Section 3 verbatim. |
| **Frontend Dev** | `package.json`, `vite.config.ts`, `tsconfig.json`, `index.html`, `src/**` | Implements React/TS UI, Zustand/React state store, WebGL2 Develop renderer & RGB histogram, keyboard manager, and dual-mode `src/services/backend.ts` (Tauri IPC + Browser fallback with Demo Sample Gallery). |
| **Shared Config Coordination** | `src-tauri/tauri.conf.json` <-> `vite.config.ts` | Standard Tauri v2 + Vite convention: Vite dev server runs on `http://localhost:1420` (`strictPort: true`), production build outputs to `dist/` (`frontendDist: "../dist"`). |

---

## 3. Shared Data Model & IPC Contract

> **Contract Rule:** Every Rust struct serialized over Tauri IPC **MUST** derive `#[derive(Debug, Clone, Serialize, Deserialize)]` with `#[serde(rename_all = "camelCase")]`. All field names in JSON payloads are **camelCase**.

### 3.1 Core Data Types (TypeScript & Rust Canonical Spec)

```ts
export type Flag = "none" | "pick" | "reject";

export type ColorLabel =
  | "none"
  | "red"
  | "yellow"
  | "green"
  | "blue"
  | "purple";

export interface ExifData {
  cameraMake: string | null;
  cameraModel: string | null;
  lens: string | null;
  iso: number | null;
  shutterSpeed: string | null; // e.g., "1/250" or "2s"
  aperture: number | null;     // f-number, e.g., 2.8
  focalLength: number | null;  // mm, e.g., 50.0
}

export interface EditSettings {
  temperature: number; // -100 to 100, default 0 (step 1)
  tint: number;        // -100 to 100, default 0 (step 1)
  exposure: number;    // -5.0 to 5.0, default 0.0 (step 0.05)
  contrast: number;    // -100 to 100, default 0 (step 1)
  highlights: number;  // -100 to 100, default 0 (step 1)
  shadows: number;     // -100 to 100, default 0 (step 1)
  whites: number;      // -100 to 100, default 0 (step 1)
  blacks: number;      // -100 to 100, default 0 (step 1)
  vibrance: number;    // -100 to 100, default 0 (step 1)
  saturation: number;  // -100 to 100, default 0 (step 1)
}

export interface PhotoRecord {
  id: string;              // UUID v4 string
  filePath: string;        // Canonical absolute path on disk (or "demo://<id>" in demo mode)
  fileName: string;        // Base filename, e.g., "DSC04210.jpg"
  folderPath: string;      // Parent folder path (or "Demo Sample Gallery")
  width: number;           // Natural pixel width
  height: number;          // Natural pixel height
  fileSize: number;        // Size in bytes
  format: string;          // Lowercase format: "jpeg" | "png" | "webp" | "tiff" | "bmp"
  capturedAt: string | null; // ISO-8601 string from EXIF DateTimeOriginal, or null
  importedAt: string;      // ISO-8601 UTC timestamp
  rating: number;          // Integer 0..=5
  flag: Flag;              // "none" | "pick" | "reject"
  colorLabel: ColorLabel;  // "none" | "red" | "yellow" | "green" | "blue" | "purple"
  exif: ExifData;
  edits: EditSettings;
}
```

#### Supporting Request & Response Types

```ts
export interface ImportFolderResult {
  importedCount: number;
  skippedCount: number; // duplicates already in catalog or unsupported files
  photos: PhotoRecord[];
}

export interface ListPhotosFilter {
  minRating?: number | null;        // 0..5 (inclusive)
  flag?: Flag | "all" | null;       // omit or "all" for no filter
  colorLabel?: ColorLabel | "all" | null; // omit or "all" for no filter
  searchQuery?: string | null;      // case-insensitive substring match on fileName
  folderPath?: string | null;       // optional exact folder filter
}

export interface PhotoMetadataPatch {
  rating?: number;         // clamped 0..=5
  flag?: Flag;
  colorLabel?: ColorLabel;
}

export interface ImageDataResponse {
  photoId: string;
  width: number;
  height: number;
  mimeType: string;  // e.g., "image/jpeg" or "image/png"
  dataUrl: string;   // "data:image/jpeg;base64,..." (works identically in Tauri & Browser WebGL2)
}

export interface ExportOptions {
  format: "jpeg" | "png";
  quality: number;         // 1..=100 (used for JPEG; ignored for PNG)
  outputPath: string;      // Absolute destination file path (ignored/used as filename in browser download fallback)
}

export interface ExportResult {
  photoId: string;
  outputPath: string;
  width: number;
  height: number;
  fileSize: number;
  format: "jpeg" | "png";
}
```

#### Default `EditSettings`
All 10 fields default to `0` (`0.0`). Both Rust (`Default` impl) and Frontend (`DEFAULT_EDIT_SETTINGS`) MUST clamp incoming edits to the valid min/max bounds above.

---

### 3.2 Tauri IPC Commands Contract

> **Tauri v2 Parameter Mapping Note:** Tauri v2 automatically maps Rust `snake_case` command parameter names to `camelCase` JSON keys on the JS `invoke()` side. Both forms are documented explicitly below so Rust and Frontend match 100%.

All commands return `Result<T, String>` in Rust (human-readable error messages on failure).

| # | Command Name | Rust Parameters | JS `invoke` Payload Keys | Return Type (`T`) | Behavior |
| :- | :--- | :--- | :--- | :--- | :--- |
| 1 | `import_folder` | `folder_path: String` | `{ folderPath: string }` | `ImportFolderResult` | Recursively scans `folder_path` for supported images (`.jpg`, `.jpeg`, `.png`, `.webp`, `.tif`, `.tiff`, `.bmp`), extracts dimensions & EXIF, skips already-cataloged `file_path` entries, inserts new rows into SQLite, and returns newly imported `PhotoRecord[]` plus counts. |
| 2 | `list_photos` | `filter: Option<ListPhotosFilter>` | `{ filter?: ListPhotosFilter }` | `PhotoRecord[]` | Returns cataloged photos matching optional filter criteria, ordered by `captured_at DESC` (fallback `imported_at DESC`, then `file_name ASC`). |
| 3 | `get_photo_thumbnail` | `photo_id: String` | `{ photoId: string }` | `ImageDataResponse` | Generates (or serves from disk cache) a fast JPEG thumbnail (max 400px longest edge, quality 82) of the **original** image and returns `dataUrl`. |
| 4 | `get_photo_preview` | `photo_id: String` | `{ photoId: string }` | `ImageDataResponse` | Generates (or serves from disk cache) a high-quality develop preview (max 2048px longest edge, JPEG quality 92 or PNG if source has alpha) of the **unmodified source** image for WebGL2 GPU texture upload. |
| 5 | `update_photo_metadata` | `photo_id: String, patch: PhotoMetadataPatch` | `{ photoId: string, patch: PhotoMetadataPatch }` | `PhotoRecord` | Partially updates `rating` (clamped 0..=5), `flag`, and/or `colorLabel` in SQLite and returns the updated `PhotoRecord`. |
| 6 | `update_photo_edits` | `photo_id: String, edits: EditSettings` | `{ photoId: string, edits: EditSettings }` | `PhotoRecord` | Persists clamped `EditSettings` in SQLite for `photo_id` and returns the updated `PhotoRecord`. Does **not** alter source file on disk. |
| 7 | `reset_photo_edits` | `photo_id: String` | `{ photoId: string }` | `PhotoRecord` | Resets `edits` for `photo_id` back to `EditSettings::default()` (all zeros) in SQLite and returns the updated `PhotoRecord`. |
| 8 | `export_photo` | `photo_id: String, options: ExportOptions` | `{ photoId: string, options: ExportOptions }` | `ExportResult` | Decodes the **full-resolution original** image from disk, applies the photo's persisted `EditSettings` using the exact shared pixel pipeline (Section 4), encodes as JPEG (`options.quality`) or PNG, writes atomically to `options.outputPath`, and returns `ExportResult`. |
| 9 | `delete_photo_from_catalog` | `photo_id: String` | `{ photoId: string }` | `bool` | Removes the photo record from SQLite and cleans up its cached thumbnail/preview files. **NEVER deletes the original image file from disk.** Returns `true` if deleted, `false` if not found. |

### 3.3 Dialog Plugin & Dual-Mode Browser Adapter
- In Tauri desktop mode, use `tauri-plugin-dialog` (`open({ directory: true })` for Import Folder, `save(...)` for Export destination).
- In `src/services/backend.ts`, provide a unified `BackendService` interface exposing all 9 operations plus `pickImportFolder()`, `pickExportPath(defaultFileName, format)`, `loadDemoGallery()`, and `isDesktopRuntime()`.
- **Browser / Playwright Mode Behavior**:
  - When `window.__TAURI_INTERNALS__` is absent, automatically run the **Browser Fallback Adapter** backed by `localStorage` (or in-memory store with `localStorage` persistence of metadata/edits so page reloads retain edits, while cleanly isolating tests).
  - On first launch in Browser Mode (when catalog is empty), **automatically seed the Demo Sample Gallery** (6 diverse high-resolution procedural/canvas-rendered photographic scenes with realistic EXIF data, varied aspect ratios—3:2 landscape, 2:3 portrait, 16:9 wide—and varied initial luminance/color profiles so Histogram & Develop sliders show vivid, unmistakable responses).
  - In Tauri Desktop Mode, if the catalog is empty, show an inviting empty state with two prominent actions: **Import Folder** (primary) and **Load Demo Gallery** (secondary).
  - In Browser Mode, `export_photo` renders the full-resolution edited image via WebGL2/OffscreenCanvas into a JPEG/PNG Blob, triggers a clean browser download (or records last export metadata for QA verification), and returns a valid `ExportResult` with real byte size and dimensions.

---

## 4. Shared Non-Destructive Image Processing Math (WebGL2 & Rust Export Parity)

Both the **Frontend WebGL2 fragment shader** and **Rust `imaging.rs` CPU export pipeline** MUST apply adjustments in the exact same order on normalized sRGB pixel channels `r, g, b ∈ [0.0, 1.0]`:

1. **White Balance (`temperature`, `tint` ∈ `[-100, 100]`)**:
   - `t = temperature / 100.0`, `gShift = tint / 100.0`
   - `r *= 1.0 + t * 0.25 + gShift * 0.05`
   - `g *= 1.0 - gShift * 0.20`
   - `b *= 1.0 - t * 0.25 + gShift * 0.05`
2. **Exposure (`exposure` ∈ `[-5.0, 5.0]` EV)**:
   - Convert or scale perceptually: `mult = pow(2.0, exposure)`
   - Apply in linear-approximated space (`pow(max(c, 0.0), 2.2) * mult`, then back `pow(max(c, 0.0), 1.0 / 2.2)`), clamped to `[0.0, 1.0]`.
3. **Contrast (`contrast` ∈ `[-100, 100]`)**:
   - `factor = (contrast / 100.0) * 0.5` (maps to slope `1.0 + factor` around mid-gray `0.5`, using smooth midpoint scaling: `c = (c - 0.5) * (1.0 + factor) + 0.5` when `contrast >= 0`, or `c = (c - 0.5) * (1.0 + factor) + 0.5` clamped `[0.0, 1.0]`).
4. **Tone Regions (`highlights`, `shadows`, `whites`, `blacks` ∈ `[-100, 100]`)**:
   - Compute Rec.709 luminance `lum = 0.2126*r + 0.7152*g + 0.0722*b`.
   - Smooth regional masks:
     - `shadowMask = pow(1.0 - lum, 2.0)`
     - `highlightMask = pow(lum, 2.0)`
     - `blackMask = pow(clamp(1.0 - lum * 2.0, 0.0, 1.0), 2.0)`
     - `whiteMask = pow(clamp((lum - 0.5) * 2.0, 0.0, 1.0), 2.0)`
   - Compute scalar adjustment:
     `delta = (shadows / 100.0) * 0.45 * shadowMask + (highlights / 100.0) * 0.45 * highlightMask + (blacks / 100.0) * 0.35 * blackMask + (whites / 100.0) * 0.35 * whiteMask`
   - Add `delta` to `r, g, b`, clamp to `[0.0, 1.0]`.
5. **Vibrance (`vibrance` ∈ `[-100, 100]`)**:
   - `maxC = max(r, max(g, b))`, `minC = min(r, min(g, b))`, `sat = maxC - minC`
   - Protects already-saturated colors (and skin tones): `vibAmt = (vibrance / 100.0) * (1.0 - sat)`
   - `lum2 = 0.2126*r + 0.7152*g + 0.0722*b`
   - `rgb = mix(vec3(lum2), rgb, 1.0 + vibAmt)`
6. **Saturation (`saturation` ∈ `[-100, 100]`)**:
   - `lum3 = 0.2126*r + 0.7152*g + 0.0722*b`
   - `rgb = mix(vec3(lum3), rgb, 1.0 + saturation / 100.0)`
7. Final clamp each channel to `[0.0, 1.0]`.

> **Result:** Moving Exposure `+2.0`, Saturation `-100` (pure grayscale), or Temperature `+80` produces visually identical results on the WebGL2 Develop canvas AND in the exported JPEG/PNG file.

---

## 5. Detailed UI / UX Specification

### 5.1 Calibrated Darkroom Color Palette (CSS Custom Properties)

| Token | Value | Usage |
| :--- | :--- | :--- |
| `--bg-canvas` | `#1a1a1a` | Main photo stage, Grid backdrop, Loupe/Develop viewport |
| `--bg-panel` | `#242424` | Left/Right inspector panels, Top bar, Filmstrip bar |
| `--bg-elevated` | `#2e2e2e` | Cards, slider tracks, buttons, inputs, modals |
| `--bg-hover` | `#383838` | Hover states on buttons & thumbnail cells |
| `--border-subtle` | `#3a3a3a` | 1px panel dividers and subtle outlines |
| `--text-primary` | `#e0e0e0` | Primary labels, filenames, numeric readouts |
| `--text-secondary` | `#9a9a9a` | Section headers, EXIF metadata labels, keyboard hints |
| `--accent` | `#4c8bf5` | Active module underline, selected thumbnail ring, focused input |
| `--flag-pick` | `#e0e0e0` | Crisp white flag icon for Pick |
| `--flag-reject` | `#8a8a8a` | Dimmed/crossed flag + 45% dimmed thumbnail cell for Reject |
| Color Labels | Red `#d94a4a`, Yellow `#d9b83c`, Green `#4caf6e`, Blue `#4a89dc`, Purple `#9b59b6` | Subtle 3px bottom bar or dot badge on thumbnails & filter chips |

Typography: Clean system sans (`Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`), `12px–13px` dense pro-tool chrome, `font-variant-numeric: tabular-nums` on all slider readouts and EXIF numbers so digits never jitter while scrubbing.

### 5.2 Application Layout

```
+-----------------------------------------------------------------------------+
| [DarkKnight]   [Library]  [Develop]          [Import Folder]  [Export...]   |  <- Top Header (44px, #242424)
+-----------------------------------------------------------------------------+
| FILTER BAR (Library only): [All|Picked|Unflagged|Rejected] [Stars >= 0..5]  |  <- 36px, #242424
| [Color Swatches] [Search filename...] [Clear]    [Thumb Size Slider] [G][E] |
+-------------------+-----------------------------------------+---------------+
| LEFT PANEL        | CENTER WORKSPACE (#1a1a1a)              | RIGHT PANEL   |
| (Library: Catalog | - Library Grid View (G)                 | (Library:     |
|  Summary & Demo   | - Library Loupe View (E)                |  Quick Info,  |
|  Loader)          | - Develop WebGL2 Canvas (D)             |  EXIF,        |
|                   |   + Before/After badge & toolbar        |  Metadata,    |
| (Develop: Photo   |                                         |  Remove Btn)  |
|  Info & Quick     |                                         |               |
|  Actions)         |                                         | (Develop:     |
|                   |                                         |  Live RGB     |
|                   |                                         |  Histogram +  |
|                   |                                         |  Basic Panel  |
|                   |                                         |  10 Sliders + |
|                   |                                         |  Reset All)   |
+-------------------+-----------------------------------------+---------------+
| FILMSTRIP (96px, #242424) — horizontal scrollable strip of filtered photos  |
+-----------------------------------------------------------------------------+
```

### 5.3 Library Module
- **Grid View (`G`)**:
  - Responsive CSS grid of photo cards controlled by a **Thumbnail Size** slider (`120px` to `320px`, default `190px`).
  - Each thumbnail cell shows:
    - Crisp aspect-ratio-contained image on `#2e2e2e` matte frame.
    - Top-left: Flag indicator (Pick white flag, Reject X flag; rejected thumbnails render at `opacity: 0.45` so keepers visually pop).
    - Top-right: Small edited indicator badge (`±` icon) whenever any `EditSettings` value is non-zero.
    - Bottom bar: Filename (truncated with tooltip), clickable 5-star rating widget, and Color Label accent stripe/dot.
  - Single-click selects photo (updates right panel & filmstrip selection). Double-click opens Loupe (`E`).
- **Loupe View (`E`)**:
  - Displays the selected photo large and centered on `#1a1a1a` (using high-res preview + applying current WebGL2 edits so edited photos look edited in Loupe too!).
  - Subtle bottom toolbar overlay: Pick/Reject/Unflag buttons, 0–5 star selector, Color Label selector, "Edit in Develop" button, and photo index counter (`3 of 6`).
- **Filter Bar**:
  - Flag filter pills: `All`, `Picked`, `Unflagged`, `Rejected`.
  - Minimum Star Rating filter: clickable stars (`0` through `5`, clicking active rating resets to `0`).
  - Color Label filter: clickable swatch dots (`All`, `Red`, `Yellow`, `Green`, `Blue`, `Purple`).
  - Filename search input (debounced 150ms).
  - Photo count indicator (`Showing X of Y photos`) and `Clear Filters` button (shown when any filter is active).
- **Right Panel (Library)**:
  - Selected photo's File Info (`fileName`, dimensions `W × H`, format, file size formatted cleanly) and EXIF block (`Camera`, `Lens`, `Focal Length`, `Aperture`, `Shutter`, `ISO`, `Captured Date` — gracefully displaying `—` for missing fields).
  - Culling controls (clickable Rating, Flag, Color Label) synced with keyboard shortcuts.
  - **Remove from Catalog** button (with a clean confirmation dialog stating *"Remove from catalog? Your original file on disk will NOT be deleted."*).

### 5.4 Develop Module (`D`)
- **Center Canvas**:
  - Full-bleed responsive `<canvas>` powered by **WebGL2** (`data-testid="develop-canvas"`).
  - Renders the selected photo's preview texture with all 10 `EditSettings` uniforms in real time at 60fps.
  - **Before / After**: Pressing `\` or clicking the `Before / After (\)` toggle renders the unmodified original (`EditSettings` zeroed in shader) and displays a crisp `BEFORE` pill overlay in the top-left of the canvas.
  - Bottom Develop toolbar: Before/After toggle button, Reset All button, Export button, and zoom/dimensions readout.
- **Right Panel (Develop, width ~300px)**:
  1. **Live RGB Histogram** (`data-testid="develop-histogram"`):
     - Height ~110px on `#1c1c1c` container with subtle 4-stop vertical zone grid lines (Blacks, Shadows, Exposure, Highlights, Whites).
     - Renders overlapping translucent Red, Green, Blue channel histograms + subtle white Luminance silhouette (256 bins) sampled directly from the rendered WebGL2 output (throttled cleanly to animation frames so scrubbing stays 60fps).
     - Updates immediately when any slider moves or when toggling Before/After.
  2. **Basic Panel** — grouped in standard pro-darkroom order:
     - **White Balance**:
       - `Temperature` (`-100` to `+100`) — subtle blue-to-amber gradient track
       - `Tint` (`-100` to `+100`) — subtle green-to-magenta gradient track
     - **Tone**:
       - `Exposure` (`-5.00` to `+5.00`, step `0.05`, formatted `+0.00`)
       - `Contrast` (`-100` to `+100`)
       - `Highlights` (`-100` to `+100`)
       - `Shadows` (`-100` to `+100`)
       - `Whites` (`-100` to `+100`)
       - `Blacks` (`-100` to `+100`)
     - **Presence**:
       - `Vibrance` (`-100` to `+100`)
       - `Saturation` (`-100` to `+100`)
     - **Slider Ergonomics**:
       - Each slider shows Label on left, tabular numeric value on right (signed e.g. `+1.25`, `-20`, `0`), and a center-zero tick mark.
       - **Double-clicking** either the slider label or the slider input resets that single adjustment back to `0`.
       - Edits update WebGL2 instantaneously (`0ms` lag) and debounce-persist via `update_photo_edits` (200ms debounce, plus immediate flush on photo switch or export).
  3. **Reset All** button at bottom of Basic panel: calls `reset_photo_edits`, zeroes all 10 sliders, and immediately restores canvas & histogram.
- **Persistent Bottom Filmstrip**:
  - Visible in both Library (Loupe) and Develop (and optionally collapsible in Grid).
  - Clicking any filmstrip thumbnail switches active photo cleanly, flushes pending edits for the previous photo, and loads the next photo's preview and `EditSettings`.

### 5.5 Export Modal
- Opened via Top Bar `Export...` button or `Ctrl/Cmd+Shift+E` (disabled when no photo is selected).
- Controls:
  - Target photo preview thumbnail + filename & full natural resolution (`W × H px`).
  - Format selector: `JPEG` | `PNG`.
  - Quality slider (`1–100`, default `90`) — visible/enabled when `JPEG` is selected.
  - Output filename / destination path selector (`Browse...` in Tauri via save dialog; editable filename in Browser fallback).
  - `Export Photo` primary action button + `Cancel` (`Escape`).
- On completion: shows a non-intrusive toast/banner confirming success with output path/filename, dimensions, and file size.

---

## 6. Keyboard Shortcuts (Sprint 1)

All shortcuts MUST be ignored when focus is inside an `<input>`, `<textarea>`, or `<select>` element (except `Escape` which blurs/closes modals).

| Key | Scope | Action |
| :--- | :--- | :--- |
| `G` | Global | Switch to **Library -> Grid View** |
| `E` | Global | Switch to **Library -> Loupe View** (selected photo) |
| `D` | Global | Switch to **Develop Module** (selected photo) |
| `P` | Photo Selected | Flag selected photo as **Pick** (`flag = "pick"`) |
| `X` | Photo Selected | Flag selected photo as **Reject** (`flag = "reject"`) |
| `U` | Photo Selected | **Unflag** selected photo (`flag = "none"`) |
| `0`–`5` | Photo Selected | Set star rating to `0`, `1`, `2`, `3`, `4`, or `5` |
| `6` | Photo Selected | Toggle **Red** color label (`"red"` / `"none"`) |
| `7` | Photo Selected | Toggle **Yellow** color label (`"yellow"` / `"none"`) |
| `8` | Photo Selected | Toggle **Green** color label (`"green"` / `"none"`) |
| `9` | Photo Selected | Toggle **Blue** color label (`"blue"` / `"none"`) |
| `\` (Backslash) | Develop Module | Toggle **Before / After** view |
| `ArrowRight` / `ArrowLeft` | Global | Select next / previous photo in filtered list |
| `ArrowDown` / `ArrowUp` | Grid View | Move selection down / up by one row (or next/prev fallback) |
| `Ctrl/Cmd+Shift+E` | Photo Selected | Open **Export Modal** |
| `Escape` | Modal Open | Close active modal / confirmation dialog |

---

## 7. Required `data-testid` Hooks for QA Automation

Frontend Dev MUST include these exact `data-testid` attributes to guarantee stable automated QA selectors:

- Module Navigation: `nav-library`, `nav-develop`, `btn-view-grid`, `btn-view-loupe`, `btn-import-folder`, `btn-load-demo`, `btn-open-export`
- Filter Bar: `filter-flag-all`, `filter-flag-pick`, `filter-flag-none`, `filter-flag-reject`, `filter-rating-0` .. `filter-rating-5`, `filter-color-all`, `filter-color-red` .. `filter-color-purple`, `filter-search-input`, `filter-clear`, `photo-count`
- Grid / Loupe / Filmstrip: `library-grid`, `library-loupe`, `photo-card-{id}`, `filmstrip`, `filmstrip-item-{id}`, `btn-remove-photo`, `confirm-remove-photo`
- Develop: `develop-canvas`, `develop-histogram`, `btn-before-after`, `before-badge`, `btn-reset-edits`
- Basic Sliders (for each of the 10 keys: `temperature`, `tint`, `exposure`, `contrast`, `highlights`, `shadows`, `whites`, `blacks`, `vibrance`, `saturation`):
  - `slider-{key}` (the `<input type="range">` element)
  - `slider-value-{key}` (the numeric display element)
  - `slider-label-{key}` (the label element, double-click resets)
- Export Modal: `export-modal`, `export-format-jpeg`, `export-format-png`, `export-quality-slider`, `export-filename-input`, `btn-confirm-export`, `export-toast`

---

## 8. Acceptance Criteria (Testable by QA Automation)

| ID | Category | Acceptance Criterion |
| :--- | :--- | :--- |
| **AC-1** | **App Launch & Demo Gallery** | Launching the app in Browser/Playwright mode renders the calibrated darkroom UI (`#1a1a1a` canvas backdrop, `#242424` panels) with zero console/page errors and automatically populates the Demo Sample Gallery (>= 6 photos) in Library Grid View (`G`), each displaying a rendered thumbnail, filename, and metadata. |
| **AC-2** | **Rust Catalog & Folder Import** | Rust backend unit/integration tests verify `import_folder` recursively imports valid JPEG/PNG images into SQLite, populates accurate `width`, `height`, `fileSize`, `format`, and `exif` fields, skips duplicate `filePath` imports on re-run, and returns valid `PhotoRecord` JSON in camelCase. |
| **AC-3** | **Grid, Loupe & Filmstrip Navigation** | Clicking photos or pressing `ArrowRight`/`ArrowLeft` updates the active selection across Grid, Right Inspector, and Filmstrip. Pressing `E` (or double-clicking a card) switches to Loupe View; pressing `G` returns to Grid View; pressing `D` opens Develop View. |
| **AC-4** | **Keyboard-First Culling** | With a photo selected, pressing `5` sets `rating = 5`, pressing `0` clears rating to `0`, pressing `P` sets `flag = "pick"`, pressing `X` sets `flag = "reject"` (visually dimming the card), pressing `U` resets `flag = "none"`, and pressing `6`–`9` toggles color labels. All updates persist across module switches (`G` <-> `D`) and reload. |
| **AC-5** | **Library Filtering** | Applying Flag (`Picked` / `Rejected`), Minimum Star Rating (`>= 4`), Color Label, and Filename Search filters immediately narrows the visible Grid & Filmstrip cards and updates `photo-count`. Clicking `Clear Filters` restores all cataloged photos. |
| **AC-6** | **WebGL2 Real-Time Develop Canvas** | Opening Develop (`D`) renders the selected photo onto `develop-canvas` with non-blank pixel data. Adjusting any of the 10 Basic sliders (`temperature`, `tint`, `exposure`, `contrast`, `highlights`, `shadows`, `whites`, `blacks`, `vibrance`, `saturation`) immediately updates the numeric readout AND visibly changes the rendered canvas pixel values (verified via canvas pixel sampling, e.g., Exposure `+2.0` increases average pixel brightness; Saturation `-100` produces `R == G == B` grayscale). |
| **AC-7** | **Live RGB Histogram** | `develop-histogram` renders non-empty RGB distribution bars matching the active photo and visibly shifts right when `exposure` is increased (`+2.0`) and shifts left when `exposure` is decreased (`-2.0`). |
| **AC-8** | **Before / After Toggle (`\`)** | After applying edits (e.g., Exposure `+2.5`, Saturation `-100`), pressing `\` (or clicking `btn-before-after`) displays `before-badge` and renders the unmodified original pixels on `develop-canvas`. Pressing `\` again restores the edited pixels and hides `before-badge`. |
| **AC-9** | **Individual & Full Edit Reset** | Double-clicking a slider label (`slider-label-exposure`) resets only `exposure` back to `0` while keeping other sliders intact. Clicking `Reset All` (`btn-reset-edits`) resets all 10 sliders to `0`, persists the reset via `reset_photo_edits`, and restores original canvas output. |
| **AC-10** | **Non-Destructive Persistence** | Switching photos via Filmstrip in Develop and returning to a previously edited photo restores its exact saved `EditSettings` without losing edits, and switching back to Library displays an edited indicator badge while leaving the original source file untouched. |
| **AC-11** | **Full-Resolution Export (Rust & UI)** | Opening Export (`btn-open-export` or `Ctrl/Cmd+Shift+E`), selecting JPEG (with adjustable quality) or PNG, and clicking `btn-confirm-export` completes cleanly and shows `export-toast`. Rust backend tests verify `export_photo` writes a valid full-resolution JPEG/PNG to disk whose pixel values reflect the photo's persisted `EditSettings` (e.g., Saturation `-100` exports grayscale; Exposure `+2.0` exports brighter than original) while the original source file's hash/bytes remain 100% unchanged. |
| **AC-12** | **Non-Destructive Catalog Removal** | Clicking `btn-remove-photo` and confirming `confirm-remove-photo` removes the photo from the catalog and UI grid/filmstrip. Rust backend tests verify `delete_photo_from_catalog` deletes the SQLite row and cached previews while the original source file remains intact on disk. |
