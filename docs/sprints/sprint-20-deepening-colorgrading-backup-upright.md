# Deepening Sprint D10 Specification (`v0.20.0` Milestone) — True 3-Way Color Grading, Catalog Backup & Batch XMP, Directional Spot Heal + Auto Upright & Sub-595-LOC Polish (`ARCH-042`–`ARCH-045`)

**Sprint Type:** **Milestone Feature Deepening, Colorist Craft, Catalog Safety & Zero-GC Performance Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Spec Locked — Runs Immediately After Deepening Sprint D9 (`v0.19.0` — 105/105 E2E, 74/74 Live Chromium WebGL2 GPU Parity Gate)  
**Architect Tasks Closed:** `ARCH-042` (True 3-Way Color Grading + Blending & Per-Zone Luminance, 78-Vector GPU/TS/Rust Parity), `ARCH-043` (One-Click Catalog Backup/Restore + Batch XMP Sidecar Export), `ARCH-044` (Seamless 8-Point Directional Spot Heal + 1-Click Auto Upright Keystone Solver), `ARCH-045` (Zero-GC Pooled Scratch Buffers + Sub-595-LOC Modularity Across Entire Repo)  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Milestone Gate  
**Quality Gate:** Live Chromium WebGL2 78-Vector GPU Parity (`<= 3/255`) + Rust/TS 78-Vector Parity (`<= 2/255`) + Rust `VACUUM INTO` Backup/Restore & Batch XMP Tests + Zero-Stderr Vitest + Playwright Milestone E2E (`AC-D10.1` through `AC-D10.8`)

---

## 1. Milestone Goal & Photographer Value (`v0.20.0`)

Milestone release **`v0.20.0`** completes DarkKnight's transformation into a flagship local-first desktop RAW photo editor with four deeply crafted pro-photographer pillars:

1. **True 3-Way Color Grading (`ARCH-042`)**: Upgrade Split Toning into full studio **3-Way Color Grading** — independent **Shadows**, **Midtones**, and **Highlights** color wheels, **Blending** (`0..100`, default `50`), **Balance** (`-100..+100`), and per-zone **Luminance** (`-100..+100`) — engineered with exact mathematical identity at defaults (`midtoneSat = 0, lum = 0, blending = 50`) so all 74 legacy golden vectors stay bit-for-bit preserved alongside 4 new 3-Way vectors (**78/78 3-way parity**).
2. **One-Click Catalog Backup / Restore & Batch XMP Sidecars (`ARCH-043`)**: Give photographers total peace of mind with atomic SQLite `VACUUM INTO` + `PRAGMA quick_check(1)` verified backups & safe rollback restores on Desktop, validated `.dkcatalog.json` export/restore via `storageGuard.ts` in Browser mode, and one-click **Batch XMP Sidecar Export** (`export_xmp_sidecars_batch`) for multi-selected or entire shoots.
3. **Seamless 8-Point Directional Spot Heal & 1-Click "Auto Upright" (`ARCH-044`)**: Eliminate faint circular rim seams on angled sky/skin gradients via angular-weighted 8-point directional healing, and add a `< 4 ms` **Auto Upright** (`btn-auto-upright`) vertical convergence solver that levels converging skyscraper verticals in one click.
4. **Zero-GC Pooled Scratch Buffers & Sub-595-LOC Repo Hygiene (`ARCH-045`)**: Eliminate `35–70 MB/s` transient TypedArray GC churn during Detail Loupe scrubbing via a reusable scratch buffer pool, and slim `PointCurveEditor.tsx`, `KeyboardShortcuts.ts`, and `LibraryGrid.tsx` so **every non-fixture production file across the ENTIRE repo stays `< 595 LOC`!**

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d10-rust-3way-backup-batchxmp` | **Rust Dev** | `ARCH-042` *(Rust)* + `ARCH-043` *(Rust)* + `ARCH-044` *(Rust Spot)* | `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` *(version `0.20.0`)*<br>`src-tauri/src/models/{edits.rs, catalog.rs}` *(6 new 3-Way fields with `default_fifty` on `split_blending`; `CatalogBackupResult`, `CatalogRestoreResult`, `BatchXmpExportResult`)*<br>`src-tauri/src/imaging/{color_math.rs, mastery.rs, pipeline.rs, pipeline_hdr16.rs}` *(3-Way Color Grading + 8-point directional Spot Heal)*<br>`src-tauri/src/db/{backup.rs, mod.rs}` *(`backup_catalog` via `VACUUM INTO` + `quick_check(1)`, `restore_catalog` with pre-swap `.bak` safety backup)*<br>`src-tauri/src/commands/{mod.rs, catalog.rs, studio.rs}` + `src-tauri/src/lib.rs` *(register IPC Commands **#36 `backup_catalog`**, **#37 `restore_catalog`**, **#38 `export_xmp_sidecars_batch`**)*<br>`src-tauri/tests/{backend_integration_tests.rs, parity_tests.rs}` *(Does NOT edit `shared/pipeline_golden_vectors.json`!)* |
| **Branch B**<br>`deep/d10-webgl-3way-upright-pool` | **Frontend Dev 1** | `ARCH-042` *(WebGL2/TS + 78 Vectors)* + `ARCH-044` *(WebGL2/TS + Auto Upright)* + `ARCH-045` *(Buffer Pool)* | `package.json` *(version `0.20.0`)*<br>`src/types/{editSchema.ts, edits.ts, editsPrimitives.ts}` *(add 6 3-Way Color Grading fields with defaults & clamping)*<br>`src/engine/shaders/{colorPass.frag.ts, spatialDisplayPass.frag.ts}`, `src/engine/webglUniformBinders.ts`, `src/engine/pipeline/{color.ts, mastery.ts, spatial.ts, index.ts}`, `src/engine/colorGradingMath.ts` *(3-Way Color Grading + 8-point directional Spot Heal)*<br>`src/engine/autoStraighten.ts`, `src/engine/__tests__/autoStraighten.test.ts` *(add `< 4 ms` `detectVerticalKeystone(rgba, w, h)`)*<br>`src/components/LensCorrectionsPanel.tsx` *(add `btn-auto-upright` wired to `detectVerticalKeystone`)*<br>`src/engine/scratchBufferPool.ts` *(new, `< 120 LOC`)* + `src/engine/nightDenoise.ts` + `src/components/DetailLoupePreview.tsx` *(zero-GC pooled buffers)*<br>`shared/pipeline_golden_vectors.json` *(expand `74 → 78` canonical vectors adding 4 3-Way Color Grading vectors)*<br>`src/engine/__tests__/parity.test.ts` & `tests/e2e/webglParity.spec.ts` *(78/78 TS & Live WebGL2 GPU parity gate!)* |
| **Branch C**<br>`deep/d10-3way-ui-backup-modal-modular` | **Frontend Dev 2** | `ARCH-042` *(UI)* + `ARCH-043` *(Frontend)* + `ARCH-045` *(Sub-595-LOC Splits)* | **ZERO overlap with Branch A or Branch B!**<br>`src/types/ipc.ts` *(add `CatalogBackupResult`, `CatalogRestoreResult`, `BatchXmpExportResult`, `DkCatalogBackupFile`)*<br>`src/services/backend/{types.ts, browserStudio.ts, browserXmp.ts, tauriClient.ts}` *(implement `backupCatalog`, `restoreCatalog` validated via `storageGuard.ts`, and `exportXmpSidecarsBatch`)*<br>`src/components/{ColorWheelControl.tsx, ColorGradingPanel.tsx}` *(true 3-Way Shadows/Midtones/Highlights wheels + `wheel-midtones`, `slider-splitBlending`, `slider-splitShadowLum`, `slider-splitMidtoneLum`, `slider-splitHighlightLum`)*<br>`src/components/CatalogBackupModal.tsx` *(new, `< 300 LOC` — backup, restore & batch XMP UI)* + `src/components/TopBar.tsx` *(`btn-open-catalog-backup`)* + `src/store/UiContext.tsx` + `src/App.tsx`<br>`src/components/PointCurveSvgCanvas.tsx` *(new, `< 280 LOC`)* + `src/components/PointCurveEditor.tsx` *(`< 500 LOC`)*<br>`src/components/shortcutActions.ts` *(new, `< 260 LOC`)* + `src/components/KeyboardShortcuts.ts` *(`< 450 LOC`)*<br>`src/components/PhotoGridCard.tsx` *(new, `< 280 LOC`)* + `src/components/LibraryGrid.tsx` *(`< 500 LOC`)*<br>`src/styles/sprint20-milestone.css` *(new)* + `src/components/__tests__/sprint20Milestone.test.tsx` *(new)* |

---

## 3. Exact Mathematical & IPC Specifications

### 3.1 True 3-Way Color Grading (`ARCH-042` — 3-Way Parity & Exact Legacy Identity)

> **CRITICAL RUST NOTE:** `split_blending` MUST use `#[serde(default = "default_fifty")]` (`50.0`), NOT `0.0`! All other 5 new fields default to `0.0`.
> **NOTE ON TYPES:** Check `src-tauri/src/models/edits.rs` types for `split_highlight_hue`/`split_shadow_sat`/`split_balance` (`f64` vs `i32`!) and keep the 6 new fields consistent (`f64` or `i32` — `f64` is safest for JSON float/int compatibility, and UI sliders always emit integer values via `Math.round()`!).

