# DarkKnight — Product Backlog & Multi-Sprint Roadmap

This backlog tracks DarkKnight's evolution from a rock-solid desktop photo editor MVP to a full-featured professional RAW darkroom. Priorities are ordered by real-world photographer impact: **cull fast -> develop accurately -> edit confidently -> scale to large libraries -> master local & color grading**.

> **Executive Roadmap & Quality Governance Policy:**
> 1. **Feature Breadth Freeze (Post-Sprint 10):** After completing **Sprint 9 (`v0.9.0` — Canon CR3/R50)** and **Sprint 10 (`v0.10.0` — Alt-Clip, Auto Enhance, SuperRes 2×/4×, Night Denoise)**, DarkKnight transitions **permanently into Full-Time Feature Deepening, Photographic Image Quality, Performance & UX Craft Mode** (no shallow checkbox features — every opinionated tool must produce genuinely publishable photographic results and feel razor-sharp and effortless).
> 2. **Principal Software Architect Integration:** Every sprint pulls in top `P0`/`P1` technical debt, architecture, and reliability tasks from `docs/ARCHITECT_TASKS.md` (`docs/ARCHITECTURE_AUDIT.md`) as first-class deliverables.
> 3. **Quantitative Quality & Performance Gates:** Every deepening sprint enforces mathematical image-quality assertions (`tests/quality/`) alongside automated performance & bundle budgets (`tests/perf/`).

---

## Release Roadmap Overview

### Phase 1 — Core Darkroom Feature Foundation (`v0.1.0` – `v0.10.0`)

| Sprint | Release | Codename | Core Milestone | Status |
| :--- | :---: | :--- | :--- | :--- |
| **Sprint 1** | `v0.1.0` | *Darkroom Genesis* | Library (Grid/Loupe/Filmstrip), Import + Demo Gallery, Culling & Filters, Develop Basic Panel (WebGL2), Live RGB Histogram, Before/After, Single Export, Core Shortcuts | **DONE** *(12/12 Vitest, 11/11 E2E)* |
| **Sprint 2** | `v0.2.0` | *Confidence & Speed* | Undo/Redo History Stack, Snapshots, Built-in & Custom Presets (with Hover Preview), Copy/Paste Develop Settings, Auto Tone, Split-Screen Before/After (`Y`), Shortcuts Cheat Sheet (`?`) | **DONE** |
| **Sprint 3** | `v0.3.0` | *Precision Craft & Color* | Crop & Straighten (`R`), Rotate/Flip, Zoom & Pan (`Z`), Clipping Overlays (`J`), Interactive Parametric Tone Curve, 8-Channel HSL Color Mixer, Clarity / Dehaze / Post-Crop Vignette | **DONE** |
| **Sprint 4** | `v0.4.0` | *Studio & RAW Workflow* | Pure-Rust RAW Decoding, Virtual Copies (`Ctrl+'`), Collections, Multi-Select, Compare View (`C`), Batch Export (Templates, Resize, JPEG/PNG/WebP), Split Toning + Detail/Grain | **DONE** |
| **Stabilization S4.5** | `v0.4.5` | *Hardening & Speed* | `ARCH-001`–`ARCH-009` + `ARCH-011`: 2-pass WebGL2 FBO + `160×120` Histogram FBO, Rayon Rust export & modular `imaging/`, Virtualized Grid & Bounded LRU Cache, Golden Math Parity, Error Boundaries + WebGL recovery | **DONE** |
| **Sprint 5** | `v0.5.0` | *Local Adjustments & Selective Masking* | Multi-Mask Non-Destructive Engine (up to 8 layers: Linear `M`, Radial `Shift+M`, Luminance Range), Draggable Canvas Pins, Ruby-Red Overlay (`O`), Rust Export Parity + `ARCH-010` | **DONE** *(42/42 E2E, 123/123 Vitest)* |
| **Sprint 6** | `v0.6.0` | *Pro Studio Organization & Finishing* | Survey View (`N`), Keywording & Autocomplete, Smart Collections Builder, XMP Sidecar Export/Import, Optical Lens Corrections, Export Text Watermarking with 9-Grid Placement | **DONE** *(49/49 E2E, 152/152 Vitest)* |
| **Stabilization S6.5** | `v0.6.5` | *Architecture Paydown & Scale* | Closed 14/14 Architect tasks (`ARCH-012`–`ARCH-014`): 4-Context Store Split, Full `App.tsx` `<ErrorBoundary>`, `colorPipeline.ts` → `pipeline/*`, `darkroom.css` modularization, 42-vector Rust/TS Parity, `asset://` streaming | **DONE** *(209ms switch, 94KB gzip)* |
| **Sprint 7** | `v0.7.0` | *Pro Darkroom Mastery* | Interactive RGB Point Tone Curves (Fritsch–Carlson spline + GPU 256×1 LUT), Spot Removal Heal/Clone (`Q`, 32 spots), Camera Color Calibration, Direct 5-Zone Histogram Scrubbing, Preset Strength (`0–200%`) & `.dkpreset` | **DONE** |
| **Sprint 8** | `v0.8.0` | *Studio Finishing & Colorist Ergonomics* | Edge-Preserving Luminance & YCbCr Color Noise Reduction (`rayon` + WebGL2), SQLite `v4` Export Presets, White Balance Eyedropper (`W`), Reference View (`Shift+R`), Auto-Advance Culling (`CapsLock`) | **DONE** |
| **Stabilization S8.5** | `v0.8.5` | *Deep Modularization, Parity & Performance* | Closed 17/17 Architect tasks (`ARCH-015`–`ARCH-017`): `db.rs` → `db/*` + Rust shared presets, `backend.ts` → `backend/*`, `darkknight.ts` → `types/*`, slim `webglRenderer.ts`, Base64-omitted `cachePath`, **54-vector** parity, S1–S8 Copy/Paste | **DONE** |
| **Sprint 9** | `v0.9.0` | *Canon CR3 & EOS R50 Native RAW Pipeline* *(P0)* | Pure-Rust `rawler` upgrade (14-bit `.CR3`/CRX + EOS R50 + C-RAW), fast CR3 `THMB`/`PRVW` previews & `CMT1`/`CMT2` EXIF, zero-dep Browser `.CR3` parser + drag-and-drop import, EOS R50 demo sample, Camera Color Profiles | **In Progress / Finalizing** |
| **Sprint 10** | `v0.10.0` | *Alt-Drag Clipping, Auto Enhance, Super Res 2×/4× & Night Denoise* *(P0)* | `Alt`-Drag Clipping Threshold Mask + Dedicated `Clipping (J)` Button, 1-Click `Auto Enhance` (`Shift+A`), Super Resolution (`2×`/`4×`) Modal + `.onnx` hook, Heavy Night Denoise + `ARCH-019` (`#ifdef ENABLE_SPOTS`) | **Spec Ready — Final Feature Sprint** |

