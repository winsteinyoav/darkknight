# Stabilization Sprint S4.5 Specification (`v0.4.5`) — Hardening & Speed

**Sprint Type:** Dedicated Stabilization & Performance Sprint (**ZERO New User-Facing Features**)  
**Sprint Status:** Spec Ready — Runs Immediately After Sprint 4 (`v0.4.0`) & Before Sprint 5 (`v0.5.0`)  
**Co-Authored With:** Principal Software Architect (`docs/ARCHITECT_TASKS.md` & `docs/ARCHITECTURE_AUDIT.md`)  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Performance & Full Regression Gate  
**Architect Tasks Resolved:** `ARCH-001`, `ARCH-002`, `ARCH-003`, `ARCH-004`, `ARCH-005`, `ARCH-006`, `ARCH-007`, `ARCH-008`, `ARCH-009`, `ARCH-011` *(all 5 P0-Critical + 4 P1-High + P2 Security/Hygiene)*

---

## 1. Sprint Goal & Non-Negotiable Rules

After four high-velocity feature sprints (`v0.1.0` → `v0.4.0`), DarkKnight now has a full Library, Develop Basic/Curve/HSL/Effects/Grading, Crop/Zoom/Clipping, Presets/Snapshots/History, RAW Decoding, Virtual Copies, Collections, Compare View, and Batch Export. Before adding Sprint 5's 8-layer Masking engine on top of this stack, **Stabilization Sprint S4.5 (`v0.4.5`)** invests 100% of engineering capacity into **architectural paydown, GPU/CPU speed, large-library scalability, crash-proof resilience, and automated performance benchmarking**.

### Hard Rules for S4.5
1. **Zero Feature Bloat:** No new editing tools, no new user workflows, no UI redesigns.
2. **Zero Regressions:** All **35 Playwright E2E tests** across Sprint 1–4, all Sprint 1–4 `data-testid` hooks, all 22 Tauri IPC command signatures, and all Rust integration tests MUST remain **100% green**.
3. **Measurable Gains Against Baseline:** Every performance claim is gated by automated benchmarks (`tests/perf/` + `src-tauri/tests/perf_benchmarks.rs`) compared directly against QA #1's `v0.3.0` baseline (`docs/qa/perf-baseline-v0.3.0.md`).

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`stab/s45-rust-perf-modular` | **Rust Dev** | `ARCH-004`, `ARCH-008`, `ARCH-006` *(Rust)*, `ARCH-003` *(Rust)*, `ARCH-009` *(Rust)*, `ARCH-011` *(Rust)* | `src-tauri/Cargo.toml` *(add `rayon = "1.10"`, version `0.4.5`)*<br>`src-tauri/tauri.conf.json` *(strict CSP, asset protocol scope, version `0.4.5`)*<br>`src-tauri/src/imaging/{mod,exif,geometry,pipeline,cache,export}.rs` *(replaces monolithic `imaging.rs`)*<br>`src-tauri/src/migrations.rs` *(new — `PRAGMA user_version` + `.bak` backup)*<br>`src-tauri/src/db.rs`, `src-tauri/src/commands.rs`, `src-tauri/src/lib.rs`<br>`src-tauri/tests/backend_integration_tests.rs`<br>`src-tauri/tests/perf_benchmarks.rs` *(new)* |
| **Branch B**<br>`stab/s45-webgl-fbo-resilience` | **Frontend Dev 1** | `ARCH-001`, `ARCH-003` *(FE + Shared)*, `ARCH-005` *(React + WebGL)*, `ARCH-009` *(Engine Bench)* | `shared/builtin_presets.json` *(new — canonical 8 built-in presets)*<br>`shared/pipeline_golden_vectors.json` *(new — 25+ golden pixel/geometry vectors)*<br>`src/types/darkknight.ts` *(canonical single source; clean re-exports in `colorTools.ts` & `studioExport.ts`)*<br>`src/engine/shaders/{fullscreen.vert.ts, colorPass.frag.ts, spatialDisplayPass.frag.ts}` *(new)*<br>`src/engine/pipeline/{geometry,colorStages,effects,histogram}.ts` *(new canonical TS math)*<br>`src/engine/webglRenderer.ts`, `src/engine/colorPipeline.ts`, `src/engine/colorToolsMath.ts`, `src/engine/colorGradingMath.ts`<br>`src/components/ErrorBoundary.tsx` *(new)*<br>`src/components/DevelopView.tsx`, `src/components/LibraryLoupe.tsx`<br>`src/engine/__tests__/parity.test.ts` *(new)*<br>`tests/perf/engine.bench.test.ts` *(new)* |
| **Branch C**<br>`stab/s45-store-perf-virtualization` | **Frontend Dev 2** | `ARCH-002`, `ARCH-005` *(Storage)*, `ARCH-006` *(FE)*, `ARCH-007`, `ARCH-009` *(Grid/Store Bench)*, `ARCH-011` *(FE)* | `package.json` *(add `zustand`, `"bench"` script, version `0.4.5`)*<br>`src/store/{catalogStore,developStore,viewportStore,uiStore}.ts` *(new, each `< 450 LOC`)*<br>`src/store/useDarkKnightStore.tsx` *(thin compatibility facade + selector exports)*<br>`src/services/mediaCache.ts` *(new — off-React bounded LRU + concurrency queue)*<br>`src/services/backend.ts` *(corrupt storage recovery, `QuotaExceededError` toast, lazy `import("./demoGallery")`, `convertFileSrc` asset support)*<br>`src/components/LibraryGrid.tsx`, `src/components/Filmstrip.tsx`, `src/components/TopBar.tsx`, `src/components/LeftPanel.tsx`, `src/components/FilterBar.tsx`, `src/components/DevelopPanel.tsx`, `src/App.tsx`<br>`src/store/__tests__/storePerformance.test.ts` *(new)*<br>`tests/perf/library.bench.test.ts` *(new)* |