```ts
// Added to EditSettings (Sprint D10):
splitMidtoneHue: number;   // 0..360, default 0
splitMidtoneSat: number;   // 0..100, default 0
splitShadowLum: number;    // -100..100, default 0
splitMidtoneLum: number;   // -100..100, default 0
splitHighlightLum: number; // -100..100, default 0
splitBlending: number;     // 0..100, default 50 (Rust: default_fifty)
```

**Exact Formula (GLSL, TS & Rust Parity):**
1. Skip cleanly if `splitShadowSat == 0 && splitMidtoneSat == 0 && splitHighlightSat == 0 && splitShadowLum == 0 && splitMidtoneLum == 0 && splitHighlightLum == 0`.
2. Compute Rec.709 luminance `lum = 0.2126*r + 0.7152*g + 0.0722*b`.
3. Compute balance pivot & blending half-span:
   - `pivot = 0.5 - (splitBalance / 100.0) * 0.35`
   - `halfSpan = 0.05 + (splitBlending / 100.0) * 0.40` *(At `splitBlending == 50`, `halfSpan == 0.25` — **exact bit-for-bit match** with legacy Sprint 4 Split Toning!)*
   - `shadowWeight    = smoothstep(min(1.0, pivot + halfSpan), max(0.0, pivot - halfSpan), lum)`
   - `highlightWeight = 1.0 - shadowWeight`
   - `midtoneWeight   = clamp(4.0 * shadowWeight * highlightWeight, 0.0, 1.0)` *(0 at pure blacks/whites, peaks cleanly at `1.0` at `lum == pivot`!)*
4. **Chroma Tinting**:
   - Shadows (when `splitShadowSat > 0`): `rgb = mix(rgb, rgb * (0.65 + 0.70 * shadowTintRgb), (splitShadowSat / 100.0) * 0.45 * shadowWeight)`
   - Highlights (when `splitHighlightSat > 0`): `rgb = mix(rgb, mix(rgb, highlightTintRgb, 0.45), (splitHighlightSat / 100.0) * 0.45 * highlightWeight)`
   - Midtones (when `splitMidtoneSat > 0`): `rgb = mix(rgb, mix(rgb, midtoneTintRgb, 0.40), (splitMidtoneSat / 100.0) * 0.45 * midtoneWeight)`
