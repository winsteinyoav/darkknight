# Deepening Sprint D5 Specification (`v0.15.0`) — Modularity Wave 4 (`ARCH-028`), Soft-Proofing Gamut Warning & Deep Stabilization

**Sprint Type:** **Full-Time Modularity, Print Proofing & Edge-Case Stabilization Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Spec Ready — Runs Immediately After Deepening Sprint D4 (`v0.14.0` — 88/88 E2E, `737 ms` first frame, `186.6 ms` photo switch)  
**Architect Tasks Closed:** `ARCH-028` *(Rust `commands.rs` decomposition + WebGL2 `webglRenderer.ts` FBO/ProgramCache extraction + `SuperResolutionModal.tsx` split)*  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Quality, Resilience & Full Regression Gate  
**Quality Gate:** Zero-Warning `npm test` (0 stderr lines) + Edge-Case Fuzz Suite (`resilienceAudit.test.ts`) + Rust Error-Path Tests + Playwright E2E (`AC-D5.1` through `AC-D5.8`) *(100% zero-regression across all 88 Sprint 1–D4 E2E tests & perf records)*

---

## 1. Sprint Goal & Craft Standard

With `v0.14.0` hitting **88/88 Playwright E2E**, **`737 ms` Develop first frame**, and **`186.6 ms` photo switch**, Deepening Sprint D5 (`v0.15.0`) hardens the last three >800-LOC structural files in the repository (`commands.rs`, `webglRenderer.ts`, `SuperResolutionModal.tsx`), completes DarkKnight's print-house workflow with a zero-overhead **Soft-Proofing Out-of-Gamut Warning (`Shift+S`)**, eliminates every remaining test stderr warning, and proves bullet-proof resilience against corrupt files, degenerate dimensions, and `NaN`/`Infinity` fuzzing:

1. **Modularity Wave 4 (`ARCH-028`)**:
   - Split `src-tauri/src/commands.rs` (`818+ LOC`) into 5 cohesive domain submodules (`commands/{mod,catalog,develop,export,studio}.rs`, every submodule **`< 280 LOC`**) with 100% preserved IPC signatures.
   - Extract `webglFboManager.ts` and `webglProgramCache.ts` from `src/engine/webglRenderer.ts` (`1,050+ LOC` → **`< 520 LOC`**) while preserving 100% of exports and zero startup compile regression.
   - Extract `SuperResPreviewPane.tsx` (`< 300 LOC`) from `src/components/SuperResolutionModal.tsx` (`850+ LOC` → **`< 450 LOC`**).
2. **Soft-Proofing Print-CMYK Gamut Warning (`Shift+S`)**:
   - Toggle darkroom-style out-of-gamut proofing (`btn-soft-proof` / `Shift+S`, `data-soft-proof="true" | "false"`) gated behind lazy **`#ifdef ENABLE_SOFT_PROOF`** (zero startup compile cost!) highlighting print-CMYK out-of-gamut oversaturated pixels in a crisp display-only overlay (never altering the Histogram FBO or exported pixels!).
