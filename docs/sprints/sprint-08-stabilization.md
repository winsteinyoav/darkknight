# Stabilization Sprint S8.5 Specification (`v0.8.5`) — Deep Modularization, Parity & Performance

**Sprint Type:** Dedicated Stabilization & Performance Sprint (**ZERO New User-Facing Features**)  
**Sprint Status:** Spec Ready — Runs Immediately After Sprint 8 (`v0.8.0`) & Before Sprint 9 (`v0.9.0`)  
**Co-Authored With:** Principal Software Architect (`docs/ARCHITECT_TASKS.md`)  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Performance & Full Regression Gate  
**Architect Tasks Closed:** `ARCH-015`, `ARCH-016`, `ARCH-017` *(brings Principal Architect backlog back to **17/17 — 100% CLOSED**!)*

---

## 1. Sprint Goal & Non-Negotiable Rules

With Sprint 7 (`v0.7.0`, *Pro Darkroom Mastery*) tagged and Sprint 8 (`v0.8.0`, *Studio Finishing & Colorist Ergonomics*, 215/215 Vitest) wrapping up QA, **Stabilization Sprint S8.5 (`v0.8.5`)** executes our recurring stabilization pass to eliminate the last three structural monoliths (`db.rs`, `backend.ts`, `darkknight.ts`, and `webglRenderer.ts`), expand cross-engine golden parity across every Sprint 7–8 stage, cut desktop IPC payload size by `> 95%`, and bring `CopySettingsModal` up to full Sprint 1–8 parity:

1. **Zero Feature Bloat:** No new editing tools, no new UI panels, no new user workflows.
2. **100% Architect Backlog Closure:** Resolve `ARCH-015`, `ARCH-016`, and `ARCH-017` completely (**17/17 DONE**).
3. **Zero Regressions:** All Sprint 1–8 + S4.5/S6.5 Playwright E2E tests, all `215+` Vitest tests, all 33 Tauri IPC commands, and all `data-testid` hooks MUST remain **100% green** with 0 console/page errors.

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`stab/s85-rust-db-modular` | **Rust Dev** | `ARCH-016` *(Rust)* + `ARCH-017` *(Rust)* | `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` *(version `0.8.5`)*<br>`src-tauri/src/db/{mod.rs, photos.rs, presets.rs, collections.rs, studio.rs}` *(replaces monolithic `db.rs`; each `< 450 LOC`)*<br>`src-tauri/src/imaging/cache.rs`, `src-tauri/src/commands.rs` *(omit Base64 `data_url` on desktop IPC when `cache_path` succeeds)*<br>`src-tauri/tests/parity_tests.rs` *(assert all **54** golden vectors including S7/S8)*<br>`src-tauri/tests/backend_integration_tests.rs` |
| **Branch B**<br>`stab/s85-backend-types-modular` | **Frontend Dev 1** | `ARCH-015` + `ARCH-016` *(FE)* | `package.json` *(version `0.8.5`)*<br>`src/services/backend/{types.ts, browserCatalog.ts, browserStudio.ts, browserXmp.ts, tauriClient.ts, index.ts}` *(each `< 450 LOC`)*<br>`src/services/backend.ts` *(thin `< 60 LOC` re-export barrel preserving 100% public symbols)*<br>`src/types/{photo.ts, edits.ts, studio.ts, ipc.ts, index.ts}` *(each `< 450 LOC`)*<br>`src/types/darkknight.ts` *(thin barrel preserving 100% exports)*<br>`src/types/{colorTools.ts, studioExport.ts, maskTypes.ts, lensWatermark.ts, masteryTools.ts, denoiseExportPresets.ts}` *(thin re-export shims)* |
| **Branch C**<br>`stab/s85-webgl-parity-copy` | **Frontend Dev 2** | `ARCH-017` *(FE)* + 54-Vector Parity | `src/engine/previewImageCache.ts` *(new — extracted from `webglRenderer.ts`, `< 350 LOC`)*<br>`src/engine/blobExporter.ts` *(new — extracted from `webglRenderer.ts`, `< 350 LOC`)*<br>`src/engine/webglRenderer.ts` *(slimmed from ~1,750 LOC → **`< 900 LOC`**, preserving 100% re-exports)*<br>`shared/pipeline_golden_vectors.json` *(expanded 42 → **54 canonical vectors** adding S7 Point Curves, Calibration, Spots & S8 Noise Reduction)*<br>`src/engine/__tests__/parity.test.ts` *(asserts all **54** vectors `<= 2/255`)*<br>`src/components/CopySettingsModal.tsx` *(adds S6 Lens, S7 Point Curves / Calibration / Spots, S8 Noise Reduction groups)*<br>`src/store/developWorkflowActions.ts` *(wires S6–S8 copy/paste & `isCopyGroupModified`)* |