5. **Per-Zone Luminance** (when any `split*Lum != 0`):
   - `lumDelta = (splitShadowLum / 100.0) * 0.22 * shadowWeight + (splitMidtoneLum / 100.0) * 0.22 * midtoneWeight + (splitHighlightLum / 100.0) * 0.22 * highlightWeight`
   - `rgb = clamp(rgb + vec3(lumDelta), 0.0, 1.0)`

### 3.2 Seamless 8-Point Directional Spot Heal & Auto Upright (`ARCH-044`)
- **8-Point Directional Spot Heal**: Around each Heal spot (`mode === "heal"`), sample 8 evenly spaced rim angles `θ_k = k * 45°` (`k = 0..7`) at radius `1.05 * s.radius` (aspect-corrected matching existing spot distance!) around both target and source. Weight each rim delta `delta_k = tgtRim_k - srcRim_k` by angular proximity to pixel direction `dirP = normalize((dx, dy))` (fallback `0.25` uniform weight near center `r < 1e-4`): `w_k = pow(max(0.0, dot(dirP, dir_k)) * 0.5 + 0.5, 2.0)`. Compute `localShift = sum(w_k * delta_k) / sum(w_k)` and apply `patchRgb = clamp(srcRgb + localShift * 0.80, 0.0, 1.0)`.
- **Auto Upright (`detectVerticalKeystone(rgba, w, h)`, `< 4 ms`)**: On the `160×120` Scharr gradient field, collect strong near-vertical edges (`|angleFromVertical| <= 18°`, `mag > 0.10`) in the left (`x < 0.42w`) vs right (`x > 0.58w`) regions. Compute magnitude-weighted dominant tilts `tiltLeft` and `tiltRight`, then `perspectiveVertical = clamp(Math.round((tiltLeft - tiltRight) * 4.5), -65, 65)` (returning `0` when edge support is weak).

### 3.3 Catalog Backup / Restore & Batch XMP IPC Contract (`ARCH-043`, Commands #36–#38)
| # | Command | Rust Params | JS Payload | Return Type |
| :- | :--- | :--- | :--- | :--- |
| 36 | `backup_catalog` | `dest_path: String` | `{ destPath: string }` | `CatalogBackupResult` (`backupPath`, `photoCount`, `fileSize`, `verifiedOk`) |
| 37 | `restore_catalog` | `source_path: String` | `{ sourcePath: string }` | `CatalogRestoreResult` (`restoredFrom`, `safetyBackupPath`, `photoCount`) |
| 38 | `export_xmp_sidecars_batch` | `photo_ids: Vec<String>` | `{ photoIds: string[] }` | `BatchXmpExportResult` (`totalCount`, `succeededCount`, `failedCount`, `items`) |

---

## 4. Required `data-testid` Hooks (D10 Additions)

*(All Sprint 1–10 & D1–D9 `data-testid`s MUST remain 100% intact.)*
- **3-Way Color Grading (Branch C)**:
  - `wheel-midtones` (interactive Midtones hue/saturation wheel alongside Shadows & Highlights)
  - `slider-splitBlending`, `slider-value-splitBlending`, `slider-label-splitBlending`
  - `slider-splitShadowLum`, `slider-value-splitShadowLum`, `slider-splitMidtoneLum`, `slider-value-splitMidtoneLum`, `slider-splitHighlightLum`, `slider-value-splitHighlightLum`
- **Catalog Backup & Batch XMP Modal (Branch C)**:
  - `btn-open-catalog-backup`, `catalog-backup-modal`, `btn-export-catalog-backup`, `btn-restore-catalog-backup`, `input-restore-catalog-file`, `btn-export-batch-xmp`, `catalog-backup-status`
- **Auto Upright (Branch B)**:
  - `btn-auto-upright` (inside `panel-lens-corrections` beside Perspective sliders)

---

