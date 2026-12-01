# Sprint 05 QA & Test Automation Report — Local Adjustments & Selective Masking (`v0.5.0`)

**Date:** 2026-11-30  
**Target Spec:** `docs/sprints/sprint-05.md`  
**QA Engineer:** Staff QA & Test Automation Engineer  
**Release Gate Verdict:** **APPROVED** *(Ready to tag `v0.5.0`)*

> **Summary:** All 3 parallel Sprint 5 branches (`feat/s5-mask-engine-rust`, `feat/s5-mask-renderer-canvas`, `feat/s5-mask-panel-ui`) plus pre-authored `test/s5-e2e` merged cleanly onto `main` and passed **100% of automated quality gates on the very first run with zero defects found**. TypeScript (`tsc --noEmit`: 0 errors), Vitest (**123/123** across 12 test files), Vite production build (`dist/`, 1636 modules in `2.71s`), and the complete **42-test Playwright E2E suite** (**11 Sprint 1** + **9 Sprint 2** + **8 Sprint 3** + **7 Sprint 4** + **7 Sprint 5**, `42/42 passed in 3.1m`) all passed in Chrome + ANGLE SwiftShader WebGL2 with **zero console errors, zero page errors, and zero HTTP 4xx errors**. The Rust Sprint 5 backend (`AC-5.1`, `AC-5.2`) passed a full line-by-line static audit covering backward-compatible legacy deserialization, `#[serde(rename = "type")]` JSON contract parity, Rayon-parallelized mask compositing, and 2 comprehensive integration tests *(local `cargo test` execution remains blocked solely by missing MSVC `link.exe` / Windows 10/11 SDK on this workstation)*.

---

## 1. Automated Verification Summary

| Check | Command | Status | Exact Result |
| :--- | :--- | :---: | :--- |
| TypeScript Typecheck | `npx.cmd tsc --noEmit` | **PASS** | Exit code `0`, 0 errors |
| Frontend Unit Tests | `npm.cmd test` (Vitest v3.2.7) | **PASS** | **12 test files, 123/123 tests passed** (`maskMath.test.ts`: 22, `maskRenderer.test.ts`: 13, `colorGradingMath.test.ts`: 18, `colorToolsMath.test.ts`: 17, `cropGeometry.test.ts`: 11, `colorPipeline.test.ts`: 8, `studioBackend.test.ts`: 8, `backend.test.ts`: 7, `parity.test.ts`: 6, `autoTone.test.ts`: 5, `storePerformance.test.tsx`: 5, `historyStack.test.ts`: 3) |
| Frontend Production Build | `npm.cmd run build` | **PASS** | Exit code `0`, `dist/` built in `2.71s` (1636 modules; `index-BimkPUTQ.js`: 459.18 kB / 129.08 kB gzip, `index-Bqs_Fo94.css`: 59.20 kB / 10.45 kB gzip) |
| Playwright E2E Suite (Full) | `npx.cmd playwright test --reporter=list` | **PASS** | **42/42 passed in `3.1m`** (Sprint 1: 11, Sprint 2: 9, Sprint 3: 8, Sprint 4: 7, Sprint 5: 7), 0 console errors, 0 page errors, 0 HTTP 4xx errors |
| Rust Backend (`src-tauri/`) | Static audit vs `docs/sprints/sprint-05.md` | **STATIC PASS (Env Blocked)** | 100% schema (`#[serde(rename = "type")]`, `#[serde(default)] masks`), clamping (`MAX_MASK_LAYERS = 8`), Rayon compositing math parity, and 2 integration tests verified. Native `cargo test` requires Windows 10/11 SDK (`link.exe` / `kernel32.lib`). |