### Post-Merge Integration Checklist (Tiny ~20-Line Wiring After Merging A + B + C)
1. Wrap Library stage, Develop stage, and Modals in `src/App.tsx` with Branch B's `<ErrorBoundary>` components (`data-testid="error-boundary-fallback"`).
2. Point `src-tauri/src/db.rs` preset loader to `include_str!("../../shared/builtin_presets.json")` and activate the golden-vector parity test in `src-tauri/tests/backend_integration_tests.rs` against `shared/pipeline_golden_vectors.json`.
3. Migrate `DevelopView.tsx` & `LibraryLoupe.tsx` to read granular selectors from `developStore` / `viewportStore` / `mediaCache`.
4. Run full verification: `tsc --noEmit`, `npm test`, `npm run bench`, `npm run build`, `npx playwright test` (all 35 Sprint 1–4 E2E tests + new S4.5 resilience/perf specs).

---

## 3. Detailed Engineering Requirements by Branch

### 3.1 Branch A (`stab/s45-rust-perf-modular`) — Rust Performance, Modularity & Security

1. **Parallel Export Pipeline & Memory Reduction (`ARCH-004`)**:
   - Add `rayon = "1.10"` to `src-tauri/Cargo.toml`.
   - Parallelize per-row/chunk pixel execution across `straighten_image`, per-pixel color pipeline (`par_chunks_mut`), separable Clarity & Sharpness passes, and Vignette.
   - Skip `powf(2.2)` / `powf(1.0 / 2.2)` gamma conversion completely when `exposure == 0.0` (eliminating ~40% wasted ALU cycles on unexposed exports).
   - Eliminate redundant full-frame `DynamicImage` clones so peak RAM on a 45MP export stays `< 500 MB`.
   - Add `CatalogDb::insert_photos_batch` wrapping `import_folder` inserts in a single `BEGIN IMMEDIATE ... COMMIT` SQLite transaction.
   - Add missing SQLite indexes:
     - `CREATE INDEX IF NOT EXISTS idx_photos_folder_path ON photos(folder_path);`
     - `CREATE INDEX IF NOT EXISTS idx_photos_sort_date ON photos(COALESCE(captured_at, imported_at) DESC, imported_at DESC);`

