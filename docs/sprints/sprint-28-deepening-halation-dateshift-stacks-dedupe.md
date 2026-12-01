# Deepening Sprint D18 Specification (`v0.28.0`) — Physical Film Halation (`108/108` Live GPU Parity), EXIF Capture Time Shift, Smart Burst Photo Stacking & Wave-2 SLOC / Dedupe Sweep (`ARCH-074`–`ARCH-077`)

**Sprint Type:** **Full-Time Film Emulsion Optics, Shoot Organization & Wave-2 Red-Zone Modularization Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Active — Launched Immediately After Deepening Sprint D17 (`v0.27.0`)  
**Architect Tasks Closed:** `ARCH-074` (Physical 35mm CineStill 800T Film Halation & Highlight Bloom + Lazy `#ifdef ENABLE_HALATION`, **`104 → 108`** Live Chromium WebGL2 GPU Parity), `ARCH-075` (EXIF Capture Date-Time Batch Shift `Edit Capture Time...`, IPC #43), `ARCH-076` (Smart Photo Stacking & Auto-Stack by Capture Burst `Ctrl/Cmd+G`, SQLite `v6`, IPC #44–#46), `ARCH-077` (3D LUT Single-Source Dedupe `lut3dUiHelper.ts < 45` SLOC + Wave-2 Red-Zone SLOC Sweep `< 420` SLOC!)  
**Execution Model:** **4 Parallel Git Branches (Zero Merge Conflicts: A Rust, B WebGL2/TS Engine + `104→108` Parity + Backend Splits, C UI/Modals + `BatchExportModal` Split, D QA E2E)** -> Merge Integration -> QA Gate  
**Hard Engineering Ceilings:** All Wave-2 split files **`< 420` non-blank SLOC** & every non-fixture production file **`< 595` SLOC** • **`0`** `useDarkKnight(` imports in `src/components/**` • Main entry `dist/assets/index-*.js` **`< 270 kB`** (`0` Vite warnings) • **`0`** Vitest stderr warnings • **`108 / 108`** Live Chromium WebGL2 GPU Parity (`<= 3/255`)

---

## 1. Sprint Goal & Photographer Value (`v0.28.0`)

Deepening Sprint D18 (`v0.28.0`) brings authentic 35mm film emulsion physics and two indispensable real-shoot catalog utilities to DarkKnight while eliminating 3D LUT parser duplication and slimming every remaining red-zone file below `420` SLOC:

1. **Physical Film Halation & Highlight Bloom (`ARCH-074`)**: Emulate CineStill 800T / 35mm anti-halation-free red-orange scatter softly blooming around neon signs, car headlights, and specular sunlit rims (`halationAmount`, `halationThreshold`, `halationSpread`), Screen-blended with zero shadow crush, gated behind lazy 7th Pass-2 bit **`#ifdef ENABLE_HALATION`** (`0 ms` default startup penalty, **`108/108`** Live Chromium WebGL2 GPU parity!).
2. **EXIF Capture Date-Time Batch Shift (`Edit Capture Time...`, `ARCH-075`)**: Fix wrong camera clocks, Daylight Saving offsets, or synchronize multi-camera shoots in one atomic transaction (`shift_capture_time_batch`, `< 15 ms` / 100 photos) via Relative Shift (`±Days/Hours/Mins/Secs`), Timezone Quick Pills, or *"Set Hero Photo To Exact Time"* with live Before → After preview — non-destructively updating exported EXIF `DateTimeOriginal`!
3. **Smart Photo Stacking & Auto-Stack by Capture Burst (`Ctrl/Cmd+G`, `ARCH-076`)**: Collapse RAW+JPEG pairs and 10-fps Canon EOS R50 bursts into clean single-card stacks with a clickable count badge (`"5"`) inside virtualized `LibraryGrid` (`<= 80` cards), plus `Ctrl/Cmd+G` Stack/Unstack, **Auto-Stack by Capture Burst (`<= 3 s`)**, and **Promote to Top of Stack**.
4. **3D LUT Dedupe & Wave-2 Red-Zone SLOC Sweep (`ARCH-077`)**: Collapse `lut3dUiHelper.ts` to `< 45` SLOC delegating 100% to `lut3dEngine.ts` and slim `db/photos.rs`, `BatchExportModal.tsx`, `browserCatalog.ts`, and `tauriClient.ts` strictly **`< 420` non-blank SLOC**!

---

## 2. Four-Branch Zero-Conflict Ownership Matrix

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C/D) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d18-rust-halation-dateshift-stacks` | **Rust Dev** | `ARCH-074`, `ARCH-075`, `ARCH-076`, `ARCH-077` *(Rust)* + `0.28.0` | `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` *(version `"0.28.0"`)*<br>`src-tauri/src/models/{edits.rs, catalog.rs, catalog_tools.rs}` *(add `halation_amount`/`halation_threshold`/`halation_spread`, `PhotoRecord.stack_id`/`stack_order`, `ShiftCaptureTime*`, `StackOperationResult`, `AutoStackResult`)*<br>`src-tauri/src/migrations.rs` *(`v6` additive: `stack_id TEXT`, `stack_order INTEGER NOT NULL DEFAULT 0` + index)*<br>`src-tauri/src/db/{mod.rs, photos.rs, photos_batch.rs}` *(`photos.rs < 420` SLOC; atomic `shift_capture_time_batch`, `stack_photos`, `unstack_photos`, `auto_stack_by_capture_time`)*<br>`src-tauri/src/imaging/halation.rs` *(new, `< 200` SLOC)* + `imaging/{mod.rs, pipeline.rs, pipeline_hdr16.rs}`<br>`src-tauri/src/commands/{mod.rs, catalog.rs}` + `lib.rs` *(IPC **#43 `shift_capture_time_batch`**, **#44 `stack_photos`**, **#45 `unstack_photos`**, **#46 `auto_stack_by_capture_time`**)*<br>`src-tauri/tests/{backend_integration_tests.rs, parity_tests.rs}` *(CRITICAL: does NOT touch `shared/pipeline_golden_vectors.json`!)* |
| **Branch B**<br>`deep/d18-webgl-halation108-backend-dedupe` | **Frontend Dev 1** | `ARCH-074` *(WebGL2/TS + `104→108`)* + `ARCH-077` *(Backend Splits + `lut3dUiHelper`)* | `package.json` *(version `"0.28.0"`)*<br>`src/types/{edits.ts, editSchema.ts, editsPrimitives.ts, photo.ts, ipc.ts}`<br>`src/engine/pipeline/{halation.ts, spatial.ts, index.ts}` *(new `halation.ts < 160` SLOC)*<br>`src/engine/shaders/{spatialDisplayPass.frag.ts, spatialPassHelpers.glsl.ts}`, `src/engine/{webglProgramCache.ts, webglUniformBinders.ts, webglRenderer.ts}` *(7th lazy `#ifdef ENABLE_HALATION` bit)*<br>`src/components/lut3dUiHelper.ts` *(`< 45` SLOC thin wrapper delegating 100% to `lut3dEngine.ts`)*<br>`src/services/backend/{types.ts, browserCatalog.ts, browserPhotoMutations.ts, tauriClient.ts, tauriClientStudio.ts}` *(each `< 420` SLOC; wires #43–#46!)*<br>`shared/pipeline_golden_vectors.json` *(expand **`104 → 108`** canonical vectors adding 4 Halation vectors!)*<br>`src/engine/__tests__/parity.test.ts` & `tests/e2e/webglParity.spec.ts` *(**108/108** TS & Live Chromium WebGL2 GPU Parity Gate!)*<br>`src/engine/__tests__/sprint28HalationAndStacks.test.ts` *(new)* |
| **Branch C**<br>`deep/d18-ui-halation-dateshift-stacks-export` | **Frontend Dev 2** | `ARCH-074`/`ARCH-075`/`ARCH-076` *(UI/Modals)* + `ARCH-077` *(`BatchExportModal` Split)* | **ZERO overlap with A, B, or D!** *(Strict `0` `useDarkKnight(` usage!)*<br>`src/store/{catalogStoreTypes.ts, storeTypes.ts, UiContext.tsx, CatalogContext.tsx, catalogLibraryActions.ts}` *(`dateShiftModalOpen`, `expandedStackIds`, `toggleStackExpanded`, stack & date-shift actions)*<br>`src/components/HalationSection.tsx` *(new, `< 180` SLOC)* + `src/components/ColorGradingPanel.tsx` / `src/components/DevelopPanel.tsx` *(mounts `<HalationSection />`)*<br>`src/components/DateTimeShiftModal.tsx` *(new, `< 250` SLOC, lazy-loaded)*<br>`src/components/ExportFormatSection.tsx` *(new, `< 240` SLOC)* + `src/components/BatchExportModal.tsx` *(`< 420` SLOC)*<br>`src/components/{LibraryGrid.tsx, PhotoGridCard.tsx, FilterBar.tsx, TopBar.tsx, KeyboardShortcuts.ts, shortcutActions.ts, ShortcutsModal.tsx}` + `src/App.tsx` *(`stack-badge-{stackId}`, `btn-auto-stack`, `btn-open-date-shift`, `Ctrl/Cmd+G`, lazy modal)*<br>`src/styles/sprint28-halation-stacks.css` *(new — zero bare `outline: none`)* + `src/styles/darkroom.css`<br>`src/components/__tests__/sprint28Ui.test.tsx` *(new)* |
| **Branch D**<br>`test/d18-e2e` | **QA Automation** | D18 E2E Verification | `tests/e2e/deepeningD18.spec.ts` *(new — Playwright E2E verifying `AC-D18.1`–`AC-D18.6` against locked `data-testid`s!)* |