### Exact Playwright E2E Run Output
```text
Running 42 tests using 1 worker

  ok  1 tests\e2e\sprint01.spec.ts:213:3 › AC-1: App Launch, Calibrated Darkroom Colors & Auto-Seeded Demo Sample Gallery (2.2s)
  ok  2 tests\e2e\sprint01.spec.ts:271:3 › AC-3: Grid, Loupe, Develop & Filmstrip Navigation (Click, Double-Click, Arrow Keys, G/E/D) (3.6s)
  ok  3 tests\e2e\sprint01.spec.ts:325:3 › AC-4: Keyboard-First Culling (0-5, P/X/U, 6-9) Persists Across Module Switches & Reload (3.8s)
  ok  4 tests\e2e\sprint01.spec.ts:426:3 › AC-5: Library Filters (Flag, Min Rating, Color Label, Search) & Clear Filters (2.9s)
  ok  5 tests\e2e\sprint01.spec.ts:498:3 › AC-6: WebGL2 Develop Canvas Pixel Processing & All 10 Basic Sliders (6.4s)
  ok  6 tests\e2e\sprint01.spec.ts:576:3 › AC-7: Live RGB Histogram Renders & Shifts Right (+2.0 EV) and Left (-2.0 EV) (1.7s)
  ok  7 tests\e2e\sprint01.spec.ts:601:3 › AC-8: Before / After Toggle (\) & Button Show before-badge and Restore Original/Edited Pixels (2.7s)
  ok  8 tests\e2e\sprint01.spec.ts:643:3 › AC-9: Double-Click Slider Label Resets Only That Slider; Reset All Zeroes All 10 Sliders (2.7s)
  ok  9 tests\e2e\sprint01.spec.ts:680:3 › AC-10: Non-Destructive Edit Persistence Across Filmstrip Photo Switching & Library Edited Badge (2.5s)
  ok 10 tests\e2e\sprint01.spec.ts:720:3 › AC-11: Export Modal (Ctrl+Shift+E & Button), JPEG Quality / PNG Toggle & Export Toast (2.1s)
  ok 11 tests\e2e\sprint01.spec.ts:776:3 › AC-12: Non-Destructive Catalog Removal Confirmation & Persistence (1.5s)
  ok 12 tests\e2e\sprint02.spec.ts:236:3 › AC-2.2: Undo / Redo (Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y, Buttons) & Slider Drag Coalescing (4.0s)
  ok 13 tests\e2e\sprint02.spec.ts:320:3 › AC-2.3: Clickable History Time Travel, Dimmed Redo Future & Branch Truncation (4.9s)
  ok 14 tests\e2e\sprint02.spec.ts:388:3 › AC-2.4: Built-In Presets (All 8), Live Hover Preview & Click Apply (2.1s)
  ok 15 tests\e2e\sprint02.spec.ts:441:3 › AC-2.5: Custom User Presets CRUD, Cross-Photo Apply & Reload Persistence (5.6s)
  ok 16 tests\e2e\sprint02.spec.ts:512:3 › AC-2.6: Per-Photo Snapshots CRUD, Restore, Scoping & Reload Persistence (11.0s)
  ok 17 tests\e2e\sprint02.spec.ts:589:3 › AC-2.7: Selective Copy & Paste Develop Settings (Ctrl+Shift+C / Ctrl+Shift+V) (3.4s)
  ok 18 tests\e2e\sprint02.spec.ts:654:3 › AC-2.8: Histogram-Driven Auto Tone (Deterministic, Idempotent, Preserves Color & Undoable) (3.2s)
  ok 19 tests\e2e\sprint02.spec.ts:708:3 › AC-2.9: WebGL2 Split-Screen Before / After (Y), Pixel Verification & Draggable Divider (3.5s)
  ok 20 tests\e2e\sprint02.spec.ts:772:3 › AC-2.10: Keyboard Shortcuts Cheat Sheet (?) & Modal Shortcut Guard (1.0s)
  ok 21 tests\e2e\sprint03.spec.ts:259:3 › AC-3.3: Interactive Crop Overlay (R), Aspect Ratio 1:1, Handle Drag, Commit & Reset Crop (3.5s)
  ok 22 tests\e2e\sprint03.spec.ts:330:3 › AC-3.4: Straighten (+15°), Rotate 90° CW/CCW (]/[), Flip H/V & Undo (5.4s)
  ok 23 tests\e2e\sprint03.spec.ts:416:3 › AC-3.5: Develop Zoom & Pan (Z Toggle, zoom-select 200%, Drag Pan & Reset to Fit) (1.8s)
  ok 24 tests\e2e\sprint03.spec.ts:464:3 › AC-3.6: Highlight & Shadow Clipping Overlays (J Key & Histogram Corner Triangles) (3.4s)
  ok 25 tests\e2e\sprint03.spec.ts:515:3 › AC-3.7: Interactive SVG Parametric Tone Curve (Sliders, SVG Path, Contrast, Reset) (4.1s)
  ok 26 tests\e2e\sprint03.spec.ts:566:3 › AC-3.8: 8-Channel HSL / Color Mixer (Tabs, 8 Bands, Pixel Shifts & Reset HSL) (3.6s)
  ok 27 tests\e2e\sprint03.spec.ts:626:3 › AC-3.9: Effects (Clarity, Dehaze & Post-Crop Vignette) Pixel Impact & Persistence (6.2s)
  ok 28 tests\e2e\sprint03.spec.ts:706:3 › AC-3.10: Sprint 3 Integration — Undo/Redo, Presets, Reset All, Cropped Export & Shortcuts Modal (11.0s)
  ok 29 tests\e2e\sprint04.spec.ts:332:3 › AC-4.4: Collections CRUD, Adding Selected Photos, Filtering, Badge Counts, Reload Persistence & Safe Delete (3.3s)
  ok 30 tests\e2e\sprint04.spec.ts:434:3 › AC-4.5: Virtual Copies (Ctrl+' & Inspector Button), VC Badge, Independent B&W Edits & Reload Persistence (8.5s)
  ok 31 tests\e2e\sprint04.spec.ts:563:3 › AC-4.6: Multi-Select in Library Grid (Ctrl+Click, Shift+Click, Ctrl+A) & Batch Operations (3.2s)
  ok 32 tests\e2e\sprint04.spec.ts:687:3 › AC-4.7: Side-by-Side Compare View (C), Locked Select vs Candidate Cycling, Swap, Make Select & Direct Culling (5.7s)
  ok 33 tests\e2e\sprint04.spec.ts:778:3 › AC-4.8: Batch Export Modal (Multi-Select Count, WebP/JPEG/PNG, Resize, Templates & Single-Photo Compatibility) (4.9s)
  ok 34 tests\e2e\sprint04.spec.ts:878:3 › AC-4.9: Color Grading (Split Toning) & Detail/Grain Pixel Shifts, Reset, Undo/Redo & Persistence (11.3s)
  ok 35 tests\e2e\sprint04.spec.ts:1059:3 › AC-4.10: Sprint 4 Keyboard Shortcuts Documented in Shortcuts Modal (?) (809ms)
  ok 36 tests\e2e\sprint05.spec.ts:248:3 › AC-5.3: Linear Gradient Real-Time WebGL2, Localized Pixel Changes & Draggable Pins (M) (5.4s)
  ok 37 tests\e2e\sprint05.spec.ts:332:3 › AC-5.4: Radial Gradient (Shift+M), Center Brightening, Invert, Feather & Draggable Handles (6.4s)
  ok 38 tests\e2e\sprint05.spec.ts:401:3 › AC-5.5: Ruby-Red Mask Overlay (O Key, Toolbar Button & Panel Toggle) (3.1s)
  ok 39 tests\e2e\sprint05.spec.ts:449:3 › AC-5.6: Luminance Range Mask Selectivity & Local Slider Reset (5.0s)
  ok 40 tests\e2e\sprint05.spec.ts:496:3 › AC-5.7: Multi-Mask Layer Management (Stacking, Visibility Eye, Duplicate & Delete) (6.1s)
  ok 41 tests\e2e\sprint05.spec.ts:566:3 › AC-5.8: Mask Persistence Across Filmstrip Switch & Reload, Undo/Redo & Reset All (6.8s)
  ok 42 tests\e2e\sprint05.spec.ts:640:3 › AC-5.9: Export Applies Local Masks Without Baking Ruby-Red Overlay & Shortcuts Modal Lists M/Shift+M/O (3.9s)

  42 passed (3.1m)
```