### Post-Merge Integration Checklist (Tiny ~5-Line Verification After Merging A + B + C)
1. Confirm `src-tauri/tests/parity_tests.rs` (Branch A) validates all 54 vectors in `shared/pipeline_golden_vectors.json` (Branch C).
2. Confirm `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json` all match `"0.8.5"`.
3. Run `npx tsc --noEmit`, `npm test`, `npm run bench`, `npm run build`, and full Playwright E2E suite across Sprint 1–8 + S4.5/S6.5/S8.5.

---

## 3. Detailed Engineering Specifications by Branch

### 3.1 Branch A (`stab/s85-rust-db-modular`) — `ARCH-016` & `ARCH-017` Rust

1. **Modularize `src-tauri/src/db.rs` (~1,770 LOC → 5 Submodules, Each `< 450 LOC`)**:
   - Replace `src-tauri/src/db.rs` with `src-tauri/src/db/`:
     - `mod.rs`: `CatalogDb` struct, `open()` (calling `migrations::run_migrations`), lock/row helpers, module re-exports.
     - `photos.rs`: `exists_by_file_path`, `insert_photo_if_new`, `insert_photos_batch`, `get_photo`, `list_photos` (all filters), `update_photo_metadata`, `update_photo_edits`, `reset_photo_edits`, `delete_photo_from_catalog`, `create_virtual_copy`.
     - `presets.rs`: Develop `presets` CRUD, `snapshots` CRUD, `export_presets` (`v4`) CRUD, AND built-in Develop preset seeding loaded directly via **`include_str!("../../../shared/builtin_presets.json")`** (100% single source of truth across Rust & TypeScript — zero inline Rust preset duplication!).
     - `collections.rs`: `collections` CRUD (`add_to_collection` / `remove_from_collection`) and `smart_collections` CRUD + dynamic rule evaluation.
     - `studio.rs`: `keywords` CRUD (`list_keywords`, `add_keywords`, `remove_keyword`, `photo_keywords` hydration).
   - Preserve **100%** of existing `CatalogDb` public method signatures so `commands.rs` and `backend_integration_tests.rs` require zero breaking rewrites.

2. **Desktop Base64-Omitted `asset://` Fast Path (`ARCH-017` Rust)**:
   - In `src-tauri/src/imaging/cache.rs`, add a lightweight `include_base64: bool` parameter (or `get_or_create_cached_image_fast` helper):
     - When invoked by Tauri desktop IPC (`commands::get_photo_thumbnail` / `commands::get_photo_preview`) and `cache_path` succeeds on disk, return `ImageDataResponse { photo_id, width, height, mime_type, data_url: String::new(), cache_path: Some(canonical_path) }` — cutting desktop IPC payload size by **`> 95%`** and eliminating Base64 CPU encoding!
     - Keep `include_base64 = true` helper for any caller/test requesting inline `data_url` (and automatically fall back to Base64 if `cache_path` cannot be canonicalized).

3. **54-Vector Rust Golden Parity Verification**:
   - Extend `src-tauri/tests/parity_tests.rs` to exercise all **54** vectors in `shared/pipeline_golden_vectors.json` (including Sprint 7 Point Curves, Camera Calibration, Spot Removal, and Sprint 8 Luminance/Color Noise Reduction) asserting max channel delta **`<= 2/255`**.
   - Sync version to `0.8.5` in `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`.

---

### 3.2 Branch B (`stab/s85-backend-types-modular`) — `ARCH-015` & `ARCH-016` Frontend

1. **Modularize `src/services/backend.ts` (~2,450 LOC → 6 Focused Modules, Each `< 450 LOC`)**:
   - Create `src/services/backend/`:
     - `types.ts`: `BackendService` interface, runtime detection (`isDesktopRuntime`), shared storage key constants.
     - `browserCatalog.ts`: Browser `localStorage` photo catalog, filtering, metadata/edits CRUD, Virtual Copies, lazy `demoGallery` seeding.
     - `browserStudio.ts`: Browser Presets, Snapshots, Collections, Smart Collections rule engine, Keywords, and Export Presets (`v4`).
     - `browserXmp.ts`: Pure-TS XMP sidecar XML serializer & parser + Browser single/batch export Blob orchestration.
     - `tauriClient.ts`: All 33 Tauri `invoke(...)` command wrappers, `convertFileSrc(res.cachePath)` asset URL resolution (handling empty `res.dataUrl === ""` seamlessly when `cachePath` is present!), and `"dk://flush-before-close"` listener.
     - `index.ts`: `createBrowserBackend()`, `createTauriBackend()`, singleton `getBackend()`, re-exports.
   - Retain `src/services/backend.ts` as a thin `< 60 LOC` barrel re-exporting **100%** of original public symbols so zero existing imports or tests break.

