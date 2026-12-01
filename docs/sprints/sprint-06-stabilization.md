# Stabilization Sprint S6.5 Specification (`v0.6.5`) — Architecture Paydown & Scale

**Sprint Type:** Dedicated Stabilization & Performance Sprint (**ZERO New User-Facing Features**)  
**Sprint Status:** Spec Ready — Runs Immediately After Sprint 6 (`v0.6.0`) & Before Sprint 7 (`v0.7.0`)  
**Co-Authored With:** Principal Software Architect (`docs/ARCHITECT_TASKS.md`)  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Performance & Full Regression Gate  
**Architect Tasks Closed:** `ARCH-012`, `ARCH-013`, `ARCH-014` *(closes **14/14 — 100%** of the Principal Architect backlog!)*

---

## 1. Sprint Goal & Non-Negotiable Rules

With Sprint 5 (`v0.5.0`, Local Masking + `ARCH-010`) approved at **42/42 E2E, 123/123 Vitest, 0 bugs** and Sprint 6 (`v0.6.0`, Survey View, Keywords, Smart Collections, XMP, Lens Corrections & Watermarking) wrapping up, **Stabilization Sprint S6.5 (`v0.6.5`)** executes our scheduled recurring stabilization pass to close every remaining Architect task (`ARCH-012`, `ARCH-013`, `ARCH-014`) before Sprint 7:

1. **Zero Feature Bloat:** No new editing tools, no new UI panels, no new user workflows.
2. **100% Architect Backlog Closure:** Resolve all 3 remaining items (`ARCH-012`, `ARCH-013`, `ARCH-014`) so `docs/ARCHITECT_TASKS.md` reaches **14/14 DONE**.
3. **Zero Regressions:** All **50+ Playwright E2E tests** across Sprint 1–6 + S4.5, all Vitest unit/parity/perf suites, all 30 Tauri IPC command contracts, and all `data-testid` hooks MUST remain **100% green** with 0 console/page errors.

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`stab/s65-rust-parity-streaming` | **Rust Dev** | `ARCH-014` *(Rust)* | `src-tauri/Cargo.toml` *(version `0.6.5`)*<br>`src-tauri/tauri.conf.json` *(version `0.6.5`)*<br>`src-tauri/src/models.rs` *(add `#[serde(default)] pub cache_path: Option<String>` on `ImageDataResponse`)*<br>`src-tauri/src/imaging/cache.rs` *(populate `cache_path` for `asset://` streaming alongside backward-compatible fallback)*<br>`src-tauri/src/imaging/{color_math.rs, pipeline.rs}` *(align Sharpness radius, `grainSize` formula, and exact algebraic exposure `r * 2.0_f32.powf(exp / 2.2)`)*<br>`src-tauri/src/lib.rs` *(wire Tauri `CloseRequested` pending-edit flush handshake)*<br>`src-tauri/src/db.rs` *(load built-in presets from shared JSON)*<br>`src-tauri/tests/backend_integration_tests.rs` *(assert all `shared/pipeline_golden_vectors.json` vectors `<= 2/255`)* |
| **Branch B**<br>`stab/s65-store-errorboundaries` | **Frontend Dev 1** | `ARCH-013` | `src/store/{CatalogContext.tsx, DevelopContext.tsx, ViewportContext.tsx, UiContext.tsx}` *(new — each `< 450 LOC`)*<br>`src/store/useDarkKnightStore.tsx` *(thin composition shell `< 200 LOC`; remove `thumbnailCache`/`previewCache` root React mirrors)*<br>`src/App.tsx` *(wrap `LibraryGrid`, `LibraryLoupe`, `CompareView`, `SurveyView`, `DevelopPanel`, and `BatchExportModal` in scoped `<ErrorBoundary>`s)*<br>`src/components/LibraryLoupe.tsx` *(switch to `loadCachedPreviewImage`, add `.catch()` + offline banner `data-testid="loupe-error-overlay"`)*<br>`src/components/BatchExportModal.tsx` *(read thumbs directly from `mediaCache` via `usePhotoThumbnail`)*<br>`src/components/{TopBar.tsx, Filmstrip.tsx, LeftPanel.tsx, FilterBar.tsx, LibraryGrid.tsx, DevelopPanel.tsx}` *(migrate to focused slice hooks)*<br>`src/store/__tests__/storePerformance.test.tsx` *(assert 0 re-renders on slider scrubs & background thumb loads)* |
| **Branch C**<br>`stab/s65-pipeline-css-modular` | **Frontend Dev 2** | `ARCH-012` + `ARCH-014` *(FE + Shared)* | `shared/builtin_presets.json` *(new — canonical 8 built-in presets)*<br>`shared/pipeline_golden_vectors.json` *(updated — add Sprint 5 Masking + Sprint 6 Lens Correction vectors, `>= 40` total)*<br>`src/engine/pipeline/{types.ts, luts.ts, geometry.ts, basic.ts, color.ts, spatial.ts, masks.ts, index.ts}` *(new — each `< 450 LOC`)*<br>`src/engine/colorPipeline.ts` *(thin re-export barrel preserving 100% existing exports)*<br>`src/engine/shaders/spatialDisplayPass.frag.ts`, `src/engine/colorGradingMath.ts`<br>`src/engine/__tests__/parity.test.ts` *(verify all `>= 40` golden vectors `<= 2/255`)*<br>`src/types/{colorTools.ts, studioExport.ts, maskTypes.ts, lensWatermark.ts}` *(thin re-export shims from canonical `src/types/darkknight.ts`)*<br>`src/services/builtinPresets.ts` *(new — loads `shared/builtin_presets.json`)*<br>`src/services/backend.ts` *(resolve `cachePath` via Tauri `convertFileSrc` when desktop returns it + listen to `dk://flush-before-close`)*<br>`src/styles/{tokens.css, controls.css, layout.css, library.css, develop.css, modals.css}` *(new — each `< 500 LOC`)*<br>`src/styles/darkroom.css` *(thin `@import` entry barrel preserving 100% visual parity)*<br>`package.json` *(version `0.6.5` + `"bench"` npm script)* |