---

## 3. Exact Closed-Form Mathematical & IPC Specifications

### 3.1 Physical Film Halation (`ARCH-074` — 108/108 3-Way Parity)

> **CRITICAL RUST NOTE:** `halation_threshold` MUST use `#[serde(default = "default_halation_threshold")]` (`82.0`) and `halation_spread` MUST use `#[serde(default = "default_fifty")]` (`50.0`); `halation_amount` defaults to `0.0` (exact no-op on all 104 legacy vectors!).

**Exact 3-Way Formula** (Pass 2 Spatial stage after 3D LUT, before Film Grain; lazy `#ifdef ENABLE_HALATION`):
- Skip when `halationAmount <= 0.0`.
- `amt = clamp(halationAmount / 100.0, 0.0, 1.0)`, `thresh = clamp(halationThreshold / 100.0, 0.50, 0.98)`, `spread = clamp(halationSpread / 100.0, 0.10, 1.0)`.
- `r1 = clamp(round(0.003 * spread * max(W, H)), 1.0, 8.0)`, `r2 = 2.0 * r1`.
- 2-ring 12-tap Gaussian scatter:
  - Inner 4 cardinal taps `(±r1, 0), (0, ±r1)` with weight `w1 = 0.14` each (`sum = 0.56`).
  - Outer 8 octagonal taps `(±r2, 0), (0, ±r2), (±0.707*r2, ±0.707*r2)` with weight `w2 = 0.055` each (`sum = 0.44`).
  - For each tap `q`: `E(q) = max(0.0, dot(q, Rec709) - thresh) / max(1.0 - thresh, 0.05)`.
  - `glow = sum_inner(w1 * E(q)) + sum_outer(w2 * E(q))`, `core = E(center)`.
