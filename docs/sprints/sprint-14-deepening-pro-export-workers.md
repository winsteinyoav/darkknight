# Deepening Sprint D4 Specification (`v0.14.0`) — Pro Export Integrity, Non-Blocking Worker SuperRes, Resilient Storage & Darkroom Proofing

**Sprint Type:** **Full-Time Feature Deepening, Export Fidelity & Stability Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Spec Ready — Runs Immediately After Deepening Sprint D3 (`v0.13.0`)  
**Architect Tasks Closed:** `ARCH-025` (Non-Blocking Web Worker SuperRes & Denoise Dedupe), `ARCH-026` (16-Bit TIFF, Embedded sRGB ICC Profile & EXIF Preservation), `ARCH-027` (SQLite Corruption Recovery & Lazy IndexedDB CR3 Media Cache), `ARCH-029` (Per-Channel Histogram Clipping, 1×/2×/4× Detail Loupe & Auto Enhance Amount Slider)  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Quality & Full Regression Gate  
**Quality Gate:** Rust 16-Bit Tonal/ICC/EXIF/SQLite Tests + Vitest Worker/IDB/Proofing Suites + Playwright E2E (`AC-D4.1` through `AC-D4.8`) *(100% zero-regression across Sprint 1–10 & D1–D3)*

---

## 1. Sprint Goal & Photographer Value

Deepening Sprint D4 (`v0.14.0`) closes the final gap between a great desktop editor and a **print-house, client-delivery studio darkroom**:

1. **Print-House 16-Bit TIFF + Embedded sRGB ICC & Camera EXIF (`ARCH-026`)**: Export lossless **16-bit RGB TIFF** (`tiff16`) straight from DarkKnight's `f32` linear RAW pipeline (preserving `>= 4,000` unique tonal steps with zero 8-bit banding on sky gradients!), stamp every JPEG (`APP2`), PNG (`iCCP`), and TIFF (Tag `34675`) with a canonical **sRGB IEC61966-2.1 ICC profile** so colors match identically across macOS/Windows/web/print labs, and preserve **Camera EXIF metadata** (Make, Model, Lens, ISO, Aperture, Shutter, DateTaken) with a privacy toggle (`includeExif: true | false`).
2. **Zero-Freeze Web Worker Super Resolution (`ARCH-025`)**: Move Structure-Tensor `2×`/`4×` Super Resolution off the main UI thread into a zero-copy `Transferable` **Web Worker** with live tile progress (`0–100%`), `< 50 ms` instant Cancel (`worker.terminate()`), and deduplicated star-preserving `applyPatchNlmNightDenoise` pre-upscale denoising.
3. **Crash-Proof SQLite & Lazy IndexedDB Storage (`ARCH-027`)**: Harden desktop SQLite with `PRAGMA busy_timeout = 5000`, `PRAGMA quick_check` corruption detection + `.corrupt` quarantine + automatic `.bak` restore, and `PRAGMA optimize`; replace Browser mode's eager `loadAllImportedMediaFromIdb()` boot dump with **on-demand lazy IDB reads + bounded 8-slot RAM LRU** so importing 50 Canon `.CR3` files never stalls startup or blows browser memory!
4. **Studio-Grade Darkroom Proofing Controls (`ARCH-029`)**: Color-code Histogram shadow & highlight clipping triangles by the **exact clipped RGB channel combination** (Red/Green/Blue/Yellow/Cyan/Magenta/White), add **`1:1` / `2:1` / `4:1`** crisp nearest-neighbor pixel-peeping magnification to the Detail Loupe, and add a **`0%–150%` Auto Enhance Amount** slider right beside the detected scene pill so photographers can dial Auto Enhance up or down effortlessly.

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d4-rust-pro-export-sqlite` | **Rust Dev** | `ARCH-026` *(Rust)* + `ARCH-027` *(Rust SQLite)* | `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` *(version `0.14.0`; add `flate2` / `tiff` if needed)*<br>`src-tauri/src/models/catalog.rs` *(add `ExportFormat::Tiff16` → `"tiff16"` + `#[serde(default = "default_true")] pub include_exif: bool` on `ExportOptions` & `BatchExportOptions`)*<br>`src-tauri/src/imaging/metadata_inject.rs` *(new, `< 350 LOC` — embedded sRGB IEC61966-2.1 ICC profile + JPEG `APP2`/`APP1`, PNG `iCCP`/`eXIf`, and 16-bit RGB TIFF Tag `34675` + EXIF writer)*<br>`src-tauri/src/imaging/{mod.rs, export.rs, pipeline.rs}` *(true `f32 → u16` 16-bit TIFF export path + metadata/ICC injection)*<br>`src-tauri/src/db/mod.rs` *(`PRAGMA busy_timeout = 5000`, `PRAGMA quick_check` + `.corrupt` quarantine + `.bak` recovery + `optimize_catalog()`)*<br>`src-tauri/tests/backend_integration_tests.rs` |
| **Branch B**<br>`deep/d4-worker-superres-lazy-idb` | **Frontend Dev 1** | `ARCH-025` + `ARCH-027` *(Browser IDB)* | `src/engine/workers/superRes.worker.ts` *(new — zero-copy `Transferable` worker with per-tile progress)*<br>`src/engine/superResWorkerClient.ts` *(new — `cancel()` via `worker.terminate()` `< 50 ms` + jsdom sync fallback)*<br>`src/engine/superResEngine.ts` *(delete stale 92-LOC Sprint 10 `applyMultiScaleNightDenoise`, delegate directly to `applyPatchNlmNightDenoise` in `nightDenoise.ts`, accept progress callback)*<br>`src/components/SuperResolutionModal.tsx` *(wire worker client + `super-res-progress-bar`, `super-res-progress-label`, `btn-cancel-super-res`)*<br>`src/services/backend/{browserCr3Import.ts, browserState.ts, browserCatalog.ts}` *(lazy on-demand IDB reads + bounded `<= 8` RAM LRU + quota telemetry)*<br>`src/engine/__tests__/superResWorker.test.ts` *(new)* |
| **Branch C**<br>`deep/d4-proofing-amount-export-ui` | **Frontend Dev 2** | `ARCH-029` + `ARCH-026` *(Frontend Export UI)* | `package.json` *(version `0.14.0`)*<br>`src/types/{ipc.ts, studio.ts, darkknight.ts}` *(add `"tiff16"` to `ExportFormat`, `includeExif?: boolean`, `ClipChannelColor`, `DetailLoupeZoom = 1 \| 2 \| 4`)*<br>`src/services/backend/{browserExport.ts, tauriClient.ts}` *(pass `includeExif` & `"tiff16"` to Tauri IPC; Browser `.tif` export blob fallback)*<br>`src/components/Histogram.tsx` *(per-channel RGB/Y/C/M/W color-coded clipping triangles)*<br>`src/components/DetailLoupePreview.tsx` *(`1:1` / `2:1` / `4:1` nearest-neighbor magnification switcher)*<br>`src/store/{DevelopContext.tsx, developWorkflowActions.ts}` *(`autoEnhanceAmount` `0–150%` interpolation + single History commit)*<br>`src/components/DevelopPanel.tsx` *(`slider-auto-enhance-amount` right beside `auto-enhance-scene-pill`)*<br>`src/components/BatchExportModal.tsx` *(`export-format-tiff16` + `toggle-export-include-exif`)*<br>`src/styles/sprint14-proofing.css` *(new)*<br>`src/components/__tests__/proofingControls.test.tsx` *(new)* |

### Post-Merge Integration Wiring (Tiny ~6-Line Verification After Merging A + B + C)
1. Import `src/styles/sprint14-proofing.css` in `src/main.tsx`.
2. Confirm `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json` all match `"0.14.0"`.
3. Run `npx tsc --noEmit`, `npm test`, `npm run bench`, `npm run build`, and full Playwright E2E suite across Sprint 1–10 + D1–D4.

---

## 3. Frozen Data Contract & Technical Specifications