3. **Zero-Warning Hygiene & Deep Edge-Case Fuzz Resilience**:
   - Clean up all jsdom canvas `getContext` and React `act(...)` stderr warnings so `npm test` runs **100% silent on stderr**.
   - Ship `src/engine/__tests__/resilienceAudit.test.ts` fuzzing all 60+ `EditSettings` fields (`NaN`/`±Infinity`), degenerate buffers (`0×0`, `1×1`, `1×17`), malicious/truncated `.CR3` ISOBMFF containers (infinite 0-size boxes, bogus offsets), and corrupt `.dkpreset`/XMP payloads, paired with Rust `CatalogService` missing-file/bad-ID/read-only-dest resilience tests.

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Scope | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d5-rust-commands-modular` | **Rust Dev** | `ARCH-028` *(Rust)* + Error-Path Resilience | `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` *(version `0.15.0`)*<br>`src-tauri/src/commands/{mod.rs, catalog.rs, develop.rs, export.rs, studio.rs}` *(replaces `src-tauri/src/commands.rs`; every file **`< 280 LOC`**, preserving all 34 IPC commands, `CatalogService`, and `AppState` verbatim!)*<br>`src-tauri/tests/backend_integration_tests.rs` *(add `CatalogService` error-path resilience tests)* |
| **Branch B**<br>`deep/d5-webgl-modular-softproof` | **Frontend Dev 1** | `ARCH-028` *(WebGL2)* + Soft-Proofing (`Shift+S`) | `package.json` *(version `0.15.0`)*<br>`src/engine/webglFboManager.ts` *(new, `< 260 LOC` — Pass 1 `RGBA16F`/`RGBA8` FBO + `160×120` Histogram FBO + context-loss reset/re-probe)*<br>`src/engine/webglProgramCache.ts` *(new, `< 300 LOC` — lazy `#ifdef ENABLE_SPOTS`/`ENABLE_MASKS`/`ENABLE_NIGHT_DENOISE`/`ENABLE_SOFT_PROOF` program & uniform cache)*<br>`src/engine/webglRenderer.ts` *(shrunk from `1,050+ LOC` → **`< 520 LOC`**, preserving 100% exports)*<br>`src/engine/shaders/spatialDisplayPass.frag.ts` *(adds lazy `#ifdef ENABLE_SOFT_PROOF` gamut overlay)*<br>`src/store/ViewportContext.tsx` *(`softProofMode`, `toggleSoftProof()`)*<br>`src/components/{DevelopView.tsx, DevelopToolbar.tsx, KeyboardShortcuts.ts, ShortcutsModal.tsx}` *(`Shift+S`, `btn-soft-proof`, `soft-proof-badge`, `data-soft-proof`)*<br>`src/styles/sprint15-softproof.css` *(new)* |
| **Branch C**<br>`deep/d5-ui-hygiene-resilience-tests` | **Frontend Dev 2** | `SuperResolutionModal` Split + Zero-Warning Hygiene + Fuzz Suite | **ZERO overlap with Branch A or Branch B!**<br>`src/components/SuperResPreviewPane.tsx` *(new, `< 300 LOC` — extracted interactive split/loupe preview pane)*<br>`src/components/SuperResolutionModal.tsx` *(shrunk from `850+ LOC` → **`< 450 LOC`**, preserving 100% `data-testid`s)*<br>`src/components/__tests__/proofingControls.test.tsx` *(clean jsdom canvas `getContext` mock — 0 stderr)*<br>`src/engine/__tests__/superResWorker.test.ts` *(clean `act(...)` wrap — 0 stderr)*<br>`src/engine/__tests__/resilienceAudit.test.ts` *(new — comprehensive NaN/Inf, degenerate buffer, truncated CR3, corrupt `.dkpreset`/XMP fuzz suite)* |

### Post-Merge Integration Wiring (Tiny ~4-Line Step After Merging A + B + C)
1. Import `src/styles/sprint15-softproof.css` in `src/main.tsx`.
2. Confirm `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json` all report `"0.15.0"`.
3. Run `npx tsc --noEmit`, `npm test` (verifying 0 stderr warnings), `npm run bench`, `npm run build`, and full Playwright E2E suite (all 88 Sprint 1–D4 tests + new D5 tests).

---

## 3. Detailed Engineering Specifications by Branch

### 3.1 Branch A (`deep/d5-rust-commands-modular`) — `ARCH-028` Rust Decomposition & Resilience