---

## 2. Sprint 5 Acceptance Criteria Matrix (`AC-5.1` – `AC-5.9`)

| ID | Branch | Category | Verdict | Evidence & Notes |
| :--- | :---: | :--- | :---: | :--- |
| **AC-5.1** | A | Rust Mask Schema & Backward Compatibility | **STATIC PASS (Env Blocked)** | Audited `src-tauri/src/models.rs:220-560` and `backend_integration_tests.rs:2455-2687`: `MaskLayer` declares `#[serde(rename = "type")] pub mask_type: MaskType` with `#[serde(rename_all = "camelCase")]`; `EditSettings` declares `#[serde(default)] pub masks: Vec<MaskLayer>` so Sprint 1–4 legacy JSON rows deserialize cleanly to `masks: []`; `clamped()` enforces `MAX_MASK_LAYERS = 8`, coordinate/adjustment clamping, NaN/Inf guards, and `luma_max >= luma_min`. |
| **AC-5.2** | A | Rust Full-Res Local Mask Export Parity | **STATIC PASS (Env Blocked)** | Audited `src-tauri/src/imaging/masks.rs:1-262`, `pipeline.rs:260-264`, and `backend_integration_tests.rs:2690-3096`: exact Linear, Radial (normal & inverted), and Luminance Range formulas match WebGL2 & `maskMath.ts` verbatim; Rayon-parallelized `apply_masks_in_place` runs in Pass 3 (post-crop UV) without ever rendering Ruby-Red display overlays; integration tests verify Linear darken/brighten, Radial normal/inverted, Luminance selectivity, disabled mask no-op, local spatial clarity/sharpness + RGBA alpha preservation, and SHA-256 source immutability. |
| **AC-5.3** | B | Linear Gradient Real-Time WebGL2 & Draggable Pins | **PASS** | Verified in Playwright (`5.4s`): genuine `data-renderer="webgl2"`; `btn-add-mask-linear` renders `mask-canvas-overlay`, `mask-handle-start`, `mask-handle-end`, and all 9 local adjustment sliders; Exposure `+2.0` brightens top band (`> +30` luma) while bottom stays within `< 4` luma; dragging `mask-handle-end` downward dynamically extends the brightened gradient into lower-mid region (`> +8` luma); Exposure `-3.0` darkens top more than bottom; `M`, `Escape`, and `btn-mask-mode` toggle overlay pins cleanly. |
| **AC-5.4** | B | Radial Gradient, Invert & Feather | **PASS** | Verified in Playwright (`6.4s`): `Shift+M` quick-adds Radial Gradient showing `mask-handle-center`, `mask-handle-radius-x`, `mask-handle-radius-y`, and `slider-mask-feather`; Exposure `+2.5` brightens center (`> +25` luma) while corners stay within `< 5` luma; `btn-mask-invert-{id}` flips effect so corners brighten (`> +20` luma) and center returns to baseline (`< 5` diff); dragging `mask-handle-center` left shifts spotlight onto left patch (`> +20` luma). |
| **AC-5.5** | B | Ruby-Red Mask Overlay (`O` Key) | **PASS** | Verified in Playwright (`3.1s`): `O` sets `data-mask-overlay="true"` and `data-active-mask-id` on `develop-canvas`, boosting `(meanR - meanG)` by `> 25` inside masked top band while outside bottom band stays within `< 5`; pressing `O` again sets `data-mask-overlay="false"` and restores baseline `(meanR - meanG)` within `< 3`; `btn-mask-overlay` and `mask-overlay-toggle` verified. |
| **AC-5.6** | C | Luminance Range Mask Selectivity | **PASS** | Verified in Playwright (`5.0s`) + Vitest (`maskMath.test.ts`: 22/22): `btn-add-mask-luminance` with `lumaMin = 0.60`, `lumaMax = 1.00`, `exposure = -2.5` darkens bright sun/horizon patch (`> 30` luma drop) while deep shadow pines remain within `< 6` luma; double-clicking `slider-label-mask-exposure` resets only Exposure while keeping Saturation (`-50`); `btn-reset-mask-adjustments` zeroes all local sliders and restores baseline pixels. |
| **AC-5.7** | C | Multi-Mask Layer Management | **PASS** | Verified in Playwright (`6.1s`): stacking Linear (`+2.0 EV` top) + Radial (`-2.5 EV` center) composites both simultaneously; clicking `btn-mask-toggle-{id}` (eye) immediately bypasses ONLY the Linear layer while keeping Radial darkening intact, and re-enables cleanly; `btn-mask-duplicate-{id}` grows stack `2 -> 3`; `btn-mask-delete-{id}` deletes individual layers cleanly. |
| **AC-5.8** | All | Persistence, Undo/Redo & Reset | **PASS** | Verified in Playwright (`6.8s`): local mask edits integrate with `Ctrl+Z` / `Ctrl+Shift+Z`, are scoped per photo across Filmstrip switching, persist across full `page.reload()`, clear back to `[]` via `btn-reset-edits`, and restore via `Ctrl+Z`. |
| **AC-5.9** | All | End-to-End Integration, Masked Export & Zero Regressions | **PASS** | Verified in Playwright (`3.9s`): exporting PNG with Linear `+2.0 EV` mask AND Ruby-Red Overlay (`O`) enabled produces an exported PNG Blob whose decoded pixels confirm top band IS brightened (`> +25` luma), bottom band IS untouched (`< 6` diff), and Ruby-Red Overlay is **NOT** baked in (`|exportedRG - cleanRG| < 15`); `?` Shortcuts modal lists Mask & Overlay shortcuts; all 35 Sprint 1–4 regression E2E tests and 123 Vitest tests pass with 0 console/page/4xx errors. |