2. **Modular `imaging/` & Versioned Migrations (`ARCH-008`, `ARCH-006`)**:
   - Split monolithic `src-tauri/src/imaging.rs` into focused submodules (each `< 350 LOC`):
     - `src-tauri/src/imaging/mod.rs` (public re-exports preserving 100% existing call signatures)
     - `src-tauri/src/imaging/exif.rs` (EXIF extraction & formatting)
     - `src-tauri/src/imaging/geometry.rs` (Rotate, Flip, Straighten, Crop, Resize)
     - `src-tauri/src/imaging/pipeline.rs` (Basic, Curve, HSL, Dehaze, Resolution-Normalized Clarity, Vignette, Split Toning, Sharpness, Grain — matching `ARCH-003` pixel-center UV `(x + 0.5) / w`)
     - `src-tauri/src/imaging/cache.rs` (Thumb/preview cache with source `mtime` key validation + LRU disk eviction enforcing a 2 GB cap)
     - `src-tauri/src/imaging/export.rs` (Atomic single & batch export for JPEG/PNG/WebP)
   - Create `src-tauri/src/migrations.rs` driven by `PRAGMA user_version` (`v1` Sprint 1–3 schema, `v2` Sprint 4 Virtual Copies + Collections + Indexes), automatically creating a timestamped `catalog.db.v{N}.bak` backup file before executing any table-rebuild migration.

3. **Desktop Security, Release Hygiene & Rust Benchmarks (`ARCH-011`, `ARCH-009`)**:
   - Configure strict Tauri v2 CSP in `src-tauri/tauri.conf.json`:
     `"csp": "default-src 'self'; img-src 'self' data: blob: asset: https://asset.localhost; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ipc: http://ipc.localhost"`
   - Enable `assetProtocol` scope for `$APPLOCALDATA/cache/**` (for `ARCH-006` zero-Base64 streaming).
   - Sync version to `0.4.5` in `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`.
   - Add `src-tauri/tests/perf_benchmarks.rs` benchmarking: 24MP full-pipeline export, 1,000-photo batched SQLite import, and 1,000-photo filtered `list_photos`.

---

### 3.2 Branch B (`stab/s45-webgl-fbo-resilience`) — 2-Pass WebGL2 FBO, Math Unification & Resilience

1. **2-Pass WebGL2 FBO Pipeline & 256×256 Histogram FBO (`ARCH-001`)**:
   - **Pass 1 (`colorPass`)**: Renders Geometry (Rotate/Flip/Straighten/Crop) + Basic 7-Step + Parametric Tone Curve + 8-Band HSL + Dehaze into an offscreen RGBA8/RGBA16F **Intermediate FBO texture** (`processColorStages` runs **strictly 1× per pixel** — eliminating the 5× Clarity overdraw!).
   - **Pass 2 (`spatialDisplayPass`)**: Samples the Pass 1 FBO texture once for center + 4 resolution-normalized taps for Clarity & Sharpness, applies Post-Crop Vignette + Split Toning + Film Grain, and composites Display-Only Overlays (Before/After Split `u_splitX` + Clipping Red/Blue `J`).
   - **Source Texture Scaling**: Resize uploaded source images strictly to `<= maxDimension` (`1600px`) via offscreen canvas/`createImageBitmap` before `texImage2D` so `u_texelSize` is mathematically exact.
   - **Dedicated 256×256 Histogram FBO**: Downsamples post-edit, unclipped Pass 2 color output into a `256×256` FBO (`256 KB` max `readPixels`, down from `7.68 MB` — **30× smaller GPU readback!**), throttled via `requestAnimationFrame` (`<= 30 Hz`) during active scrubbing with a guaranteed exact final readback on pointer release/idle. Completely removes the triple-pass redraw when Clipping (`J`) is active.
   - **Export & Test Readback Compatibility**: Provide a clean `readCanvasPixels()` / `renderToBlob()` path on `DevelopRenderer` while keeping `preserveDrawingBuffer` optimal (if Playwright pixel sampling calls `canvas.getContext` or `toDataURL`, ensure seamless zero-blank-frame compatibility during E2E!).