### Post-Merge Integration Checklist (Tiny ~10-Line Wiring After Merging A + B + C)
1. Confirm `src-tauri/src/db.rs` compiles with `include_str!("../../shared/builtin_presets.json")` (from Branch C) and `src-tauri/tests/backend_integration_tests.rs` resolves `../../shared/pipeline_golden_vectors.json`.
2. Confirm `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json` all report `"0.6.5"`.
3. Run full verification: `npx tsc --noEmit`, `npm test`, `npm run bench`, `npm run build`, and full Playwright E2E suite (Sprint 1–6 + S4.5 + S6.5 resilience/perf checks).

---

## 3. Detailed Engineering Specifications by Branch

### 3.1 Branch A (`stab/s65-rust-parity-streaming`) — `ARCH-014` Rust Parity, Streaming & Close Flush

1. **Cross-Engine Rust Golden Parity Test**:
   - In `src-tauri/tests/backend_integration_tests.rs`, parse `shared/pipeline_golden_vectors.json` (containing `>= 40` vectors spanning Sprint 1 Basic, Sprint 3 Curve/HSL/Clarity/Dehaze/Vignette/Geometry, Sprint 4 Split Toning/Sharpness/Grain, Sprint 5 Linear/Radial/Luminance Masks, and Sprint 6 Lens Distortion/CA/Defringe/Lens Vignette).
   - Assert every vector's Rust `imaging::pipeline` output matches the expected golden RGB within **`<= 2/255`** per channel!
2. **Exact Math Alignment Across WebGL2, TS & Rust**:
   - **Algebraic Exposure**: Update Stage B exposure in `src-tauri/src/imaging/color_math.rs` to exact `r * 2.0_f32.powf(exposure / 2.2)` (matching WebGL2/TS algebraically with zero extra `powf(2.2)` / `powf(1.0 / 2.2)` round-trip cost, keeping the `exposure == 0.0` fast-path skip).
   - **Sharpness Kernel Radius**: Standardize Sharpness neighbor tap radius to `spatial_radius_px(w, h) = max(1, round(0.001 * max(w, h)))` (1px at 1000px, scaling cleanly on 24MP exports) identically across WebGL2, TS, and Rust!
   - **Film Grain Cell Size (`grainSize`)**: Standardize deterministic spatial grain hash to use `floor(px / cellSize)` where `cellSize = max(1.0, round(max(w, h) / 1000.0))` identically across WebGL2, TS, and Rust so 24MP exports have tactile, matching grain texture rather than invisible 1px high-frequency noise!
3. **Desktop `asset://` Streaming (`ImageDataResponse.cachePath`)**:
   - Extend `ImageDataResponse` in `src-tauri/src/models.rs` with `#[serde(default, skip_serializing_if = "Option::is_none")] pub cache_path: Option<String>` (JSON: `cachePath?: string`).
   - In `src-tauri/src/imaging/cache.rs`, return the canonical on-disk cache file path in `cache_path` (with optional `skip_base64` fast path or omitting redundant Base64 when `cache_path` is populated for desktop Tauri callers, while preserving `data_url` compatibility in tests/fallback!).