### Phase 2 — Full-Time Feature Deepening, Photographic Quality, Performance & UX Craft (`v0.11.0+`)

| Sprint | Release | Codename | Deepening & Craft Focus | Status |
| :--- | :---: | :--- | :--- | :--- |
| **Deepening D1** | `v0.11.0` | *Photographic Intelligence: Auto Enhance & Night Denoise* | Real 2D Scene-Adaptive **Auto Enhance** (6-class scene detector, Shades-of-Gray `p=6` + sunset/skin-guarded AWB, Immerkaer noise estimator, zero-clipping tone solver, noise-aware Clarity & adaptive Vibrance) + Studio-Grade **3×3 Patch-NLM Night Denoise** with Star/Edge Protection + Embedded **100% 1:1 Live Detail Loupe** + Quantitative `tests/quality/imageQuality.test.ts` *(3-branch parallel sprint)* | **Spec Ready — Pipelined** |
| **Deepening D2** | `v0.12.0` | *RAW Color Science, Filmic Highlight Roll-Off & SuperRes Quality* | True Canon EOS R50 / camera-calibrated color matrices & perceptual **Filmic Highlight Shoulder Roll-Off** (silky highlight transitions instead of harsh linear clipping), tone-preserving exposure, upgraded multi-scale Super Resolution texture fidelity & anti-aliasing, expanded 60+ cross-engine golden IQ vectors | Planned |
| **Deepening D3** | `v0.13.0` | *Zero-Sloppiness UX Craft, HiDPI Sharpness & Sub-Second Performance* | Pixel-crisp `devicePixelRatio` HiDPI canvas & histogram rendering, silky slider micro-interactions & keyboard nudging (`↑`/`↓` fine step), `< 500 ms` Develop cold start, 1,000+ photo smooth Library soak test, visual & layout polish audit across every panel/modal/empty state, full Architect audit remediation | Planned |
| **Deepening D4+** | `v0.14.0+` | *Continuous Stabilization & Craft* | Ongoing stabilization, color accuracy, RAW/GPU performance optimization, and photographer UX refinement until further directive | Ongoing |

---

## Detailed Sprint Breakdown