## 5. Acceptance Criteria (`AC-D10.1` through `AC-D10.8`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D10.1** | **A** | **Rust 3-Way Color Grading & 78-Vector Parity** | Rust tests verify legacy Sprint 1–D9 `EditSettings` JSON deserializes with `splitBlending == 50.0` and all 5 other 3-Way fields `0.0` (exact bit-for-bit identity on legacy 74 vectors!), and `parity_tests.rs` passes **78/78** vectors (including Midtone tint, Blending `0`/`100`, and per-zone Luminance) within `<= 2/255`. |
| **AC-D10.2** | **A** | **Rust `VACUUM INTO` Backup/Restore & Batch XMP** | Rust integration tests verify: (a) `backup_catalog` creates a `PRAGMA quick_check(1) == "ok"` verified SQLite copy; (b) `restore_catalog` rejects corrupt/non-SQLite files without touching live DB and cleanly restores valid backups after creating a safety `.bak`; (c) `export_xmp_sidecars_batch` writes valid `.xmp` sidecars for N photos while leaving source images immutable. |
| **AC-D10.3** | **B** | **78/78 Live Chromium WebGL2 GPU Parity Gate** | `shared/pipeline_golden_vectors.json` expands `74 → 78` vectors; both `parity.test.ts` (TS CPU `<= 2/255`) and `tests/e2e/webglParity.spec.ts` (real Chromium WebGL2 GLSL `<= 3/255`) pass **78/78** in `< 8 s`! |
| **AC-D10.4** | **B + A** | **8-Point Directional Spot Heal & Auto Upright** | Unit tests verify 8-point directional Spot Heal reduces rim-boundary error on a synthetic angled linear gradient by `>= 40%` vs 4-tap constant offset; `detectVerticalKeystone` recovers synthetic converging building verticals (`±10°`) in `< 4 ms` and returns `0` on flat/empty images; clicking `btn-auto-upright` in `panel-lens-corrections` updates `slider-perspectiveVertical` cleanly in 1 undoable History step! |
| **AC-D10.5** | **B** | **Zero-GC Pooled Scratch Buffers (`ARCH-045`)** | `scratchBufferPool.ts` reuses pre-allocated `Float32Array`/`Uint8ClampedArray` buffers across repeated `DetailLoupePreview` & `applyPatchNlmNightDenoise` frames (unit test asserts **0 new buffer allocations** after warmup across 20 consecutive frames!). |
| **AC-D10.6** | **C** | **3-Way Color Grading UI (`wheel-midtones`, Blending & Lum)** | `panel-color-grading` renders `wheel-midtones`, `slider-splitBlending` (`50`), `slider-splitShadowLum`, `slider-splitMidtoneLum`, and `slider-splitHighlightLum`. Adjusting Midtones tint & `slider-splitHighlightLum = +80` visibly updates `develop-canvas`, persists across reload, and `btn-reset-grading` resets all 3-Way fields cleanly (including `splitBlending → 50`)! |
| **AC-D10.7** | **C** | **Catalog Backup / Restore & Batch XMP UI (`ARCH-043`)** | Clicking `btn-open-catalog-backup` opens `catalog-backup-modal`; `btn-export-catalog-backup` generates a valid `.dkcatalog.json` backup confirming via `catalog-backup-status`/toast; importing a corrupt JSON rejects gracefully without altering catalog; importing a valid backup restores ratings/edits cleanly; `btn-export-batch-xmp` exports sidecars for all selected/catalog photos cleanly! |
| **AC-D10.8** | **All** | **Sub-595-LOC Repo Milestone & Zero-Regression Gate (`v0.20.0`)** | `PointCurveEditor.tsx`, `KeyboardShortcuts.ts`, and `LibraryGrid.tsx` drop `< 500 LOC` so **EVERY non-fixture production file across `src/` and `src-tauri/src/` is `< 595 LOC`**; manifests synced to `"0.20.0"`; `tsc --noEmit` (0 errors), 100% Vitest (0 stderr), 78/78 Live WebGL2 GPU parity, Vite build, `npm run bench`, and **100% pass across all Sprint 1–D10 Playwright E2E tests** with 0 console/page errors! |