4. **Tauri `CloseRequested` Pending-Edit Flush & Manifest Sync**:
   - In `src-tauri/src/lib.rs`, attach an `on_window_event(WindowEvent::CloseRequested { api, .. })` handler that prevents immediate close once, emits `"dk://flush-before-close"` to the WebView, and closes cleanly once acknowledged via a lightweight `confirm_close_ready` command (or after a `400 ms` safety timeout so the app can never hang on quit!).
   - Sync version to `0.6.5` in `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`.

---

### 3.2 Branch B (`stab/s65-store-errorboundaries`) — `ARCH-013` Phase 2 Store Slice Split & Complete `<ErrorBoundary>`

1. **Focused Domain Contexts / Stores (Breaking the 2,304-LOC Monolith)**:
   - Decompose `src/store/useDarkKnightStore.tsx` into 4 focused slice modules (each **`< 450 LOC`**):
     - `src/store/UiContext.tsx` (`useUiStore`): `activeModule`, `libraryView`, modals (`exportModalOpen`, `copySettingsModalOpen`, `shortcutsModalOpen`, `smartCollectionModalOpen`, `removeModalPhotoId`), `toast`, `gridColumnCount`.
     - `src/store/CatalogContext.tsx` (`useCatalogStore`): `allPhotos`, `photos`, `selectedPhotoId`, `selectedPhotoIds`, `compareCandidateId`, `surveyPhotoIds`, `filters`, `collections`, `smartCollections`, `keywords`, catalog mutations & 150ms debounced search with request-ID cancellation.
     - `src/store/ViewportContext.tsx` (`useViewportStore`): `zoomLevel`, `panOffset`, `cropMode`, `maskMode`, `activeMaskId`, `showMaskOverlay`, `beforeAfterMode`, `splitPosition`, `showClipping`, `sourceHistogram` *(while keeping live histogram on external `histogramChannel.ts`!)*.
     - `src/store/DevelopContext.tsx` (`useDevelopStore`): active photo edit state (`activeEdits` isolated from `allPhotos` during continuous drags — committing into `CatalogContext` cleanly on debounce/release!), Undo/Redo history stack, `presets`, `hoverPreviewEdits`, `snapshots`, `clipboard`, and unified edit-patch transaction engine.
   - **Zero Thumbnail/Preview Mirroring in Root Context**: Completely remove `thumbnailCache` and `previewCache` state mirrors from `useDarkKnightStore.tsx`; `BatchExportModal.tsx` and `LibraryLoupe.tsx` read directly from off-React `mediaCache.ts` (`usePhotoThumbnail` / `loadCachedPreviewImage`).
   - Keep `useDarkKnight()` as a thin `< 200 LOC` backward-compatible facade for low-frequency consumers while migrating hot components (`TopBar`, `Filmstrip`, `LeftPanel`, `FilterBar`, `LibraryGrid`, `DevelopPanel`, `DevelopView`) to their specific slice hook (`useUiStore`, `useCatalogStore`, `useDevelopStore`, `useViewportStore`).
   - **Measurable Guarantee**: Dragging a Develop slider triggers **0 re-renders** in `TopBar`, `Filmstrip`, `LeftPanel`, `FilterBar`, and `LibraryGrid`; background thumbnail fetches trigger **0 re-renders** in any store provider!