### 3.1 Export IPC Additions (`src/types/ipc.ts` & `src-tauri/src/models/catalog.rs`)

```ts
export type ExportFormat = "jpeg" | "png" | "webp" | "tiff16";

export interface ExportOptions {
  format: ExportFormat;
  quality: number;                    // 1..=100 (JPEG/WebP; ignored for PNG & TIFF 16-bit)
  outputPath: string;
  watermark?: ExportWatermark | null;
  includeExif?: boolean;              // default true (Rust: #[serde(default = "default_true")])
}

// Same optional field added to BatchExportOptions:
// format: ExportFormat;
// includeExif?: boolean;             // default true
```

### 3.2 Branch A — 16-Bit TIFF, ICC/EXIF Metadata Injection & SQLite Hardening

1. **16-Bit Full-Precision TIFF Export (`ExportFormat::Tiff16`, `imaging/export.rs` & `pipeline.rs`)**:
   - Bypass 8-bit truncation when `format == ExportFormat::Tiff16`: run the `f32` linear/filmic pipeline end-to-end and quantize directly to **`u16` (`(c.clamp(0.0, 1.0) * 65535.0).round() as u16`)** (RGB 16-bit per channel = 48-bit RGB TIFF!).
   - Encode valid uncompressed (or Deflate/LZW) Baseline 16-bit RGB TIFF (`BitsPerSample = [16, 16, 16]`, `PhotometricInterpretation = 2 (RGB)`, `SamplesPerPixel = 3`), writing **Tag `34675` (`ICCProfile`)** with the embedded sRGB IEC61966-2.1 ICC profile and optional EXIF tags (`Make`, `Model`, `DateTime`, `ExifIFD` with `ISO`, `ExposureTime`, `FNumber`, `FocalLength`, `LensModel`) when `include_exif == true`.
   - Quantitative guarantee: exporting a smooth 14-bit linear gradient produces **`>= 4,000` unique 16-bit tonal levels** (vs `<= 256` on 8-bit!).
2. **Embedded sRGB ICC Profile & EXIF Preservation (`src-tauri/src/imaging/metadata_inject.rs`, `< 350 LOC`)**:
   - Embed a compact valid **sRGB IEC61966-2.1 ICC v2.1 profile** byte slice (`<= 3.5 KB`) directly in `metadata_inject.rs`.
   - **JPEG**: Insert `APP2` (`FF E2`, `"ICC_PROFILE\0\x01\x01"` + ICC bytes) immediately after `SOI` (`FF D8`) on EVERY JPEG export; when `include_exif == true`, also insert valid `APP1` (`FF E1`, `"Exif\0\0"` + TIFF IFD0/ExifIFD containing Make, Model, Lens, ISO, Shutter, Aperture, FocalLength, DateTimeOriginal). When `include_exif == false`, strip `APP1` EXIF cleanly while retaining the sRGB `APP2` ICC profile!
   - **PNG**: Insert valid zlib-compressed **`iCCP`** chunk (`"sRGB IEC61966-2.1\0\0"` + zlib ICC bytes) right after `IHDR` with valid CRC-32; when `include_exif == true`, insert valid **`eXIf`** chunk containing the TIFF EXIF payload (with CRC-32); omit `eXIf` when `include_exif == false`.
3. **SQLite Resilience Hardening (`src-tauri/src/db/mod.rs`)**:
   - Immediately upon opening `catalog.db`, apply:
     - `PRAGMA busy_timeout = 5000;`
     - `PRAGMA synchronous = NORMAL;`
     - `PRAGMA foreign_keys = ON;`
   - Run `PRAGMA quick_check(1);`:
     - If the result is NOT `"ok"` (or open returns `SQLITE_CORRUPT`/`SQLITE_NOTADB`):
       1. Close connection and rename damaged file to `catalog.db.corrupt.<timestamp>`.
       2. Search for the most recent valid `catalog.db.v*.bak` backup and copy it into `catalog.db` (re-verifying `quick_check`); if no valid backup exists, initialize a clean empty catalog so DarkKnight **NEVER crashes on startup**!
   - Expose `CatalogDb::optimize(&self) -> Result<(), String>` executing `PRAGMA optimize;` for clean index statistics on shutdown/idle.