### Sprint 1 — MVP Foundation (*Darkroom Genesis*) — **DONE**
*Shipped & approved in [sprint-01-report.md](file:///c:/Users/Yoav/darkknight/docs/qa/sprint-01-report.md); spec in [sprint-01.md](file:///c:/Users/Yoav/darkknight/docs/sprints/sprint-01.md).*
- [x] **Library Module**: Grid View (`G`) with adjustable thumbnail size, Loupe View (`E`), persistent bottom Filmstrip, Import Folder dialog + one-click Demo Sample Gallery (auto-populated in browser preview mode).
- [x] **Culling & Filtering**: Star ratings (`0–5`), Pick/Reject/Unflag (`P`/`X`/`U`), Color labels (`red`, `yellow`, `green`, `blue`, `purple`), Filter Bar (minimum stars, flag state, color label, filename search, clear all).
- [x] **Non-Destructive Develop (Basic Panel)**: Real-time WebGL2 preview with Temperature, Tint, Exposure, Contrast, Highlights, Shadows, Whites, Blacks, Vibrance, Saturation. Double-click slider/label to reset individual adjustment.
- [x] **Feedback & Comparison**: Live 256-bin RGB + Luminance Histogram, Before/After toggle (`\`), Reset All Edits.
- [x] **Export & Catalog**: Single-photo full-resolution JPEG (quality 1–100) / PNG export with matching Rust 7-step edit pipeline; Remove Photo from Catalog (strictly non-destructive to source file).
- [x] **Keyboard-First Core**: `G`, `D`, `E`, `P`, `X`, `U`, `0–5`, `6–9`, `\`, Arrow navigation, `Ctrl/Cmd+Shift+E`, `Escape`.

---

### Sprint 2 — Workflow Power (*Confidence & Speed*) — **DONE**
*See full engineering & QA spec in [sprint-02.md](file:///c:/Users/Yoav/darkknight/docs/sprints/sprint-02.md).*
- **Epic 2.1: Undo/Redo & Clickable Edit History Panel**
  - Per-photo edit history stack (`Ctrl/Cmd+Z` Undo, `Ctrl/Cmd+Shift+Z` / `Ctrl+Y` Redo) with continuous slider-drag coalescing into one clean step on release/commit.
  - Left-panel **History** list in Develop displaying descriptive steps (e.g., `Original`, `Exposure +1.25`, `Preset: Portra Warm`, `Auto Tone`) with click-to-jump non-destructive time travel.
- **Epic 2.2: Snapshots (Persistent Named Bookmarks)**
  - Left-panel **Snapshots** section in Develop persisted in SQLite (`snapshots` table) & Browser storage: save named states (e.g., `Warm Sunset Cut`, `B&W Print Master`), click to apply, delete unwanted snapshots.
- **Epic 2.3: Built-In & Custom Develop Presets (with Live Hover Preview)**
  - Left-panel **Presets** browser in Develop seeded with 8 curated photographic presets (*Portra Warm*, *Tri-X Monochrome*, *Velvia Vivid*, *Cine Teal & Orange*, *Matte Film*, *Golden Hour*, *Moody Noir*, *Natural Clarity*).
  - Hovering any preset previews its look live on the WebGL2 canvas without modifying saved edits; clicking applies it and logs a history step.
  - Create custom User Presets (persisted in SQLite `presets` table) and delete user presets (built-ins protected).
- **Epic 2.4: Copy / Paste Develop Settings**
  - `Ctrl/Cmd+Shift+C` opens the **Copy Settings** selective checklist modal (grouped by White Balance, Tone, Presence with Check All / Check None).
  - `Ctrl/Cmd+Shift+V` pastes selected settings onto the active photo (from Develop or Library), logs a history step, and shows a confirmation toast.
- **Epic 2.5: Histogram-Driven Auto Tone**
  - One-click **Auto** button in the Basic panel Tone section analyzes the source photo's luminance distribution and applies balanced Exposure, Contrast, Highlights, Shadows, Whites, and Blacks in one undoable step.
- **Epic 2.6: Photographer Polish Wins**
  - **Split-Screen Before/After (`Y`)**: Draggable vertical Before/After wipe rendered directly in WebGL2 at 60fps alongside existing full-frame toggle (`\`).
  - **Keyboard Shortcuts Cheat Sheet (`?`)**: Global dark modal accessible via `?` key or TopBar `?` button summarizing every darkroom shortcut.

---

### Sprint 3 — Precision Craft & Color (*3-Branch Pipelined Sprint*) — **IN QA**
*See full 3-branch engineering & QA spec in [sprint-03.md](file:///c:/Users/Yoav/darkknight/docs/sprints/sprint-03.md).*
- **Branch A (`feat/s3-rust-engine`)**: Backward-compatible `EditSettings` schema extension (`#[serde(default)]` with `cropW = 1.0`, `cropH = 1.0`) + full-resolution Rust export pipeline for Crop, Straighten, 90° Rotate, Flip H/V, Parametric Tone Curve, 8-Channel HSL, Clarity, Dehaze, and Post-Crop Vignette.
- **Branch B (`feat/s3-crop-zoom-clipping`)**:
  - Interactive **Crop & Straighten Overlay (`R`)** with Rule-of-Thirds grid, aspect ratio presets (`Original`, `Free`, `1:1`, `4:3`, `3:2`, `16:9`, `4:5`), Straighten (`-45°..+45°`), Rotate 90° CW/CCW (`]`/`[`), Flip H/V.
  - **Develop Zoom & Pan (`Z`)**: Fit / 50% / 100% / 200% zoom selector + click-drag panning when zoomed.
  - **Highlight & Shadow Clipping Overlays (`J`)**: Real-time WebGL2 red/blue clipping warnings + clickable Histogram corner warning triangles.
- **Branch C (`feat/s3-tone-curve-hsl`)**:
  - **Interactive Parametric Tone Curve**: Live SVG transfer curve graph + 4 zone sliders (`Highlights`, `Lights`, `Darks`, `Shadows`) with direct quadrant dragging.
  - **8-Channel HSL / Color Mixer**: Red, Orange, Yellow, Green, Aqua, Blue, Purple, Magenta across `Hue`, `Saturation`, `Luminance`, and `All` tabs.
  - **Effects & Presence Upgrade**: `Clarity`, `Dehaze`, and `Post-Crop Vignette` sliders.

---

### Sprint 4 — Studio & RAW Workflow (*3-Branch Pipelined Sprint*) — **SPEC READY**
*See full 3-branch engineering & QA spec in [sprint-04.md](file:///c:/Users/Yoav/darkknight/docs/sprints/sprint-04.md).*
- **Branch A (`feat/s4-raw-batch-rust`)**:
  - Pure-Rust **Native RAW Decoding** (`rawloader`) for `.dng`, `.cr2`, `.nef`, `.arw`, `.raf`, `.orf`, `.rw2` with Bayer demosaicing, camera WB, and sRGB gamma into cached thumbnails/previews/full-res export.
  - **Virtual Copies** (`is_virtual_copy`, `parent_photo_id`, `copy_name`, master-only partial unique index on `file_path`) + `create_virtual_copy` IPC command.
  - **Collections** (`collections` + `collection_photos` SQLite tables) + 5 Collection IPC commands.
  - **Batch Export** (`export_batch` IPC command: naming templates `{original}`/`{date}`/`{seq}`, longest-edge resize, JPEG/PNG/WebP, Split Toning + Sharpness + Film Grain export parity).
- **Branch B (`feat/s4-library-studio`)**:
  - **Collections & Folder Sidebar** in Library with `+` Create Collection, photo counts, add/remove photos, and filter toggle.
  - **Virtual Copies UI** (`Ctrl/Cmd+'` + Inspector button + folded-corner `VC` badge with independent edits/ratings).
  - **Multi-Select** (`Shift+Click`, `Ctrl/Cmd+Click`, `Ctrl/Cmd+A`) across Grid & Filmstrip + **Side-by-Side Compare View (`C`)** (locked Select vs cycling Candidate with direct culling).
- **Branch C (`feat/s4-batch-export-polish`)**:
  - **Batch Export Modal**: Single & multi-selected photo export, JPEG/PNG/WebP, longest-edge resize, naming templates with live preview, progress bar, and summary toast.
  - **Color Grading (Split Toning) & Detail/Grain Panel**: Shadows & Highlights Hue/Saturation + Balance, Sharpness, and Film Grain.

---

### Stabilization Sprint S4.5 (`v0.4.5`) — *Hardening & Speed* — **SPEC READY**
*Co-authored with Principal Software Architect in [sprint-04-stabilization.md](file:///c:/Users/Yoav/darkknight/docs/sprints/sprint-04-stabilization.md) covering `ARCH-001`–`ARCH-009` + `ARCH-011`. Runs immediately after Sprint 4 (`v0.4.0`) and before Sprint 5 (`v0.5.0`).*
- **Zero New Feature Bloat:** 100% focused on architectural quality, measurable speed, and crash-proof reliability.
- **Branch A (`stab/s45-rust-perf-modular`)**: `ARCH-004`, `ARCH-008`, `ARCH-006` (Rust), `ARCH-009` (Rust), `ARCH-011` (Rust) — Rayon-parallel export (`<= 800ms` 24MP, `< 500MB` RAM), skip `powf` at `exposure == 0`, batched SQLite `import_folder` + indexes, modular `src-tauri/src/imaging/` submodules (`< 350 LOC` each), `PRAGMA user_version` `migrations.rs` with `.bak` backups, 2 GB disk cache cap, strict Tauri CSP & version `0.4.5`.
- **Branch B (`stab/s45-webgl-fbo-resilience`)**: `ARCH-001`, `ARCH-003`, `ARCH-005` (React + WebGL), `ARCH-009` (Engine Bench) — 2-pass WebGL2 FBO pipeline (1× color pass), dedicated `256×256` unclipped Histogram FBO (`<= 2ms`), canonical types & math + `shared/builtin_presets.json` + `shared/pipeline_golden_vectors.json` (`<= 2/255` delta across Rust/TS/WebGL2), scoped `<ErrorBoundary>`, `webglcontextlost`/`webglcontextrestored` auto-recovery, export context-leak fix.
- **Branch C (`stab/s45-store-perf-virtualization`)**: `ARCH-002`, `ARCH-005` (Storage), `ARCH-006` (FE), `ARCH-007`, `ARCH-009` (Library Bench), `ARCH-011` (FE) — Zustand domain stores (`catalogStore`, `developStore`, `viewportStore`, `uiStore`, 0 fan-out re-renders on slider scrub), off-React bounded LRU `MediaCache` + concurrency-limited thumbnail queue (`<= 6`), virtualized `LibraryGrid` & `Filmstrip` (`<= 80` DOM cards on 500+ photos), corrupt `localStorage` self-healing & `QuotaExceededError` toast, lazy `demoGallery` code-splitting.

---

### Sprint 5 — Local Adjustments & Selective Masking (*3-Branch Pipelined Sprint*) — **DONE**
*Shipped & approved (`v0.5.0`: 42/42 E2E, 123/123 Vitest, 0 bugs). Spec in [sprint-05.md](file:///c:/Users/Yoav/darkknight/docs/sprints/sprint-05.md) (including Architect task `ARCH-010`).*
- **Branch A (`feat/s5-mask-engine-rust`)**: `MaskLayer` (`linear` / `radial` / `luminance`) + `MaskAdjustments` (9 local sliders) in `EditSettings.masks: Vec<MaskLayer>` (`#[serde(default)]`), pure-Rust `masks.rs` full-resolution CPU compositing in `imaging/pipeline.rs`, and Rust integration tests.
- **Branch B (`feat/s5-mask-renderer-canvas`)**: Real-time WebGL2/Canvas2D compositing of up to 8 masks per photo, interactive on-canvas Linear & Radial draggable handles (`M` / `Shift+M`), and Ruby-Red Mask Overlay (`O`).
- **Branch C (`feat/s5-mask-panel-ui`)**: Isolated `MasksPanel.tsx` + `maskMath.ts` + `masks.css` + `CopySettingsModal.tsx` (`ARCH-010`) + Vitest suite.

---

### Sprint 6 — Pro Studio Organization & Finishing (*3-Branch Pipelined Sprint*) — **DONE**
*Shipped & approved (`v0.6.0`: 49/49 E2E, 152/152 Vitest, 0 app bugs). Spec in [sprint-06.md](file:///c:/Users/Yoav/darkknight/docs/sprints/sprint-06.md).*
- **Branch A (`feat/s6-studio-rust`)**: SQLite `v3` migration (`keywords`, `photo_keywords`, `smart_collections` + 3 starter Smart Collections), dynamic Smart Collection rule evaluation, pure-Rust `.xmp` sidecar export/import (`export_xmp_sidecar` / `import_xmp_sidecar`), optical Lens Corrections (Distortion, CA, Defringe, Lens Vignette) & antialiased Export Text Watermark renderer in `imaging/`.
- **Branch B (`feat/s6-survey-keywords-ui`)**: **Survey View (`N`)** multi-photo finalist grid with one-click dismiss (`×`), **Keywording Panel** (pills, autocomplete, click-to-filter, XMP export/import), and **Smart Collections Builder** modal & Library sidebar.
- **Branch C (`feat/s6-lens-watermark-ui`)**: Isolated **Lens Corrections Panel** (Distortion, Chromatic Aberration, Defringe, Lens Vignette) + **Export Watermark Controls** (text, opacity, font size, interactive 3×3 9-grid position picker, live preview) + Vitest suite.

---

### Stabilization Sprint S6.5 (`v0.6.5`) — *Architecture Paydown & Scale* — **DONE**
*Shipped & approved (`v0.6.5`: 14/14 Architect tasks closed, 209ms photo switch, +2.99MB heap, 94KB gzip main chunk, 49/49 E2E, 159/159 Vitest). Spec in [sprint-06-stabilization.md](file:///c:/Users/Yoav/darkknight/docs/sprints/sprint-06-stabilization.md).*
- **Zero New Feature Bloat:** 100% architecture paydown, parity alignment, resilience, and scale hardening.
- **Branch A (`stab/s65-rust-parity-streaming`)**: `ARCH-014` Rust — Rust golden parity test asserting 42 vectors (incl. Masks & Lens) `<= 2/255`, aligned Sharpness radius & `grainSize` + algebraic exposure, `cachePath` for `asset://` streaming, Tauri `CloseRequested` pending-edit flush.
- **Branch B (`stab/s65-store-errorboundaries`)**: `ARCH-013` — Phase 2 `useDarkKnightStore.tsx` split into `CatalogContext`, `DevelopContext`, `ViewportContext`, `UiContext` (each `< 450 LOC`, 0 fan-out re-renders on slider drags & thumb loads), scoped `<ErrorBoundary>`s in `App.tsx`, and `LibraryLoupe` error handling + offline UI.
- **Branch C (`stab/s65-pipeline-css-modular`)**: `ARCH-012` + `ARCH-014` FE — Decomposed `colorPipeline.ts` into `src/engine/pipeline/*` (`< 450 LOC` each), extracted `shared/builtin_presets.json`, added Mask/Lens golden vectors, wired `convertFileSrc` & close-flush listener in `backend.ts`, modularized `darkroom.css` into 6 stylesheets (`< 500 LOC` each), added `"bench"` script.

---

### Sprint 7 — Pro Darkroom Mastery (*3-Branch Pipelined Sprint*) — **DONE**
*Shipped & tagged (`v0.7.0`). Spec in [sprint-07.md](file:///c:/Users/Yoav/darkknight/docs/sprints/sprint-07.md).*
- **Branch A (`feat/s7-mastery-rust`)**: Backward-compatible `EditSettings` extensions for **RGB Point Tone Curves** (`pointCurveRgb/Red/Green/Blue`, `default_identity_curve`), **Spot Removal Heal/Clone** (`spots: Vec<SpotRemoval>`, up to 32 spots), and **Camera Color Calibration** (`calShadowTint` + RGB Primary Hue/Sat), plus exact Rust export parity in `imaging/{color_math,pipeline}.rs`.
- **Branch B (`feat/s7-healing-histogram-engine`)**: **Direct 5-Zone Interactive Histogram Scrubbing** (`Blacks`/`Shadows`/`Exposure`/`Highlights`/`Whites`), on-canvas **Spot Removal Overlay (`Q`)**, **Preset Strength (`0–200%`)** + `.dkpreset` JSON import/export, and WebGL2 256×1 `u_pointCurveLut` + Calibration matrix + Spot shader/Canvas2D support.
- **Branch C (`feat/s7-calibration-pointcurve-ui`)**: Isolated **Interactive RGB Point Curve Editor** (SVG Fritsch–Carlson monotonic cubic spline across `RGB`/`R`/`G`/`B`), **Camera Calibration Panel**, **Spot Removal Panel**, and `masteryMath.test.ts` Vitest suite.

---

### Sprint 8 — Studio Finishing & Colorist Ergonomics (*3-Branch Pipelined Sprint*) — **IN QA**
*Merged (`215/215` Vitest); in QA. Spec in [sprint-08.md](file:///c:/Users/Yoav/darkknight/docs/sprints/sprint-08.md).*
- **Branch A (`feat/s8-denoise-presets-rust`)**: Edge-preserving bilateral **Luminance NR** (`nrLuminance`) & YCbCr **Color NR** (`nrColor`) in `rayon`-parallel `imaging/denoise.rs` + SQLite `v4` **Export Presets** (`export_presets` table seeded with 4 built-ins + `list_export_presets`, `create_export_preset`, `delete_export_preset`).
- **Branch B (`feat/s8-wb-eyedropper-reference`)**: **White Balance Eyedropper Picker (`W`)** with live RGB reticle, side-by-side **Reference View (`Shift+R`)** with Filmstrip pinning, **Auto-Advance Culling (`CapsLock` / FilterBar toggle)**, and WebGL2/Canvas2D Noise Reduction rendering.
- **Branch C (`feat/s8-denoise-export-presets-ui`)**: Isolated `NoiseReductionSection.tsx` (Luminance & Color NR sliders), `ExportPresetsBar.tsx` (drop-in preset selector + save/delete bar for `BatchExportModal`), `denoiseMath.ts`, and `denoiseMath.test.ts` Vitest suite.

---

### Stabilization Sprint S8.5 (`v0.8.5`) — *Deep Modularization, Parity & Performance* — **SPEC READY**
*Co-authored with Principal Software Architect in [sprint-08-stabilization.md](file:///c:/Users/Yoav/darkknight/docs/sprints/sprint-08-stabilization.md) closing **100% (17/17)** of `docs/ARCHITECT_TASKS.md` (`ARCH-015`, `ARCH-016`, `ARCH-017`). Runs immediately after Sprint 8 (`v0.8.0`) and before Sprint 9 (`v0.9.0`).*
- **Zero New Feature Bloat:** 100% modularization, cross-engine parity, desktop IPC performance, and `CopySettingsModal` completeness.
- **Branch A (`stab/s85-rust-db-modular`)**: `ARCH-016` + `ARCH-017` Rust — Decompose `db.rs` (~1,770 LOC) into `db/{mod,photos,presets,collections,studio}.rs` (`< 450 LOC` each), load `shared/builtin_presets.json` via `include_str!`, omit redundant desktop Base64 `data_url` when `cache_path` succeeds (`> 95%` IPC cut), and verify all **54** golden vectors in `parity_tests.rs`.
- **Branch B (`stab/s85-backend-types-modular`)**: `ARCH-015` + `ARCH-016` FE — Decompose `backend.ts` (~2,450 LOC) into `backend/{types,browserCatalog,browserStudio,browserXmp,tauriClient,index}.ts` (`< 450 LOC` each) and `darkknight.ts` (~1,900 LOC) into `types/{photo,edits,studio,ipc,index}.ts` (`< 450 LOC` each) + convert parallel sprint type files into thin re-export shims.
- **Branch C (`stab/s85-webgl-parity-copy`)**: `ARCH-017` FE + Parity — Extract `previewImageCache.ts` & `blobExporter.ts` so `webglRenderer.ts` drops `< 900 LOC`, expand `shared/pipeline_golden_vectors.json` from 42 → **54 vectors** (covering S7 Point Curves, Calibration, Spots & S8 Noise Reduction), and upgrade `CopySettingsModal.tsx` for full Sprint 1–8 coverage.

---

### Sprint 9 — Canon CR3 & EOS R50 Native RAW Pipeline (*P0 User Request — 3-Branch Pipelined Sprint*) — **SPEC READY**
*See full 3-branch engineering & QA spec in [sprint-09.md](file:///c:/Users/Yoav/darkknight/docs/sprints/sprint-09.md).*
- **Branch A (`feat/s9-cr3-rust-engine`)**: Pure-Rust `rawler` upgrade for full 14-bit Canon `.CR3`/CRX + EOS R50 (with WB multipliers & Camera RGB → sRGB color matrix + C-RAW fallback), fast `THMB`/`PRVW` embedded JPEG thumbnail extraction, `CMT1`/`CMT2` CR3 EXIF parser, `.cr3` registration across importer & Smart Collection `"raw"`, `CameraProfile` export parity, and synthetic EOS R50 `.CR3` integration tests.
- **Branch B (`feat/s9-cr3-frontend-browser`)**: `"cr3"` in `RAW_FORMATS` + Smart Collection `"raw"`, crisp `CR3`/`RAW` badges across Grid/Filmstrip/Inspector/Compare/Survey, Canon EOS R50 `.CR3` Demo Sample photo (`DK_005_Atrium_R50.CR3`, keeping demo count = 6), Browser drag-and-drop & file picker `.CR3`/image importer, and WebGL2/Canvas2D `CameraProfile` rendering.
- **Branch C (`feat/s9-cr3-parser-rawpanel`)**: Zero-dependency pure-TypeScript Canon CR3 ISOBMFF parser (`cr3Parser.ts` extracting `ftyp`/`moov`/`uuid`/`CMT1`/`CMT2`/`THMB`/`PRVW`), `RawInfoBanner.tsx` (RAW/Camera metadata + 5-profile Camera Color Profile selector), and `cr3Parser.test.ts` Vitest suite with synthetic EOS R50 `.CR3` fixtures.

---

### Sprint 10 — Blown-Out Alt-Drag, Auto Enhance, AI Super Resolution (2×/4×), Night Denoise & `ARCH-019` (*P0 User Requests — 3-Branch Pipelined Sprint*) — **SPEC READY**
*See full 3-branch engineering & QA spec in [sprint-10.md](file:///c:/Users/Yoav/darkknight/docs/sprints/sprint-10.md).*
- **Branch A (`feat/s10-superres-night-rust`)**: `rayon`-parallel `imaging/super_res.rs` (Catmull-Rom/Lanczos3 `2×`/`4×` + 2-iter IBP + Sobel halo-free detail synthesis + `.onnx` header validator) + IPC #34 `enhance_photo_super_res` (creates non-destructive `_Enhanced-SR2x/4x.png` photo); upgraded Multi-Scale Night Denoise (`nrNightMode`, `nrDetail`, `nrSmoothness`) in `denoise.rs`.
- **Branch B (`feat/s10-altclip-auto-webgl`)**: `Alt`-Drag Highlight/Shadow Threshold Clipping Mask (`u_clippingThresholdMode` per-channel pure black/white mask) + prominent dedicated `Clipping (J)` button in `DevelopToolbar.tsx`, 1-Click `Auto Enhance` (`Shift+A`: trimmed Gray-World Auto WB + Auto Tone + Vibrance/Clarity/Dehaze), WebGL2 Multi-Scale Night Denoise, and **`ARCH-019`** (`#ifdef ENABLE_SPOTS` lazy shader variant dropping Develop first-frame compile from `3,116 ms` → `< 850 ms`!).
- **Branch C (`feat/s10-superres-night-ui`)**: Isolated `superResEngine.ts` (pure-TS `2×`/`4×` IBP + Sobel engine & ONNX validator), `SuperResolutionModal.tsx` (`Ctrl+Shift+I` interactive split `1×` vs `2×`/`4×` preview + `.onnx` loader), `NightDenoiseControls.tsx` (1-click `Night Denoise` button + `Night Mode`, `Detail Preservation`, `Color Smoothness`), and `superResEngine.test.ts` Vitest suite.

---

### Deepening Sprint D1 (`v0.11.0`) — *Photographic Intelligence: Auto Enhance & Studio-Grade Night Denoise* — **SPEC READY**
*See full 3-branch engineering & IQ gate spec in [sprint-11-deepening-iq.md](file:///c:/Users/Yoav/darkknight/docs/sprints/sprint-11-deepening-iq.md).*
- **Branch A (`deep/d1-rust-nlm-denoise`)**: Upgrade `src-tauri/src/imaging/denoise.rs` to `rayon`-parallel **3×3 Patch-Based Non-Local Means (NLM)** luminance denoising + **Point-Star / Micro-Edge Protector** + **2-Scale Luminance-Guided YCbCr Chroma Denoise**, verified with quantitative starry-night Rust IQ tests (`>= 65%` sky variance drop, `>= 75%` chroma blotch drop, `>= 85%` star peak retention, `>= +3.0 dB` PSNR).
- **Branch B (`deep/d1-auto-enhance-webgl`)**: Real 2D `160×120` **Deep Scene-Adaptive Auto Enhance** (`sceneAutoEnhance.ts`): 6-class Scene Classifier (*Night*, *Golden Hour/Sunset*, *Backlit*, *Flat/Overcast*, *Well-Exposed*, *Monochrome*), **Shades-of-Gray (`p=6`) + Neutral-Weighted AWB** with sunset/skin-tone damping, **Immerkaer Laplacian noise estimation** (0 Clarity on noisy night shots!), inverse-saturation **Adaptive Vibrance**, **Zero-Clipping Iterative Tone Solver**, detected scene pill in Develop, and star-protected WebGL2 Night Denoise shader.
- **Branch C (`deep/d1-detail-loupe-iq-tests`)**: Pure-TS `nightDenoise.ts`, studio embedded **100% 1:1 Live Draggable Detail Loupe** (`DetailLoupePreview.tsx`) inside `NoiseReductionSection`, and automated **6-Scene Quantitative Image Quality Test Suite (`tests/quality/imageQuality.test.ts`)**.

---

### Deepening Sprint D2 (`v0.12.0`) — *RAW Color Science, Filmic Highlight Roll-Off & Super Resolution Quality* — **PLANNED**
- **Camera-Calibrated Color Science**: Dual-illuminant / Canon EOS R50 tuned camera matrices, smooth **Filmic Highlight Shoulder Roll-Off** (graceful highlight compression instead of harsh linear RGB clipping), and hue-preserving exposure/highlight recovery.
- **Super Resolution Quality Upgrade**: Multi-orientation edge-directed interpolation, anti-aliasing for fine diagonal lines/foliage, improved IBP convergence & texture-preserving detail synthesis tested quantitatively on high-frequency resolution charts.
- **Cross-Engine Parity & IQ**: Expand golden vectors to 60+ covering filmic highlight roll-off, Night Patch-NLM, and Camera Profiles across WebGL2, TS, and Rust.

---

### Deepening Sprint D3 (`v0.13.0`) — *Zero-Sloppiness UX Craft, HiDPI Sharpness & Sub-Second Performance* — **PLANNED**
- **HiDPI & Visual Crispness**: Pixel-exact `devicePixelRatio` canvas & histogram rendering on 2×/Retina/4K displays, zero layout shift, refined panel spacing, focus rings, tooltips, and polished empty/error/loading states across every view.
- **Silky Pro Ergonomics**: Fine-step keyboard nudging (`↑`/`↓` on sliders), smooth wheel/pinch zoom centered on cursor, instant filmstrip hover preview, and `< 500 ms` Develop cold start + 1,000-photo Library soak test.
- **Architect Audit Closure**: Execute all new P0/P1 findings from the Principal Software Architect's post-Sprint 10/D2 audit.

---

### Parked Future Ideas *(Frozen Until User Re-Opens Feature Expansion)*
- Adjustment Brush (`K`) & Color Range Masks, HSL Targeted Adjustment Tool (TAT), Treatment B&W (`V`), 3-Way Color Grading Wheels, Watch Folders / Camera Tethering, Map/GPS.

---

## Continuous Photographer Polish Backlog (Cross-Cutting UX Ideas)
High-leverage ergonomic upgrades conceived from real darkroom sessions:
- **Preset Strength / Amount Slider (`0–200%`)**: Scale any applied preset up or down smoothly (one of modern non-destructive darkrooms' most-loved additions).
- **Direct Interactive Histogram Dragging**: Drag horizontally directly inside the Blacks / Shadows / Exposure / Highlights / Whites zones of the Histogram to adjust the corresponding slider organically.
- **Auto-Advance Mode (`Caps Lock`)**: Automatically advance to the next photo immediately after pressing a star rating (`0–5`), flag (`P`/`X`), or color label (`6–9`).
- **Lights Out Mode (`L`)**: Cycle UI dim (`Normal` -> `Dimmed 70%` -> `Blackout`) so only the photograph is visible.
- **Info Overlay Cycle (`I`)**: Toggle subtle corner EXIF/filename HUD on Loupe & Develop canvas (`Off` -> `Filename + Date` -> `Exposure + Lens`).
- **Solo Mode Panels**: Optional accordion behavior where expanding one Develop panel automatically collapses others to eliminate vertical scrolling.
- **Catalog Health & Auto-Backup**: Automatic timestamped SQLite catalog snapshots on exit, plus "Import/Export Presets (.dkpreset JSON)" sharing.
- **Edited Grid Thumbnails**: Render lightweight client-side CSS/WebGL edit previews on Grid cards so edited photos immediately reflect their color grade in the Library Grid as well as Loupe/Develop.