2. **Canonical Types, Math & Cross-Engine Golden Parity (`ARCH-003`)**:
   - Consolidate all types into `src/types/darkknight.ts`; convert `src/types/colorTools.ts` and `src/types/studioExport.ts` into zero-duplication re-export shims.
   - Consolidate all CPU pixel math into `src/engine/pipeline/{geometry,colorStages,effects,histogram}.ts`; replace duplicated implementations in `colorPipeline.ts`, `colorToolsMath.ts`, and `colorGradingMath.ts` with thin re-exports.
   - Standardize **resolution-normalized Clarity & Sharpness** radius (`radiusPx = max(1.0, round(0.002 * max(w, h)))`) across WebGL2 Pass 2, TS CPU, and Rust.
   - Author `shared/builtin_presets.json` (the 8 canonical presets) and `shared/pipeline_golden_vectors.json` (25+ combined-stage test vectors across Basic, Curve, HSL, Dehaze, Clarity, Vignette, Split Toning, Grain, and Geometry) + `src/engine/__tests__/parity.test.ts` verifying **max channel delta `<= 2/255`**.

3. **Resilience Hardening (`ARCH-005`)**:
   - Create `src/components/ErrorBoundary.tsx` with darkroom fallback UI (`data-testid="error-boundary-fallback"`, `data-testid="btn-error-reload"`, `data-testid="btn-error-return-library"`).
   - Handle `webglcontextlost` (`e.preventDefault()`) and `webglcontextrestored` in `DevelopRenderer`: mark context lost, fall back seamlessly to Canvas2D (`data-renderer="canvas2d"`), and automatically recompile shaders + re-upload cached source texture on restore.
   - Fix WebGL context leak in `renderEditedBlob`: call `gl.getExtension("WEBGL_lose_context")?.loseContext()` (or reuse a single offscreen renderer instance) on export completion.
   - Fix `DevelopView.tsx` stale closure after async preview decode (read latest `edits`/`beforeAfterMode` from refs) and display clear `"Source File Offline / Missing"` overlay (`data-testid="preview-error-overlay"`) if preview fetch rejects; add `.catch()` error handling in `LibraryLoupe.tsx`.

---

### 3.3 Branch C (`stab/s45-store-perf-virtualization`) — Domain Stores, LRU Media Cache & Grid Virtualization

1. **Decompose Monolithic Store into Granular Domain Stores (`ARCH-002`)**:
   - Install `zustand` in `package.json` and split `useDarkKnightStore.tsx` (1,933 LOC) into 4 clean domain stores (each `< 450 LOC`):
     - `src/store/catalogStore.ts`: photos, filters, collections, multi-select, compareCandidateId, 150ms debounced search, monotonic request-ID race guard (canceling stale responses), deduplicated single-query `refreshCatalog`.
     - `src/store/developStore.ts`: active photo edit transactions, debounced persistence + immediate flush, Undo/Redo history stack, presets, snapshots, clipboard.
     - `src/store/viewportStore.ts`: zoomLevel, panOffset, cropMode, beforeAfterMode, splitPosition, showClipping, histogram, sourceHistogram.
     - `src/store/uiStore.ts`: activeModule, libraryView, modals, toast, gridColumnCount.
   - Eliminate **all** async IPC side effects inside `setState` updaters; delete dead `updateHslChannel`.
   - Migrate `TopBar`, `Filmstrip`, `LeftPanel`, `FilterBar`, `LibraryGrid`, and `DevelopPanel` to granular Zustand selectors so dragging a Develop slider triggers **0 re-renders** in `TopBar`, `Filmstrip`, `LeftPanel`, `FilterBar`, and closed modals (verified in `src/store/__tests__/storePerformance.test.ts`).

2. **Bounded Off-React LRU `MediaCache` & Virtualized Grid/Filmstrip (`ARCH-006`, `ARCH-007`)**:
   - Create `src/services/mediaCache.ts`:
     - Off-React LRU caches (`maxThumbnails = 250`, `maxPreviews = 8`) with explicit eviction on `deletePhotoFromCatalog`.
     - Bounded thumbnail fetch queue (`maxConcurrent = 6`, visible-first LIFO priority, abort/drop when card unmounts).
     - Support Tauri `convertFileSrc` (`asset://`) URLs when desktop returns cached paths, seamlessly preserving `dataUrl` in Browser mode.
   - Virtualize **`LibraryGrid.tsx`** (row windowing with 2-row overscan) and **`Filmstrip.tsx`** (horizontal windowing with 4-item overscan):
     - Mounted DOM card count stays `<= 80` even on a **500–1,000+ photo catalog**.
     - Preserves 100% of existing `data-testid="photo-card-{id}"` / `filmstrip-item-{id}`, CSS grid thumbnail slider sizing, multi-select, and keyboard `Arrow` scroll-into-view.