---

### 3.3 Branch B — Non-Blocking Worker SuperRes & Lazy IndexedDB Media Cache

1. **Web Worker Architecture (`src/engine/workers/superRes.worker.ts` & `superResWorkerClient.ts`)**:
   - Main thread sends `{ id, width, height, buffer: inputRgba.buffer, options }` via `worker.postMessage(msg, [inputRgba.buffer])` (zero-copy `Transferable`!).
   - Worker runs `runStructureTensorSuperRes` tile-by-tile, posting `{ id, type: "progress", percent: Math.round((completed / total) * 100), completedTiles, totalTiles }` after every tile, and finally transferring `{ id, type: "done", width, height, buffer: outRgba.buffer, durationMs }` back zero-copy!
   - **`cancel()` Guarantee**: Calling `cancel()` immediately executes `worker.terminate()`, rejects with a clean `SuperResCancelledError`, and resets modal UI in **`< 50 ms`** with zero leaked workers!
   - **Test/Fallback Safety**: When `typeof Worker === "undefined"` (e.g., Vitest jsdom), `superResWorkerClient` transparently runs the exact same chunked async path emitting identical progress callbacks!
2. **Pre-Upscale Denoise Deduplication (`src/engine/superResEngine.ts`)**:
   - Delete the stale 92-LOC Sprint 10 `applyMultiScaleNightDenoise` duplicate completely; delegate pre-upscale denoising directly to D1's star-preserving `applyPatchNlmNightDenoise` (`src/engine/nightDenoise.ts`).
3. **Live Progress & Cancel UI (`SuperResolutionModal.tsx`)**:
   - While upscaling is active, render `data-testid="super-res-progress-bar"` (`aria-valuenow={percent}`), `data-testid="super-res-progress-label"` (e.g. `"Upscaling tiles… 62%"`), and enabled `data-testid="btn-cancel-super-res"` that aborts cleanly without adding a partial photo to the catalog.
4. **Lazy IndexedDB CR3 Media Cache (`browserCr3Import.ts`, `browserState.ts`, `browserCatalog.ts`)**:
   - Remove the eager `loadAllImportedMediaFromIdb()` boot dump completely—boot now reads ONLY lightweight JSON metadata, loading imported `.CR3`/local preview blobs **lazily on demand** from IndexedDB by `photoId`!
   - Enforce a strict bounded in-memory LRU (`MAX_IMPORTED_RAM_PREVIEWS = 8`) evicting least-recently-used decoded previews from RAM (while retaining them safely in IDB for instant reload!).
   - Catch IndexedDB `QuotaExceededError`, surface a clear non-blocking warning toast, and expose `getImportedMediaCacheStats()` (`{ ramCount, maxRam: 8, idbStoredCount }`) for automated tests!

---

### 3.4 Branch C — Per-Channel Clipping Triangles, 1×/2×/4× Detail Loupe, Auto Enhance Amount & Pro Export UI

1. **Per-Channel Color-Coded Histogram Clipping Triangles (`Histogram.tsx`)**:
   - Inspect `histogram.r`, `histogram.g`, `histogram.b`:
     - Channel `c` clips highlights if `(bins[254] + bins[255]) / totalPixels >= 0.001` (or `> 0` pixels at `255`).
     - Channel `c` clips shadows if `(bins[0] + bins[1]) / totalPixels >= 0.001` (or `> 0` pixels at `0`).
   - Map 3-bit `(R, G, B)` clipping state to exact standard channel colors:
     - `(1,1,1)` → `"white"` (`#f0f0f0`)
     - `(1,0,0)` → `"red"` (`#e04848`)
     - `(0,1,0)` → `"green"` (`#4cb866`)
     - `(0,0,1)` → `"blue"` (`#4a89dc`)
     - `(1,1,0)` → `"yellow"` (`#e0c83c`)
     - `(0,1,1)` → `"cyan"` (`#3cc4c4`)
     - `(1,0,1)` → `"magenta"` (`#d455a8`)
     - `(0,0,0)` → `"none"` (muted inactive gray `#555555`)
   - Expose `data-shadow-clip-color={shadowColor}` on `btn-clip-shadows` and `data-highlight-clip-color={highlightColor}` on `btn-clip-highlights`, plus descriptive tooltips (e.g., `"Highlight Clipping: Red + Green (Yellow) — Press J"`).