2. **Modularize `src/types/darkknight.ts` (~1,900 LOC → 5 Focused Modules, Each `< 450 LOC`)**:
   - Create `src/types/`:
     - `photo.ts`: `Flag`, `ColorLabel`, `ExifData`, `PhotoRecord`, `COLOR_LABELS`, format helpers (`formatFileSize`, `formatCapturedDate`).
     - `edits.ts`: `EditSettings`, `CurvePoint`, `SpotRemoval`, `MaskLayer`, `HslAdjustments`, `DEFAULT_EDIT_SETTINGS`, `EDIT_SLIDER_SPECS`, clamping & `hasEdits` / `formatEditValue`.
     - `studio.ts`: `PresetRecord`, `SnapshotRecord`, `CollectionRecord`, `SmartCollectionRecord`, `KeywordRecord`, `ExportWatermark`, `ExportPresetRecord`, `DkPresetFile`, `HistoryEntry`, `EditClipboard`, `BeforeAfterMode`, `ActiveModule`, `LibraryView`.
     - `ipc.ts`: `ImportFolderResult`, `ListPhotosFilter`, `PhotoMetadataPatch`, `ImageDataResponse`, `ExportOptions`, `ExportResult`, `BatchExportOptions`, `BatchExportResult`, `XmpSidecarResult`, and all `Create*Input` payload types.
     - `index.ts`: Canonical barrel re-exporting all 4 modules.
   - Keep `src/types/darkknight.ts` as a thin re-export barrel (`export * from "./index"`).
   - Convert parallel sprint type files (`colorTools.ts`, `studioExport.ts`, `maskTypes.ts`, `lensWatermark.ts`, `masteryTools.ts`, `denoiseExportPresets.ts`) into thin re-export shims from `./darkknight` (eliminating all duplicate interface/default definitions).
   - Sync `package.json` version to `0.8.5`.

---

### 3.3 Branch C (`stab/s85-webgl-parity-copy`) — `ARCH-017` Frontend & 54-Vector Golden Parity

1. **Slim `src/engine/webglRenderer.ts` (~1,750 LOC → `< 900 LOC`)**:
   - Extract `src/engine/previewImageCache.ts` (`< 350 LOC`): `DecodedImageLruCache`, `loadImageFromDataUrl`, source image bitmap downscaling & cached `sourceHistogram` helpers.
   - Extract `src/engine/blobExporter.ts` (`< 350 LOC`): `renderEditedBlob` (offscreen WebGL2/Canvas2D full-res render + `drawWatermarkOverlay` + guaranteed `WEBGL_lose_context` cleanup) and download helpers.
   - Keep `src/engine/webglRenderer.ts` focused cleanly on `DevelopRenderer` (Pass 1/Pass 2 FBO, Histogram FBO, 256×1 Point Curve LUT, uniforms, context-loss recovery) while re-exporting `loadImageFromDataUrl`, `renderEditedBlob`, etc. so zero callers break!

2. **Expand `shared/pipeline_golden_vectors.json` (42 → 54 Canonical Vectors)**:
   - Add **12 new golden vectors** (bringing total to **54**) covering every Sprint 7 & Sprint 8 stage:
     - **Point Tone Curves (3 vectors)**: Lifted matte blacks (`[(0, 0.18), (1, 1)]`), High-contrast S-curve, Blue-channel shadow lift (`pointCurveBlue`).
     - **Camera Color Calibration (3 vectors)**: Neutral gray/white invariance check (`calBlueHue = -100, calBlueSat = +80` on `(128,128,128)`), Teal/Orange primary shift on saturated blue/orange, Shadow Tint magenta cast (`calShadowTint = +80`).
     - **Spot Removal (2 vectors)**: Clone spot copying bright source patch onto dark target, Heal spot transferring texture with target luminance adaptation.
     - **Noise Reduction (4 vectors)**: Luminance bilateral NR smoothing flat noisy patch, Luminance bilateral NR preserving sharp step edge, Color YCbCr NR suppressing chroma speckle while preserving `Y`, Combined S7+S8 multi-stage stack (Calibration + Point Curve + Denoise).
   - Verify **54/54** vectors pass within **`<= 2/255`** in `src/engine/__tests__/parity.test.ts`.