1. **Cohesive `src-tauri/src/commands/` Submodules (Every File `< 280 LOC`)**:
   - `commands/mod.rs`: `AppState`, `CatalogService`, `CatalogService::new`, cache/path helpers, and `pub use` re-exports of all **34** `#[tauri::command]` functions so `src-tauri/src/lib.rs` `tauri::generate_handler![...]` compiles with zero breaking changes.
   - `commands/catalog.rs`: `import_folder`, `list_photos`, `get_photo_thumbnail`, `get_photo_preview`, `update_photo_metadata`, `delete_photo_from_catalog`, `create_virtual_copy`.
   - `commands/develop.rs`: `update_photo_edits`, `reset_photo_edits`, `list_presets`, `create_preset`, `delete_preset`, `list_snapshots`, `create_snapshot`, `delete_snapshot`, `confirm_close_ready`.
   - `commands/export.rs`: `export_photo`, `export_batch`, `enhance_photo_super_res`, `list_export_presets`, `create_export_preset`, `delete_export_preset`.
   - `commands/studio.rs`: `list_collections`, `create_collection`, `delete_collection`, `add_to_collection`, `remove_from_collection`, `list_keywords`, `add_keywords`, `remove_keyword`, `list_smart_collections`, `create_smart_collection`, `delete_smart_collection`, `export_xmp_sidecar`, `import_xmp_sidecar`.
2. **Rust `CatalogService` Error-Path Resilience Tests (`backend_integration_tests.rs`)**:
   - Missing source file on disk when calling `export_photo`, `export_batch`, `enhance_photo_super_res`, `get_photo_thumbnail`, and `get_photo_preview` → returns clean `Err(...)` without panicking or corrupting catalog.
   - Invalid/non-existent parent directory or read-only destination path on `export_photo` → returns clean `Err(...)` leaving zero orphaned `.tmp` files behind.
   - Unknown/malformed `photo_id` across metadata, edit, snapshot, keyword, collection, XMP, and SuperRes calls → returns clean `Err(...)` (or `Ok(false)` for delete).
   - Sync `Cargo.toml`, `Cargo.lock`, and `tauri.conf.json` to `"0.15.0"`.

---

### 3.2 Branch B (`deep/d5-webgl-modular-softproof`) — WebGL2 Modularization & Soft-Proofing (`Shift+S`)

1. **Extract `src/engine/webglFboManager.ts` (`< 260 LOC`)**:
   - Encapsulates Pass 1 FBO (`RGBA16F` via `EXT_color_buffer_float`/`EXT_color_buffer_half_float` with automatic `RGBA8` fallback) and `160×120` Histogram FBO creation, resize, binding, context-loss invalidation/re-probe, and clean `gl.deleteFramebuffer` / `gl.deleteTexture` disposal.
2. **Extract `src/engine/webglProgramCache.ts` (`< 300 LOC`)**:
   - Encapsulates lazy shader compilation & uniform location caching across Pass 1 (`base` vs `#define ENABLE_SPOTS`) and Pass 2 bitmask variants (`#define ENABLE_MASKS`, `#define ENABLE_NIGHT_DENOISE`, `#define ENABLE_SOFT_PROOF`), plus clean `disposeAll()` & context-restored cache clear.
3. **Slim `src/engine/webglRenderer.ts` (`1,050+ LOC` → `< 520 LOC`)**:
   - Delegates FBO and program management cleanly while preserving 100% of `DevelopRenderer` public methods, `loadImageFromDataUrl`, `renderEditedBlob`, `hdrFboMode`, and `webglcontextlost`/`webglcontextrestored` recovery.