2. **Scoped `<ErrorBoundary>` Coverage & `LibraryLoupe` Hardening**:
   - In `src/App.tsx`, wrap each major surface in an independent `<ErrorBoundary section="...">`:
     - `library-grid` (`LibraryGrid`)
     - `library-loupe` (`LibraryLoupe`)
     - `library-compare` (`CompareView`)
     - `library-survey` (`SurveyView`)
     - `develop-panel` (`DevelopPanel`)
     - `export-modal` (`BatchExportModal`)
     *(in addition to `DevelopView`'s existing `<ErrorBoundary>`!)*
   - In `src/components/LibraryLoupe.tsx`: switch preview loading to `loadCachedPreviewImage`, wrap decode in `try/catch` (zero unhandled promise rejections), and render a darkroom `"Source File Offline / Missing"` fallback banner (`data-testid="loupe-error-overlay"`) on failure.

---

### 3.3 Branch C (`stab/s65-pipeline-css-modular`) — `ARCH-012` CSS Modularization & `ARCH-014` Pipeline Split

1. **Decompose `colorPipeline.ts` (`> 2,500 LOC`) into Cohesive Submodules (`src/engine/pipeline/`)**:
   - Split cleanly into focused files (every file **`< 450 LOC`**):
     - `src/engine/pipeline/types.ts` (shared pipeline context, pixel buffer & histogram types)
     - `src/engine/pipeline/luts.ts` (sRGB/curve LUTs & clamping utilities)
     - `src/engine/pipeline/geometry.ts` (Rotate, Flip, Straighten, Crop, Lens Distortion, Chromatic Aberration)
     - `src/engine/pipeline/basic.ts` (Sprint 1 7-step White Balance, algebraic Exposure, Contrast, Tone Regions, Vibrance, Saturation)
     - `src/engine/pipeline/color.ts` (Parametric Tone Curve, 8-Channel HSL, Dehaze, Split Toning, Optical Lens Vignette, Defringe)
     - `src/engine/pipeline/spatial.ts` (Resolution-normalized Clarity, Sharpness, Post-Crop Vignette, Film Grain with aligned `grainSize`)
     - `src/engine/pipeline/masks.ts` (Linear, Radial, Luminance Range alpha evaluation & 8-layer local compositing)
     - `src/engine/pipeline/index.ts` (orchestrator `applyEditsToImageData`, `computeHistogramFromImageData`)
   - Retain `src/engine/colorPipeline.ts` as a thin barrel re-exporting **100%** of original public symbols so zero imports break.
   - Align `spatialDisplayPass.frag.ts` Sharpness radius & `grainSize` formula identically with `spatial.ts` and Rust `imaging/pipeline.rs`.
2. **Canonical Presets, Types & Golden Vectors (`shared/`)**:
   - Create `shared/builtin_presets.json` with the 8 canonical presets; create `src/services/builtinPresets.ts` loading it for Browser fallback.
   - Expand `shared/pipeline_golden_vectors.json` to **`>= 40` vectors** by adding Sprint 5 Masking (Linear, Radial, Inverted Radial, Luminance Range) and Sprint 6 Lens Correction (Distortion, CA, Defringe, Lens Vignette) golden vectors; verify 100% pass (`<= 2/255`) in `src/engine/__tests__/parity.test.ts`.
   - Convert duplicate type modules (`colorTools.ts`, `studioExport.ts`, `maskTypes.ts`, `lensWatermark.ts`) into thin re-export shims from canonical `src/types/darkknight.ts`.
3. **Desktop `convertFileSrc` Asset Streaming & Close-Flush Listener (`backend.ts`)**:
   - In `src/services/backend.ts`, when Tauri desktop returns `response.cachePath`, convert via `convertFileSrc(response.cachePath)` (`@tauri-apps/api/core`) to produce an `asset://` URL without Base64 IPC bloat (automatically falling back to `response.dataUrl` when `cachePath` is absent / in Browser mode).
   - Register a Tauri event listener for `"dk://flush-before-close"` that flushes any pending debounced edits and invokes `confirm_close_ready`.
4. **Modularize `darkroom.css` (`2,288 LOC` → `ARCH-012`)**:
   - Split `src/styles/darkroom.css` into focused stylesheets (every sheet **`< 500 LOC`**):
     - `src/styles/tokens.css` (calibrated darkroom gray palette `#1a1a1a` / `#242424` / `#2e2e2e` / `#3a3a3a`, typography, z-index scale)
     - `src/styles/controls.css` (shared `.dk-btn`, `.dk-range`, `.accordion-*`, `.dk-input`, badges, toasts)
     - `src/styles/layout.css` (TopBar, Left/Right sidebars, workspace shell, Filmstrip, ErrorBoundary fallback)
     - `src/styles/library.css` (FilterBar, Grid cards, Loupe, Inspector, Empty State)
     - `src/styles/develop.css` (Develop stage, Histogram, Basic sliders, Before/After badges)
     - `src/styles/modals.css` (Export, Copy Settings, Remove Confirm, Shortcuts modal)
   - Keep `src/styles/darkroom.css` as a thin `@import` barrel preserving 100% existing styles and zero visual regressions!
5. **Release Hygiene (`package.json`)**:
   - Sync version to `0.6.5` and add `"bench": "vitest run tests/perf/"` script to `package.json`.

---

## 4. Acceptance Criteria (`AC-S65.1` through `AC-S65.8`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-S65.1** | **A** | **Rust Golden Parity (`>= 40` Vectors) & Math Alignment** | `src-tauri/tests/backend_integration_tests.rs` loads `shared/pipeline_golden_vectors.json` (`>= 40` vectors covering Basic, Curve, HSL, Effects, Grading, Masks, and Lens Corrections) and asserts Rust output matches every vector within `<= 2/255`. Sharpness radius, `grainSize`, and algebraic exposure (`r * 2^(exp/2.2)`) match WebGL2 & TS verbatim. |
| **AC-S65.2** | **A + C** | **Desktop `asset://` Streaming, Close Flush & Version Sync** | `ImageDataResponse` includes optional `cachePath` populated by `imaging/cache.rs`; `backend.ts` resolves `convertFileSrc(cachePath)` on desktop while keeping `dataUrl` fallback in Browser mode; `src-tauri/src/lib.rs` wires `CloseRequested` -> `"dk://flush-before-close"` with `400 ms` safety timeout; `package.json`, `Cargo.toml`, and `tauri.conf.json` all match version `0.6.5`; `npm run bench` executes perf benchmarks cleanly. |
| **AC-S65.3** | **B** | **Phase 2 Store Slice Split & Zero Fan-Out Re-Renders** | `useDarkKnightStore.tsx` is decomposed into `CatalogContext.tsx`, `DevelopContext.tsx`, `ViewportContext.tsx`, and `UiContext.tsx` (each `< 450 LOC`; facade `< 200 LOC`), with `thumbnailCache`/`previewCache` mirrors removed from store state. Automated `storePerformance.test.tsx` proves dragging a Develop slider triggers **0 re-renders** in `TopBar`, `Filmstrip`, `LeftPanel`, `FilterBar`, and `LibraryGrid`, and background thumbnail loads trigger **0** store provider re-renders. |
| **AC-S65.4** | **B** | **Complete `<ErrorBoundary>` Coverage & `LibraryLoupe` Resilience** | `App.tsx` wraps `LibraryGrid`, `LibraryLoupe`, `CompareView`, `SurveyView`, `DevelopPanel`, and `BatchExportModal` in scoped `<ErrorBoundary>`s; a simulated render error inside any wrapped panel shows its darkroom recovery banner without crashing sibling panels. `LibraryLoupe.tsx` uses `loadCachedPreviewImage`, catches decode errors cleanly (0 unhandled rejections), and renders `loupe-error-overlay` on missing/corrupt previews. |
| **AC-S65.5** | **C** | **Modular `src/engine/pipeline/` & Single-Source Types/Presets** | `colorPipeline.ts` is split into `src/engine/pipeline/{types,luts,geometry,basic,color,spatial,masks,index}.ts` (each `< 450 LOC`) with `colorPipeline.ts` preserving 100% of re-exports; `shared/builtin_presets.json` drives built-in presets in both TS and Rust; duplicate type files (`colorTools.ts`, `studioExport.ts`, `maskTypes.ts`, `lensWatermark.ts`) cleanly re-export from `src/types/darkknight.ts`. |
| **AC-S65.6** | **C** | **Modularized Darkroom Stylesheets (`ARCH-012`)** | `src/styles/darkroom.css` is split into `tokens.css`, `controls.css`, `layout.css`, `library.css`, `develop.css`, and `modals.css` (each `< 500 LOC`) imported cleanly via `darkroom.css`; calibrated darkroom grays (`#1a1a1a`, `#242424`, `#2e2e2e`) and all layout/responsive rules pass Playwright verification with zero visual regressions. |
| **AC-S65.7** | **All** | **Performance Budget Verification (`v0.6.5`)** | `npm run bench` and Playwright perf checks confirm `v0.6.5` meets or beats every `v0.4.5` performance budget (Develop render `<= 10 ms` / FBO histogram `<= 2 ms`, 500-photo Grid `<= 80` DOM cards & `<= 20 ms` filter, lazy `demoGallery` chunk split). |
| **AC-S65.8** | **All** | **100% Architect Backlog Closure & Zero Regressions** | After merging Branches A + B + C: `tsc --noEmit` (0 errors), 100% Vitest unit + golden parity + store performance tests green, Vite production build green, **100% pass across all Sprint 1–6 + S4.5 Playwright E2E tests** with 0 console errors and 0 page errors, closing `ARCH-012`, `ARCH-013`, and `ARCH-014` (**14/14 Architect tasks DONE**). |