3. **Storage Resilience & Frontend Hygiene (`ARCH-005`, `ARCH-011`)**:
   - Add runtime schema validation (`isValidPhotoRecord`, `safeLoadJson`) in `src/services/backend.ts` so corrupt/truncated `localStorage` JSON self-heals gracefully to a clean state (or skips corrupt records) with zero uncaught boot exceptions.
   - Catch `QuotaExceededError` on `localStorage.setItem` and emit a clear non-blocking warning Toast (`data-testid="storage-quota-toast"`).
   - Dynamically `import("./demoGallery")` inside `backend.ts` so procedural demo image code splits into a lazy Vite chunk not loaded on desktop startup.
   - Sync `package.json` version to `0.4.5` and add `"bench"` npm script.

---

## 4. Measurable Performance Budgets (`v0.4.5` vs `v0.3.0` Baseline)

QA Automation will compare `v0.4.5` against the `v0.3.0` baseline recorded in `docs/qa/perf-baseline-v0.3.0.md` and enforce these hard ceilings:

| Metric | Target Environment | Hard Budget (`v0.4.5`) | Measurement Harness |
| :--- | :--- | :---: | :--- |
| **Develop WebGL2 Render (1600×1067, Clarity + HSL + Curve + Clipping)** | Desktop / SwiftShader Bench | **`<= 10 ms`** *(GPU)* / **`>= 2× faster`** than `v0.3.0` baseline | `tests/perf/engine.bench.test.ts` + Playwright |
| **Histogram Readback Latency** | 256×256 FBO | **`<= 2 ms`** *(vs `7.68 MB` full-res readback)* | `tests/perf/engine.bench.test.ts` |
| **Continuous Slider Scrub Frame Budget** | 20 rapid slider ticks in Develop | **0 re-renders** in `TopBar`, `Filmstrip`, `LeftPanel`, `FilterBar` | `src/store/__tests__/storePerformance.test.ts` |
| **500-Photo Library Grid Initial Mount & Filter** | Synthetic 500-photo catalog | **`<= 100 ms`** mount, **`<= 80`** mounted DOM cards, **`<= 20 ms`** filter | `tests/perf/library.bench.test.ts` + Playwright |
| **Thumbnail Queue Concurrency Cap** | 500-photo Library scroll | **Peak concurrent fetches `<= 6`**; LRU size **`<= 250`** | `mediaCache` unit test |
| **Rust 24MP Full-Pipeline Export (Rayon)** | `cargo test --release --test perf_benchmarks` | **`<= 800 ms`** (`>= 4×` speedup) & peak RAM **`< 500 MB`** | `src-tauri/tests/perf_benchmarks.rs` |
| **Rust 1,000-Photo Batched SQLite Import** | `cargo test --release --test perf_benchmarks` | **`<= 1,500 ms`**; filtered `list_photos` **`<= 15 ms`** | `src-tauri/tests/perf_benchmarks.rs` |
| **Production Main JS Bundle (Gzipped)** | `npm run build` (`dist/assets/`) | **Lazy-split `demoGallery` chunk**; main entry **`<= 140 KB` gzip** | Vite build report |

---

## 5. Required `data-testid` Hooks (S4.5 Resilience Additions)

*(All Sprint 1–4 `data-testid`s MUST remain 100% intact.)*
- `error-boundary-fallback`, `btn-error-reload`, `btn-error-return-library`
- `preview-error-overlay` (shown when preview decode/fetch fails)
- `storage-quota-toast` (or standard toast with quota warning message when `QuotaExceededError` occurs)
- `library-grid` exposes `data-total-photos` and `data-rendered-cards` attributes for deterministic virtualization verification!

---