4. **Soft-Proofing Print-CMYK Gamut Warning (`Shift+S` / `btn-soft-proof`)**:
   - **Lazy Shader Compilation (`#ifdef ENABLE_SOFT_PROOF`)**: Base startup shader does NOT compile gamut logic → **0 ms startup penalty** (protects our `737 ms` first-frame record!).
   - **Display-Only Print-CMYK Out-of-Gamut Formula** (applied ONLY in final screen pass when `softProofMode === true`, NEVER in `160×120` Histogram FBO, NEVER in Export, and skipped when in Before-only mode):
     ```glsl
     float maxC = max(rgb.r, max(rgb.g, rgb.b));
     float minC = min(rgb.r, min(rgb.g, rgb.b));
     float chroma = maxC - minC;
     bool oobBlueCyan = (rgb.b > 0.72 && chroma > 0.58 && (rgb.b - rgb.r) > 0.45);
     bool oobNeonGreen = (rgb.g > 0.70 && chroma > 0.55 && (rgb.g - rgb.r) > 0.38 && (rgb.g - rgb.b) > 0.28);
     bool oobHighChroma = (chroma > 0.76 && maxC > 0.85);
     if (oobBlueCyan || oobNeonGreen || oobHighChroma) {
       rgb = mix(rgb, vec3(0.92, 0.16, 0.78), 0.72); // standard print-gamut magenta warning
     }
     ```
     *(Notice: Canvas2D fallback implements the exact same check when `softProofMode === true`!)*
   - **UI & Shortcut**:
     - `Shift+S` in Develop toggles `softProofMode` (also `btn-soft-proof` in `DevelopToolbar.tsx`, responsive icon+tooltip at `1024×680`!).
     - Exposes `data-soft-proof="true" | "false"` on `develop-canvas` and displays a crisp subtle HUD pill `data-testid="soft-proof-badge"` (`"SOFT PROOF · CMYK GAMUT"`) when active.

---

### 3.3 Branch C (`deep/d5-ui-hygiene-resilience-tests`) — Modal Split, Zero-Warning Tests & Edge-Case Fuzz Suite

1. **Extract `src/components/SuperResPreviewPane.tsx` (`< 300 LOC`)**:
   - Moves the interactive `1×` vs `2×`/`4×` split preview `<canvas>`, split drag slider, and dimensions readout out of `SuperResolutionModal.tsx` so `SuperResolutionModal.tsx` drops **`< 450 LOC`** while keeping 100% of existing `data-testid`s (`super-res-preview-canvas`, `super-res-split-slider`, `super-res-dimensions-readout`, `super-res-progress-bar`, `super-res-progress-label`, `btn-cancel-super-res`) intact.
2. **Zero-Stderr Test Suite Hygiene**:
   - `src/components/__tests__/proofingControls.test.tsx`: Add clean jsdom `HTMLCanvasElement.prototype.getContext` 2D mock (restored in `afterEach`) eliminating jsdom stderr noise.
   - `src/engine/__tests__/superResWorker.test.ts`: Wrap asynchronous worker/state callbacks cleanly so zero React `act(...)` or unhandled rejection warnings print to stderr during `npm test`.
3. **Edge-Case & Resilience Fuzz Suite (`src/engine/__tests__/resilienceAudit.test.ts`)**:
   - **EditSettings Fuzzing**: Pass `NaN`, `Infinity`, `-Infinity`, `-99999`, `99999`, empty/huge point curves, invalid spot coordinates, and 20 masks into `clampEditSettings()` and `applyFullPipelineToRgba()` → assert zero throws and 100% finite `[0, 255]` output pixels.
   - **Degenerate Buffer Guard**: Pass `0×0`, `1×1`, `1×17`, `17×1`, and `2×2` RGBA buffers through `analyzeSceneMetrics` / `computeDeepAutoEnhance`, `applyPatchNlmNightDenoise`, `upscaleStructureTensorAutoRgba`, and `applyFullPipelineToRgba` → assert zero throws, zero `NaN`s, and sensible bounds.
   - **Malicious / Truncated `.CR3` Binary Fuzzing**: Pass `0`-byte buffer, `4`-byte header, declared box size `0xFFFFFFFF`, infinite-loop `0`-size box, corrupt TIFF IFD count `65535`, out-of-bounds tag offset, and truncated `PRVW` JPEG into `parseCr3Buffer()` → assert fast completion (`< 50 ms`), zero throws, and safe fallback!
   - **Corrupt `.dkpreset` & Malformed `.xmp` Recovery**: Pass truncated JSON, wrong `format` header, `NaN` edits inside `.dkpreset`, and broken/empty XML inside XMP parser → assert graceful validation errors/fallbacks with zero uncaught exceptions.