- Red-orange emulsion bloom + Screen blend:
  - `haloRgb = clamp(glow * vec3(1.0, 0.34, 0.08) * (amt * 0.85) + core * vec3(1.0, 0.82, 0.60) * (amt * 0.20), 0.0, 1.0)`
  - `rgb = clamp(1.0 - (1.0 - rgb) * (1.0 - haloRgb), 0.0, 1.0)`

### 3.2 IPC Commands #43 – #46 (`ARCH-075` & `ARCH-076`)
| # | Command Name | Rust Parameters | JS `invoke` Payload | Return Type |
| :- | :--- | :--- | :--- | :--- |
| 43 | `shift_capture_time_batch` | `input: ShiftCaptureTimeInput` | `{ input: { photoIds: string[], offsetSeconds: number } }` | `ShiftCaptureTimeResult` (`updatedCount`, `photos`) |
| 44 | `stack_photos` | `photo_ids: Vec<String>` | `{ photoIds: string[] }` *(index `0` becomes stack hero `stackOrder = 0`!)* | `StackOperationResult` (`stackId`, `count`, `photos`) |
| 45 | `unstack_photos` | `stack_id: String` | `{ stackId: string }` | `StackOperationResult` (`stackId`, `count`, `photos`) |
| 46 | `auto_stack_by_capture_time` | `threshold_seconds: Option<u32>` | `{ thresholdSeconds?: number \| null }` *(default `3` s)* | `AutoStackResult` (`stacksCreated`, `photosStacked`, `photos`) |

---

## 4. Required `data-testid` Hooks (D18 Additions)