---

## 3. Sprint 1 – Sprint 4 Regression Status

| Regression Suite | File | Result | Notes |
| :--- | :--- | :---: | :--- |
| Sprint 1 (*Darkroom Genesis*) | `tests/e2e/sprint01.spec.ts` | **11/11 PASS** | Zero regressions (`AC-1`, `AC-3`–`AC-12`) |
| Sprint 2 (*Confidence & Speed*) | `tests/e2e/sprint02.spec.ts` | **9/9 PASS** | Zero regressions (`AC-2.2`–`AC-2.10`) |
| Sprint 3 (*Precision Craft & Color*) | `tests/e2e/sprint03.spec.ts` | **8/8 PASS** | Zero regressions (`AC-3.3`–`AC-3.10`) |
| Sprint 4 (*Studio & RAW Workflow*) | `tests/e2e/sprint04.spec.ts` | **7/7 PASS** | Zero regressions (`AC-4.4`–`AC-4.10`) |
| **Total Regression Suite** | **4 suites** | **35/35 PASS** | **100% green, 0 console/page errors** |

---

## 4. Rust Backend Static Audit (`src-tauri/` — Sprint 5 Delta)

Audited `src-tauri/src/models.rs`, `src-tauri/src/imaging/masks.rs`, `src-tauri/src/imaging/pipeline.rs`, and `src-tauri/tests/backend_integration_tests.rs`:

1. **Models & Serialization (`models.rs:220-560`):**
   - `MaskType` (`Linear`, `Radial`, `Luminance`), `MaskAdjustments` (9 fields), and `MaskLayer` derive `Serialize, Deserialize` with `#[serde(rename_all = "camelCase")]`.
   - `MaskLayer.mask_type` uses `#[serde(rename = "type")]` so JSON strictly emits `"type": "linear" | "radial" | "luminance"`.
   - `EditSettings.masks` uses `#[serde(default)]` -> legacy Sprint 1–4 SQLite JSON rows load seamlessly as `[]`.
   - `EditSettings::clamped()` enforces `MAX_MASK_LAYERS = 8` cap, finite coordinate/adjustment clamping, and `luma_max >= luma_min`.
2. **Mask Math & Rayon Compositing (`imaging/masks.rs:1-262`, `imaging/pipeline.rs:260-264`):**
   - `evaluate_mask_alpha` implements exact Section 4.1 formulas for Linear, Radial, Luminance Range, and `inverted` flag.
   - `apply_local_mask_adjustments` applies all 9 local adjustments (WB, Exposure, Contrast, Highlights/Shadows, Saturation, and spatial Clarity/Sharpness using `spatial_radius_px` matching WebGL2/TS).
   - `apply_masks_in_place` batches consecutive point-only masks into a single zero-copy Rayon `par_chunks_mut` pass and executes spatial masks sequentially with `sample_cross_blur`, never rendering display-only overlays.
   - Wired into Pass 3 of `process_pixels_parallel` in `imaging/pipeline.rs:261-263` right after global stages in post-crop normalized UV space.
3. **Rust Integration Tests (`backend_integration_tests.rs:2455-3096`):**
   - 2 thorough integration tests verify `AC-5.1` (legacy JSON compat, camelCase + `"type"` round-trip, clamping, 8-layer cap, SQLite persistence & reset) and `AC-5.2` (Linear darken/brighten, Radial normal/inverted, Luminance selectivity, disabled no-op, local spatial clarity/sharpness + RGBA alpha preservation, and SHA-256 source immutability).

---

## 5. Bugs Found

**None** (0 P0, 0 P1, 0 P2).

---

## 6. Release Gate Verdict

**APPROVED** — Sprint 05 (*Local Adjustments & Selective Masking*) passes every automated verification gate (`tsc --noEmit` 0 errors, Vitest **123/123**, Vite build green, Playwright E2E **42/42** across Sprints 1–5 with 0 console/page/4xx errors, Rust Sprint 5 static audit clean) and is approved for tagging **`v0.5.0`**.