2. **`1:1` / `2:1` / `4:1` Detail Loupe Magnification (`DetailLoupePreview.tsx`)**:
   - Add compact segmented magnification pills inside the Detail Loupe header:
     - `1:1` (`data-testid="btn-loupe-zoom-1x"`), `2:1` (`data-testid="btn-loupe-zoom-2x"`), `4:1` (`data-testid="btn-loupe-zoom-4x"`).
   - At `2:1` and `4:1`, crop a `1/zoom` window centered on `detailLoupeCenter` and draw with **`ctx.imageSmoothingEnabled = false`** (razor-sharp nearest-neighbor pixel magnification so photographers see exact individual sensor noise pixels and star PSFs!).
   - Expose `data-loupe-zoom="1" | "2" | "4"` on `detail-loupe-canvas`.
3. **Auto Enhance Intensity / Amount Slider (`0%–150%`, `DevelopPanel.tsx` + `DevelopContext.tsx`)**:
   - When `Auto Enhance` runs, cache `autoEnhanceBaselineEdits` (pre-Auto edits) and `autoEnhanceTargetEdits` (`100%` Auto Enhance result) and set `autoEnhanceAmount = 100`.
   - Render **`slider-auto-enhance-amount`** (`0`–`150`, step `5`, readout **`slider-value-auto-enhance-amount`** `"100%"`) right beneath/beside `auto-enhance-scene-pill`!
   - Scrubbing `amount` linearly interpolates every numeric Auto Enhance field (`baseline + (target - baseline) * (amount / 100)`, clamped to valid bounds): `0%` = exact pre-Auto baseline, `100%` = exact Auto Enhance, `150%` = 1.5× punchier—updating WebGL2 at 60fps and committing ONE `"Auto Enhance Amount X%"` History step on release!
4. **Pro Export UI (`BatchExportModal.tsx`)**:
   - Add **`TIFF 16-bit`** format button (`data-testid="export-format-tiff16"`) alongside `JPEG`, `PNG`, and `WebP` (automatically swaps filename extension to `.tif` and disables Quality slider since 16-bit TIFF is lossless!).
   - Add **`Include Camera EXIF & sRGB ICC Profile`** checkbox (`data-testid="toggle-export-include-exif"`, default `true`) passed cleanly into `export_photo` / `export_batch`.

---

## 4. Required `data-testid` Hooks (D4 Additions)

*(All Sprint 1–10 & D1–D3 `data-testid`s MUST remain 100% intact.)*
- **Worker SuperRes Progress (Branch B)**: `super-res-progress-bar`, `super-res-progress-label`, `btn-cancel-super-res`
- **Histogram Clipping Colors (Branch C)**: attributes `data-shadow-clip-color` on `btn-clip-shadows` and `data-highlight-clip-color` on `btn-clip-highlights`
- **Detail Loupe Zoom (Branch C)**: `btn-loupe-zoom-1x`, `btn-loupe-zoom-2x`, `btn-loupe-zoom-4x`, plus `data-loupe-zoom="1" | "2" | "4"` on `detail-loupe-canvas`
- **Auto Enhance Amount (Branch C)**: `slider-auto-enhance-amount`, `slider-value-auto-enhance-amount`
- **Pro Export UI (Branch C)**: `export-format-tiff16`, `toggle-export-include-exif`

---