## 6. Acceptance Criteria (`AC-S45.1` through `AC-S45.8`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-S45.1** | **A** | **Rust Parallel Export, Modular `imaging/` & Migrations** | `src-tauri/src/imaging/` is split into `mod/exif/geometry/pipeline/cache/export.rs` (each `< 350 LOC`); `rayon` parallelizes export stages and skips `powf` at `exposure == 0.0`; `migrations.rs` tracks `PRAGMA user_version` with `.bak` backup on table rebuild; `insert_photos_batch` wraps `import_folder` in one transaction with `folder_path` & sort-date indexes; `tauri.conf.json` enforces strict CSP & version `0.4.5`; Rust unit/integration & perf benchmark tests pass (or pass full static audit if local MSVC linker unavailable). |
| **AC-S45.2** | **B** | **2-Pass WebGL2 FBO & 256×256 Histogram FBO** | `DevelopRenderer` runs Pass 1 (color) -> Pass 2 (spatial/overlays) executing `processColorStages` once per pixel, resizes uploaded textures to `<= maxDimension`, computes histogram from a dedicated `256×256` unclipped FBO (`<= 2 ms`), eliminates triple-pass clipping redraw, and beats the `v0.3.0` Develop render baseline (`docs/qa/perf-baseline-v0.3.0.md`) cleanly. |
| **AC-S45.3** | **B** | **Single Source of Truth & Golden Parity Harness** | Zero duplicated color math implementations or type declarations across `src/`; `shared/builtin_presets.json` drives presets; `shared/pipeline_golden_vectors.json` + `parity.test.ts` pass **25+ multi-stage vectors** with max channel delta `<= 2/255` across TS CPU, WebGL2, and Rust math. |
| **AC-S45.4** | **B** | **Error Boundaries, WebGL Context-Lost & Export Leak Fix** | Triggering a simulated React render error inside Develop/Library renders `error-boundary-fallback` with working `btn-error-reload` / `btn-error-return-library` without white-screening the app; dispatching a synthetic `webglcontextlost` event on `develop-canvas` triggers graceful recovery/Canvas2D fallback with zero uncaught errors; repeated exports (`10×` `renderEditedBlob`) leak zero WebGL contexts. |
| **AC-S45.5** | **C** | **Granular Domain Stores & Zero Fan-Out Re-Renders** | `useDarkKnightStore.tsx` is decomposed into `catalogStore`, `developStore`, `viewportStore`, and `uiStore` (each `< 450 LOC`), with zero async side effects in state updaters and dead `updateHslChannel` removed. Automated render-count test (`storePerformance.test.ts`) proves dragging a Develop slider triggers **0 re-renders** in `TopBar`, `Filmstrip`, `LeftPanel`, and `FilterBar`; rapid filter typing fires debounced requests with stale-response cancellation. |
| **AC-S45.6** | **C** | **500-Photo Grid/Filmstrip Virtualization & Bounded LRU Cache** | Loading a synthetic 500-photo catalog mounts `<= 80` DOM photo cards (`data-rendered-cards <= 80`, `data-total-photos="500"`), renders initial Library in `<= 100 ms`, filters in `<= 20 ms`, caps concurrent thumbnail fetches at `<= 6`, caps `MediaCache` LRU at `<= 250` thumbnails / `<= 8` previews, and evicts entries on `deletePhotoFromCatalog`. |
| **AC-S45.7** | **C** | **Corrupt Storage Self-Healing & Lazy Bundle Split** | Seeding corrupt/malformed JSON into `localStorage` before page boot recovers cleanly with zero uncaught exceptions and renders a usable gallery; simulating `QuotaExceededError` surfaces a non-blocking warning toast instead of failing silently; `npm run build` confirms `demoGallery` splits into its own lazy chunk and main entry stays `<= 140 KB` gzipped. |
| **AC-S45.8** | **All** | **Zero Regressions Across Full Sprint 1–4 Suite** | After merging Branches A + B + C: `tsc --noEmit` (0 errors), 100% Vitest unit + parity + perf tests green, Vite build green, **100% pass across all 35 Sprint 1–4 Playwright E2E tests** + new S4.5 resilience/perf tests with **0 console errors and 0 page errors**, and `v0.4.5` meets/beats every Section 4 budget against `docs/qa/perf-baseline-v0.3.0.md`. |