---

## 4. Required `data-testid` Hooks (D5 Additions)

*(All Sprint 1–10 & D1–D4 `data-testid`s MUST remain 100% intact.)*
- `btn-soft-proof` (in `DevelopToolbar.tsx`, `aria-pressed="true" | "false"`)
- `soft-proof-badge` (HUD pill when `softProofMode === true`)
- `data-soft-proof="true" | "false"` attribute on `develop-canvas`

---

## 5. Acceptance Criteria (`AC-D5.1` through `AC-D5.8`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D5.1** | **A** | **Modular Rust `commands/` (`ARCH-028`)** | `src-tauri/src/commands.rs` is replaced by `commands/{mod,catalog,develop,export,studio}.rs` with **every file `< 280 LOC`**, preserving all 34 Tauri IPC commands, `CatalogService`, and `AppState` verbatim. |
| **AC-D5.2** | **A** | **Rust `CatalogService` Error-Path Resilience** | Rust integration tests verify clean `Err(...)` handling (zero panics, zero orphaned `.tmp` files, zero catalog corruption) on missing source files, unwritable destinations, and invalid photo IDs; `Cargo.toml`, `Cargo.lock`, and `tauri.conf.json` synced to `0.15.0`. |
| **AC-D5.3** | **B** | **Modular WebGL2 (`ARCH-028`) & Startup Speed Preserved** | `webglFboManager.ts` (`< 260 LOC`) and `webglProgramCache.ts` (`< 300 LOC`) are extracted so `src/engine/webglRenderer.ts` drops to **`< 520 LOC`** with 100% backward-compatible exports and zero regression on `737 ms` Develop first-frame / `186.6 ms` photo switch performance! |
| **AC-D5.4** | **B** | **Soft-Proofing Print-CMYK Gamut Warning (`Shift+S`)** | Pressing `Shift+S` (or clicking `btn-soft-proof`) sets `data-soft-proof="true"` on `develop-canvas` and displays `soft-proof-badge`. On an oversaturated neon/vibrant photo (`saturation +100, vibrance +100`), out-of-gamut pixels visibly shift toward print-gamut magenta warning (`meanR` & `meanB` jump relative to `meanG`) while Histogram FBO data remains unaffected; pressing `Shift+S` again turns it off cleanly (`data-soft-proof="false"`). |
| **AC-D5.5** | **C** | **Modular `SuperResolutionModal.tsx` (`ARCH-028`)** | `SuperResPreviewPane.tsx` (`< 300 LOC`) is extracted so `SuperResolutionModal.tsx` drops to **`< 450 LOC`**, preserving 100% of Sprint 10/D2/D4 Super Resolution `data-testid`s and live split/progress/cancel behavior. |
| **AC-D5.6** | **C** | **Zero-Stderr Vitest Hygiene** | Running `npm test` completes 100% green with **0 stderr warnings** (zero jsdom `getContext` warnings, zero React `act(...)` warnings). |
| **AC-D5.7** | **C** | **Edge-Case & Fuzz Resilience Suite (`resilienceAudit.test.ts`)** | `src/engine/__tests__/resilienceAudit.test.ts` passes 100%, proving zero throws, zero `NaN` pixels, and zero infinite loops across `NaN`/`Infinity` edit fuzzing, `0×0`/`1×1`/`1×17` degenerate buffers, malicious/truncated `.CR3` containers, and corrupt `.dkpreset`/XMP payloads. |
| **AC-D5.8** | **All** | **Full Zero-Regression Gate (`v0.15.0`)** | After merging Branches A + B + C: `package.json`/`Cargo.toml`/`tauri.conf.json` all synced to `0.15.0`, `npx tsc --noEmit` (0 errors), 100% Vitest + quality + perf + resilience tests green (0 stderr), Vite production build green, `1024×680` zero-overflow preserved, and **100% pass across all Sprint 1–10 + D1–D5 Playwright E2E tests** with 0 console/page errors! |