## 5. Acceptance Criteria (`AC-D4.1` through `AC-D4.8`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D4.1** | **A** | **Rust 16-Bit TIFF Tonal Fidelity (`ARCH-026`)** | Rust integration test exporting a synthetic 14-bit linear gradient via `ExportFormat::Tiff16` produces a valid 16-bit RGB TIFF (`BitsPerSample = [16,16,16]`) containing **`>= 4,000` unique 16-bit tonal levels** (zero 8-bit quantization) while keeping source bytes immutable. |
| **AC-D4.2** | **A** | **Rust Embedded sRGB ICC Profile & EXIF Toggle (`ARCH-026`)** | Rust integration tests verify: (a) exported JPEG contains valid `APP2` `"ICC_PROFILE"` + `APP1` `"Exif"` with camera Make/Model/ISO; (b) exported PNG contains valid `iCCP` + `eXIf` chunks with valid CRC-32; (c) exported TIFF contains Tag `34675` ICC + EXIF; (d) setting `include_exif: false` strips EXIF cleanly from JPEG/PNG/TIFF while retaining the sRGB ICC profile. |
| **AC-D4.3** | **A** | **Rust SQLite Corruption Self-Healing (`ARCH-027`)** | Rust integration test corrupting `catalog.db` with garbage bytes proves `CatalogDb::open` detects corruption via `PRAGMA quick_check`, quarantines the damaged file to `catalog.db.corrupt.*`, restores from the latest valid `.bak` (or cleanly re-initializes if no backup exists), and succeeds without panicking. |
| **AC-D4.4** | **B** | **Non-Blocking Worker SuperRes, Cancel & Denoise Dedupe (`ARCH-025`)** | `superResEngine.ts` has 0 duplicate `applyMultiScaleNightDenoise` implementations (delegates to `applyPatchNlmNightDenoise`). `superResWorker.test.ts` + Playwright verify live `super-res-progress-bar` updates during `2×` upscale, `btn-cancel-super-res` aborts cleanly (`< 50 ms`) without adding a photo, and completing upscale adds the enhanced photo without freezing UI frames. |
| **AC-D4.5** | **B** | **Lazy IndexedDB CR3 Cache & 8-Slot RAM LRU (`ARCH-027`)** | Booting Browser mode performs **0** eager full-table IDB preview dumps (`loadAllImportedMediaFromIdb` removed); importing 12 synthetic `.CR3` previews keeps `ramCount <= 8` in memory via LRU eviction while lazily reloading evicted items cleanly from IndexedDB on demand! |
| **AC-D4.6** | **C** | **Per-Channel Color-Coded Histogram Clipping (`ARCH-029`)** | On a red-clipped or warm-pushed photo (`exposure +3.5`, `temperature +100`), `btn-clip-highlights` sets `data-highlight-clip-color` to `"red"` / `"yellow"` / `"white"` matching the exact clipped channel combination (verified across all 7 RGB combinations in `proofingControls.test.tsx` + Playwright E2E!). |
| **AC-D4.7** | **C** | **1×/2×/4× Detail Loupe & `0%–150%` Auto Enhance Amount (`ARCH-029`)** | Clicking `btn-loupe-zoom-2x` and `btn-loupe-zoom-4x` updates `data-loupe-zoom` (`"2"`, `"4"`) and renders crisp nearest-neighbor zoomed pixels on `detail-loupe-canvas`. After clicking `btn-auto-enhance`, `slider-auto-enhance-amount` appears at `100%`; sliding to `0%` restores pre-Auto slider values cleanly, and sliding to `150%` amplifies the Auto Enhance delta proportionally in one undoable History step! |
| **AC-D4.8** | **C + All** | **Pro Export UI (`tiff16` + EXIF Toggle) & Zero Regressions** | In `export-modal`, clicking `export-format-tiff16` updates filename to `.tif`, disables JPEG quality slider, exposes `toggle-export-include-exif` (default checked), and completes export cleanly with `export-toast`. After merging A + B + C: `tsc --noEmit` (0 errors), 100% Vitest + quality + perf tests green, Vite build green, and **100% pass across all Sprint 1–10 + D1–D4 Playwright E2E tests** with 0 console/page errors! |