3. **Upgrade `CopySettingsModal.tsx` for Full Sprint 1–8 Coverage (`ARCH-017`)**:
   - Preserve 100% of Sprint 2 (`copy-checkbox-{basicKey}`) and Sprint 5 (`copy-checkbox-toneCurve`, `hsl`, `effects`, `colorGrading`, `detail`, `cropTransform`, `masks`) `data-testid`s!
   - Add 5 new toggleable groups covering Sprint 6–8:
     - `Lens Corrections` (`data-testid="copy-checkbox-lensCorrections"`)
     - `Point Curves` (`data-testid="copy-checkbox-pointCurves"`)
     - `Camera Calibration` (`data-testid="copy-checkbox-calibration"`)
     - `Spot Removal` (`data-testid="copy-checkbox-spots"`)
     - `Noise Reduction` (`data-testid="copy-checkbox-noiseReduction"`)
   - Update `isCopyGroupModified` and `applyCopiedSettings` (`developWorkflowActions.ts`) so `Check Modified` accurately detects S6–S8 edits and pasting transfers them cleanly (deep-cloning spot & mask UUIDs) in a single undoable History step!

---

## 4. Acceptance Criteria (`AC-S85.1` through `AC-S85.8`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-S85.1** | **A** | **Modular `src-tauri/src/db/*` & Shared Rust Presets** | `src-tauri/src/db.rs` is decomposed into `db/{mod,photos,presets,collections,studio}.rs` (each `< 450 LOC`), preserving 100% of `CatalogDb` methods. `db/presets.rs` seeds built-in presets from `include_str!("../../../shared/builtin_presets.json")` (zero duplicated preset structs in Rust). |
| **AC-S85.2** | **A + B** | **Desktop Base64-Omitted `cachePath` Fast Path** | Desktop `get_photo_thumbnail` / `get_photo_preview` returns `cachePath: Some(...)` with empty `dataUrl: ""` when cached cleanly (`> 95%` IPC payload reduction verified in Rust unit test), and `tauriClient.ts` resolves `convertFileSrc(cachePath)` seamlessly without requiring `dataUrl`. |
| **AC-S85.3** | **B** | **Modular `src/services/backend/*` (`ARCH-015`)** | `src/services/backend.ts` (~2,450 LOC) is decomposed into `backend/{types,browserCatalog,browserStudio,browserXmp,tauriClient,index}.ts` (each `< 450 LOC`) with `backend.ts` `< 60 LOC` barrel preserving 100% exports; all backend Vitest suites pass cleanly. |
| **AC-S85.4** | **B** | **Modular `src/types/*` & Zero Type Duplication (`ARCH-016`)** | `src/types/darkknight.ts` (~1,900 LOC) is decomposed into `types/{photo,edits,studio,ipc,index}.ts` (each `< 450 LOC`), and all parallel sprint type files (`colorTools`, `studioExport`, `maskTypes`, `lensWatermark`, `masteryTools`, `denoiseExportPresets`) are thin re-export shims with zero duplicated interfaces or clamping helpers. |
| **AC-S85.5** | **C** | **Slimmed `webglRenderer.ts` (`ARCH-017`)** | `previewImageCache.ts` (`< 350 LOC`) and `blobExporter.ts` (`< 350 LOC`) are extracted so `src/engine/webglRenderer.ts` drops to **`< 900 LOC`** with 100% backward-compatible exports and zero WebGL context leaks on export. |
| **AC-S85.6** | **C + A** | **54-Vector Cross-Engine Golden Parity** | `shared/pipeline_golden_vectors.json` contains **>= 54 canonical vectors** covering Sprint 1–8 (including Point Curves, Camera Calibration, Spot Removal, and Luminance/Color NR); both `src/engine/__tests__/parity.test.ts` and `src-tauri/tests/parity_tests.rs` pass **54/54** within **`<= 2/255`**. |
| **AC-S85.7** | **C** | **Full Sprint 1–8 `CopySettingsModal` (`ARCH-017`)** | `copy-settings-modal` exposes `copy-checkbox-lensCorrections`, `copy-checkbox-pointCurves`, `copy-checkbox-calibration`, `copy-checkbox-spots`, and `copy-checkbox-noiseReduction` alongside all Sprint 2 & Sprint 5 groups; `Check Modified` accurately detects S6–S8 edits, and pasting onto Photo B transfers them cleanly in one undoable History step. |
| **AC-S85.8** | **All** | **17/17 Architect Closure, Perf Budgets & Zero Regressions** | `package.json`, `Cargo.toml`, and `tauri.conf.json` all synced to `0.8.5`; `tsc --noEmit` (0 errors), 100% Vitest + parity + `npm run bench` green (meeting `v0.6.5` perf & bundle budgets), Vite production build green, and **100% pass across all Sprint 1–8 + S4.5/S6.5 Playwright E2E tests** with 0 console/page errors — closing `ARCH-015`, `ARCH-016`, and `ARCH-017` (**17/17 DONE**). |