*(All Sprint 1–10 & D1–D17 `data-testid`s MUST remain 100% intact.)*
- **Film Halation (Branch C)**: `panel-halation`, `slider-halationAmount`, `slider-value-halationAmount`, `slider-halationThreshold`, `slider-value-halationThreshold`, `slider-halationSpread`, `slider-value-halationSpread`, `btn-reset-halation`
- **Capture Date-Time Shift Modal (Branch C)**: `btn-open-date-shift`, `date-shift-modal`, `date-shift-mode-relative`, `date-shift-mode-exact`, `input-shift-hours`, `input-shift-minutes`, `input-shift-exact-datetime`, `date-shift-preview-before`, `date-shift-preview-after`, `btn-confirm-date-shift`
- **Smart Photo Stacking (Branch C)**: `btn-auto-stack`, `btn-stack-toggle`, `stack-badge-{stackId}`, `btn-promote-stack-top-{photoId}`

---

## 5. Acceptance Criteria (`AC-D18.1` through `AC-D18.6`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D18.1** | **A + B + C + D** | **Physical Film Halation & `108/108` Live WebGL2 GPU Parity (`ARCH-074`)** | Expanding `panel-halation` and setting `slider-halationAmount = 85` visibly blooms warm red-orange halation around bright specular regions on `develop-canvas` (leaving dark/midtone regions uncrushed) inside lazy `#ifdef ENABLE_HALATION` (`0 ms` startup penalty), persists across reload, and passes **`108 / 108`** golden parity across Rust (`<= 2/255`), TS (`<= 2/255`), and **Live Chromium WebGL2 GPU** (`tests/e2e/webglParity.spec.ts`, `<= 3/255`)! |
| **AC-D18.2** | **A + B + C + D** | **EXIF Capture Date-Time Batch Shift (`ARCH-075`)** | Opening `date-shift-modal` (`btn-open-date-shift`) with 2+ selected photos, shifting by `+2 hours` (or setting hero exact time), verifying live `date-shift-preview-before` → `date-shift-preview-after`, and clicking `btn-confirm-date-shift` updates `capturedAt` across all selected photos atomically (`< 15 ms` / 100 photos in Rust!), persists across `page.reload()`, and embeds the shifted timestamp into exported EXIF! |
| **AC-D18.3** | **A + B + C + D** | **Smart Photo Stacking & Auto-Stack by Burst (`ARCH-076`)** | Multi-selecting 2+ photos in Library Grid and pressing `Ctrl+G` (or clicking `btn-stack-toggle`) collapses them into 1 hero card with clickable `stack-badge-{stackId}` (`"2"`); clicking `stack-badge-{stackId}` expands/collapses cleanly inside virtualized Grid (`<= 80` cards); `btn-auto-stack` groups burst frames (`<= 3 s`) cleanly; `Ctrl+G` unstacks cleanly, persisting across reload! |
| **AC-D18.4** | **A + B + C** | **3D LUT Dedupe & Wave-2 Red-Zone SLOC Sweep (`ARCH-077`)** | `lut3dUiHelper.ts` is **`< 45` SLOC** delegating 100% to `lut3dEngine.ts`; `db/photos.rs`, `BatchExportModal.tsx`, `browserCatalog.ts`, `tauriClient.ts` and their extracted companions are ALL strictly **`< 420` non-blank SLOC**; EVERY non-fixture production file across the entire repo remains **`< 595` SLOC**! |
| **AC-D18.5** | **All** | **Bundle, Slice Hygiene & `0.28.0` Manifest Sync** | All 4 manifests (`package.json`, `Cargo.toml`, `Cargo.lock`, `tauri.conf.json`) synced to `"0.28.0"`; **`0`** `useDarkKnight(` imports in `src/components/**`; `dist/assets/index-*.js < 270 kB` (`0` Vite warnings, `DateTimeShiftModal` lazy-chunked!); `npm test` prints **0 stderr warnings**! |
| **AC-D18.6** | **D + All** | **Full Zero-Regression Gate (`v0.28.0`)** | `npx tsc --noEmit` (0 errors), 100% Vitest + quality + stress + resilience suites green, **`108 / 108` Live Chromium WebGL2 GPU Parity**, and **100% pass across all Sprint 1–D17 + new `tests/e2e/deepeningD18.spec.ts` Playwright E2E tests** with 0 console/page errors! |
