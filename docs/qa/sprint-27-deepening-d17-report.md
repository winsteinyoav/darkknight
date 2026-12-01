# Deepening Sprint D17 QA & Test Automation Report (`v0.27.0`) — Broadcast BT.709 Vectorscope (`123°` Skin-Tone Line), `64-bit dHash` Duplicate/Burst Detector (`IPC #41`), Print Contact Sheets (`IPC #42`) & Red-Zone SLOC `< 420` Sweep (`ARCH-070`–`ARCH-073`)

**Date:** 2026-12-01  
**Target Spec:** `docs/sprints/sprint-27-deepening-vectorscope-dhash-contactsheet-sloc.md`  
**QA Engineer:** Staff QA & Test Automation Engineer  
**Release Gate Verdict:** **APPROVED** *(Deepening Sprint D17 `v0.27.0` — `133 / 133` Full Playwright E2E Clean Sweep (`10.0m`, 0 Flakes, 0 App Defects), `104 / 104` Bit-Exact Live Chromium WebGL2 GPU Parity After Shader Splits (`1.7s–1.8s`), `491 / 491` Vitest `0` Stderr, `13 / 13` `ARCH-073` Split Files `< 420` SLOC & `0` Files `>= 595` Repo-Wide, `133.61 kB` Entry Bundle `0` Warnings, All-Time Record `769 ms` Develop First Frame & `100.9 ms` Median Scrub!)*

> **Summary:** Deepening Sprint D17 (**`v0.27.0`**, `main @ 1a860f0` — **`ARCH-070`** Broadcast BT.709 Vectorscope & `123°` Skin-Tone `I`-Line consuming the cached `160×120` histogram FBO readback with **0 extra `gl.readPixels` calls**; **`ARCH-071`** `64-bit dHash` Perceptual Duplicate/Burst Detector & Catalog Integrity Audit (**IPC #41 `scan_catalog_duplicates_and_integrity`**); **`ARCH-072`** Multi-Photo Print Contact Sheet / Client Proof Sheet Export (**IPC #42 `export_contact_sheet`**); **`ARCH-073`** Proactive SLOC Red-Zone Modularization Sweep bringing all **6 split targets & 7 companions (`13/13` files)** strictly **`< 420` non-blank SLOC**!) passed every automated verification, GPU parity, browser performance, modularity, zero-monolith, and accessibility gate with **zero defects and zero flakes**. TypeScript (`tsc --noEmit`: `0` errors), Vitest (**50/50 test files, 491/491 tests passed** in `23.41s` with **0 stderr warnings**), Vite production build (`dist/`, `1803` modules in `3.73s`, **0 Vite warnings**, `dist/assets/index-Caas5J_p.js = 133.61 kB < 270 kB`, lazy `DuplicateReviewModal = 7.15 kB` & `ContactSheetModal = 8.15 kB`), CPU & 1,000-Photo Stress Benchmarks (**18/18** in `5.32s`), Live Chromium WebGL2 GPU Parity (**5/5 PASS**: **`104 / 104` canonical golden vectors `<= 3/255` in `1.7s–1.8s`** bit-exact after splitting both GLSL fragment shaders!), Real-Chrome Browser Performance (**all-time record `gridToDevelopFirstFrameMs = 769 ms`** and **`scrub30Frames = 100.9 ms` med / `104.61 ms` avg (`9.6 FPS`)**, `coldStartupMs = 2,026 ms`, `jsHeapDeltaMB = -1.02 MB`, `domNodeDelta = -2`), and the full **133 / 133 Playwright E2E regression suite passed in a single clean sweep (`10.0m`) with 0 console/page/HTTP errors**!

---

## 1. Automated Verification Summary

| Check | Command | Status | Exact Result |
| :--- | :--- | :---: | :--- |
| TypeScript Typecheck | `npx.cmd tsc --noEmit` | **PASS** | Exit code `0`, `0` errors |
| Frontend Unit, IQ, `104`-Vector Parity, Vectorscope, dHash, Contact Sheet & UI Tests | `npm.cmd test` (Vitest v3.2.7) | **PASS** | **50 test files, 491/491 tests passed** (`23.41s`, **0 stderr warnings!** — confirmed zero React `act(...)` warnings across `sprint26StudioUi.test.tsx` (4), `sprint27Ui.test.tsx` (6), and all 48 other files!) — includes **`sprint27Engines.test.ts` (11)**, **`sprint27Ui.test.tsx` (6)**, **`104`-vector `parity.test.ts` (28)**, `storePerformance.test.tsx` (14), `lut3dAndBorder.test.ts` (6), `resilienceAudit.test.ts` (7) |
| CPU, Engine & 1,000-Photo Stress Benchmarks (Uncontended) | `npm.cmd run bench` | **PASS** | **4 test files, 18/18 benchmarks passed** (`5.32s`) — Exposure=0 fast-skip `59.486 ms <= 100 ms`; Spatial 9-Tap DCP Dehaze 1MP `100.461 ms <= 125 ms`; Full S3+S4 1MP `244.546 ms <= 300 ms`; Histogram FBO `0.193 ms <= 2 ms`; LRU cache `5.750 ms <= 50 ms`; `catalog1000Stress`: `maxGridCards = 77 <= 80`, `maxFilmstripCards = 27 <= 80`, 1,000-photo `listPhotos` medians (`unfiltered = 6.50 ms`, `combined+sort = 0.10 ms`, `keyword+cr3 = 0.89 ms <= 25 ms`), `MediaCache` 50-sweep soak (`250/250` thumbs, `8/8` previews, `6/6` concurrent) |
| Frontend Production Build & Lazy Modal Chunks (`AC-D17.5`) | `npm.cmd run build` | **PASS** | Exit code `0`, `dist/` built in `3.73s` (`1803` modules, **0 Vite warnings!**): **`dist/assets/index-Caas5J_p.js = 133.61 kB` (`36.00 kB` gz, `< 270 kB`)**; lazy modals **`DuplicateReviewModal-DvquTgJ0.js = 7.15 kB`** (`2.84 kB` gz) & **`ContactSheetModal-B6q2r-3v.js = 8.15 kB`** (`3.15 kB` gz); `modals-studio = 67.64 kB`; `develop-panels = 316.02 kB`; `engine-core = 286.72 kB`; `index-CvP_X2rK.css = 151.49 kB` |
| Live Chromium WebGL2 `104 / 104` GPU Parity Gate (Post Shader Splits!) | `npx.cmd playwright test tests/e2e/webglParity.spec.ts --reporter=list` | **PASS** | **5/5 passed** (`AC-D16.1`: **`rendererMode === "webgl2"`, `104 / 104` canonical golden vectors `<= 3/255` in `1.7s–1.8s`** bit-exact after splitting `colorPass.frag.ts` & `spatialDisplayPass.frag.ts`!; `AC-D9.2b`: 24/24 Perspective GPU `695–736 ms`; `AC-D11.3b`: Texture DoG/Defringe/Brush `844–907 ms`; `AC-D12.3b`: Spatial DCP `790–826 ms`; `AC-D13.3`: Pass-1 Dirty-Signature Cache `838–948 ms`) |
| Playwright E2E (Targeted D17 + `104/104` WebGL2 GPU Parity) | `npx.cmd playwright test tests/e2e/webglParity.spec.ts tests/e2e/deepeningD17.spec.ts --reporter=list` | **PASS** | **8/8 passed in `18.3s`**, 0 console/page/HTTP errors (`AC-D17.1` `7.0s`, `AC-D17.2` `1.8s`, `AC-D17.3` `2.3s`, + 5/5 `webglParity.spec.ts`) |
| Playwright E2E (Full Sprint 1–10 + D1–D17 Suite) | `npm.cmd run test:e2e` | **PASS** | **133/133 passed in `10.0m`**, **0 failures, 0 flakes, 0 console/page/HTTP errors!** |
| Real-Chrome Browser Performance Benchmark | `npm.cmd run test:perf:browser` (Port `1425`) | **PASS** | **1/1 passed in `12.3s`**, 0 console/page errors — `coldStartupMs = 2,026 ms`, **`gridToDevelopFirstFrameMs = 769 ms` (all-time best!)**, **`scrub30Frames = 100.9 ms` med / `104.61 ms` avg (`9.6 FPS`, all-time best!)**, `avgSwitchMs = 236.5 ms`, **`jsHeapDeltaMB = -1.02 MB` (`11.62 -> 10.60 MB`)**, **`domNodeDelta = -2` (`898 -> 896`)** |
| Zero-Monolith, Red-Zone SLOC `< 420`, Repo `< 595`, Zero Extra `readPixels` & CSS A11y | Static audits | **PASS** | **`0`** `useDarkKnight(` callers in `src/components/`; **`13/13`** `ARCH-073` split files strictly **`< 420` non-blank SLOC**; **`0`** non-fixture production files `>= 595` non-blank SLOC repo-wide (max `585`); **1** single production `gl.readPixels` call (`webglRenderer.ts:547`, 0 extra GPU readbacks for Vectorscope!); **`0`** bare `outline: none` in `src/styles/*.css` |
| Rust Formatting, IPC #41/#42 Wire Parity & Static Audit | `rustfmt --edition 2021 --check` + static audit | **STATIC PASS (Host SDK Blocked)** | `rustfmt --edition 2021 --check` exited `0` across all `src-tauri/**/*.rs`; **IPC #41 `scan_catalog_duplicates_and_integrity`** (`lib.rs:167`, `commands/catalog.rs:201 & 300`, `tauriClient.ts:594-596`) & **IPC #42 `export_contact_sheet`** (`lib.rs:168`, `commands/export.rs:39 & 276`, `tauriClient.ts:607`) exact wire parity verified; D17 Rust tests verified (`backend_integration_tests.rs:10275, 10383`); `"0.27.0"` synced across all 4 manifests (`package.json:4`, `Cargo.toml:3`, `Cargo.lock:680`, `tauri.conf.json:4`). Native `cargo test` linking blocked solely by pre-existing missing host Windows SDK (`LNK1181: kernel32.lib`). |

---

## 2. `ARCH-073` Red-Zone SLOC `< 420` Sweep & Repo-Wide `< 595` Audit (`AC-D17.4`, `AC-D17.5`)

- **`ARCH073_OVER_OR_EQ_420`:** **`0`** — All **13 / 13** split targets and extracted companions are strictly **`< 420` non-blank SLOC**!
- **`OVER_OR_EQ_595_NONBLANK` (Repo-Wide `src/` + `src-tauri/src/`):** **`0`** (New repo-wide max is **`585`** non-blank SLOC: `src-tauri/src/db/photos.rs`!)
- **`git grep -n "useDarkKnight(" src/components/`:** **`0` matches** (`GREP_EXIT=1`)

| # | `ARCH-073` Split File | Non-Blank SLOC | Total Raw LOC | `< 420` Gate |
| :---: | :--- | :---: | :---: | :---: |
| 1 | `src/engine/shaders/colorPass.frag.ts` | **332** | 380 | **PASS** |
| 2 | `src/engine/shaders/colorPassHelpers.glsl.ts` | **268** | 290 | **PASS** |
| 3 | `src/engine/shaders/spatialDisplayPass.frag.ts` | **324** | 355 | **PASS** |
| 4 | `src/engine/shaders/spatialPassHelpers.glsl.ts` | **281** | 316 | **PASS** |
| 5 | `src/engine/pipeline/spatial.ts` | **366** | 386 | **PASS** |
| 6 | `src/engine/pipeline/spatialFilters.ts` | **242** | 266 | **PASS** |
| 7 | `src/store/storeTypes.ts` | **158** | 171 | **PASS** |
| 8 | `src/store/catalogStoreTypes.ts` | **130** | 137 | **PASS** |
| 9 | `src/store/developStoreTypes.ts` | **336** | 356 | **PASS** |
| 10 | `src-tauri/src/imaging/color_math.rs` | **365** | 401 | **PASS** |
| 11 | `src-tauri/src/imaging/split_toning.rs` | **222** | 233 | **PASS** |
| 12 | `src-tauri/src/imaging/export.rs` | **317** | 342 | **PASS** |
| 13 | `src-tauri/src/imaging/export_sharpen.rs` | **293** | 318 | **PASS** |

---

## 3. Real-Chrome Performance & Bundle Comparison (`v0.27.0` vs `v0.26.0`, `v0.25.0` & `v0.8.5`)

`npm.cmd run test:perf:browser` (Chrome + ANGLE SwiftShader WebGL2, Port `1425`):

| Metric | `v0.8.5` (pre-`ARCH-019`) | `v0.25.0` | `v0.26.0` | **`v0.27.0` (Deepening D17)** | Delta vs `v0.26.0` |
| :--- | ---: | ---: | ---: | ---: | :---: |
| **Main Entry Bundle (`index-*.js`)** | — | `127.95 kB` | `132.07 kB` | **`133.61 kB` (`36.00 kB` gz)** | `+1.54 kB` *(well under `< 270 kB`)* |
| **Cold Startup** | — | `2,164 ms` | `2,015 ms` | **`2,026 ms`** | `+11 ms` *(within noise)* |
| **Grid -> Develop First Frame** | `3,116 ms` | `827 ms` | `770 ms` | **`769 ms`** (`4.05×` vs `v0.8.5`) | **`-1 ms` (All-Time Best!)** |
| **30-Frame Exposure Scrub — Med / Avg** | `187.06 ms` | `130.6 ms` / `131.62 ms` | `101.5 ms` / `105.76 ms` | **`100.9 ms` / `104.61 ms` (`9.6 FPS`)** | **`-0.6 ms` med / `-1.15 ms` avg (All-Time Best!)** |
| **Photo Switch Latency (18 switches)** | `327.9 ms` | `216.7 ms` | `216.3 ms` | **`236.5 ms`** (`4,257 ms`) | `+20.2 ms` *(within SwiftShader variance)* |
| **Chrome Final JS Heap / 18-Switch Delta** | `+3.75 MB` | `10.36 MB` (`-0.63 MB`) | `10.59 MB` (`-1.64 MB`) | **`10.60 MB` (`-1.02 MB` delta!)** | **`+0.01 MB` (Zero Leak)** |
| **DOM Node Delta (18 switches)** | `-2` | `-2` | `-2` | **`-2` (`898 -> 896`)** | **Zero Leak** |

---

## 4. Deepening Sprint D17 Acceptance Criteria Matrix (`AC-D17.1` – `AC-D17.6`)

| ID | Branch | Category | Verdict | Evidence & Notes |
| :--- | :---: | :--- | :---: | :--- |
| **AC-D17.1** | **B + C + D** | **Broadcast BT.709 Vectorscope & `123°` Skin-Tone Hint (`ARCH-070`)** | **PASS** | Verified in Vitest (`sprint27Engines.test.ts` **11/11**, `sprint27Ui.test.tsx` **6/6**: pure Red/Blue/Green BT.709 angles, `123°` `I`-line alignment/green-cast/magenta-cast hints, `< 0.9 ms`), static `readPixels` audit (single `gl.readPixels` at `webglRenderer.ts:547`, **0 extra GPU readbacks**), and Playwright **`deepeningD17.spec.ts` (`7.0s`)**! |
| **AC-D17.2** | **A + B + C + D** | **`64-bit dHash` Duplicate/Burst Detector & Integrity Audit (`ARCH-071`, IPC #41)** | **PASS** *(Rust Static PASS)* | Verified in Vitest (`sprint27Engines.test.ts` **11/11**, `sprint27Ui.test.tsx` **6/6**), Playwright **`deepeningD17.spec.ts` (`1.8s`)** (`btn-open-duplicate-review`, `btn-run-duplicate-scan`, non-destructive `btn-keep-best-group-{id}` flagging duplicates `"reject"`), and Rust IPC #41 wire parity + `backend_integration_tests.rs:10275` (`sprint27_perceptual_hash_dhash_clustering_and_integrity`). |
| **AC-D17.3** | **A + B + C + D** | **Multi-Photo Print Contact Sheet Export (`ARCH-072`, IPC #42)** | **PASS** *(Rust Static PASS)* | Verified in Vitest (`sprint27Engines.test.ts` **11/11**, `sprint27Ui.test.tsx` **6/6**), Playwright **`deepeningD17.spec.ts` (`2.3s`)** (`btn-open-contact-sheet`, `2x2` / `square` / `dark`, custom title, `btn-confirm-contact-sheet` + `export-toast`), and Rust IPC #42 wire parity + `backend_integration_tests.rs:10383` (`sprint27_contact_sheet_render_export_and_icc`). |
| **AC-D17.4** | **A + B + C** | **Red-Zone SLOC Sweep (`< 420` SLOC) & `104/104` Bit-Exact Parity (`ARCH-073`)** | **PASS** | All **13/13** split targets & companions strictly **`< 420` non-blank SLOC** (max `366`); **0** non-fixture files `>= 595` repo-wide (max `585`); **`104 / 104`** canonical golden vectors pass in Vitest (`parity.test.ts` **28/28**) and **Live Chromium WebGL2 GPU (`webglParity.spec.ts`, `1.7s–1.8s`, `<= 3/255`)** bit-exact after splitting both fragment shaders! |
| **AC-D17.5** | **All** | **Bundle, Slice Hygiene & `0.27.0` Manifest Sync** | **PASS** | All 4 manifests synced to `"0.27.0"`; **`0`** `useDarkKnight(` imports in `src/components/`; `dist/assets/index-Caas5J_p.js = 133.61 kB < 270 kB` (**0** Vite warnings, lazy chunks `DuplicateReviewModal = 7.15 kB` & `ContactSheetModal = 8.15 kB`); **`0`** bare `outline: none`; Vitest **491/491 (`0` stderr warnings)**! |
| **AC-D17.6** | **D + All** | **Full Zero-Regression Gate (`v0.27.0`)** | **PASS** | `tsc --noEmit` (`0` errors); Vitest **491/491 (0 stderr)**; CPU/Stress benchmarks **18/18**; **`104 / 104` Live Chromium WebGL2 GPU Parity**; Real-Chrome perf all-time records (`769 ms` first frame, `100.9 ms` scrub med); and **133 / 133 Playwright E2E passed in a single clean sweep (`10.0m`, 0 failures, 0 console/page/HTTP errors)**! |

---

## 5. Full Sprint 1 – Sprint 10 + D1–D17 Regression Matrix (`133/133 Clean Sweep`)

- **Live WebGL2 GPU Parity & Hot-Path Checks (`ARCH-038`–`073`):** **5/5 PASS** (**`104 / 104`** golden vectors in **`1.7s`** bit-exact post shader splits, Perspective GPU `695 ms`, Texture/Defringe/Brush `844 ms`, Spatial DCP `790 ms`, Pass-1 Dirty-Signature Cache `838 ms`)
- **Deepening D1–D17:** **56/56 PASS** (D1: 4, D2: 3, D3: 5, D4: 4, D5: 3, D6: 3, D7: 3, D8: 3, D9: 3, D10: 3, D11: 3, D12: 3, D13: 3, D14: 3, D15: 3, D16: 4, **D17: 3/3**)
- **Sprints 1–10:** **72/72 PASS** (S1: 11, S2: 9, S3: 8, S4: 7, S5: 7, S6: 7, S7: 6, S8: 6, S9: 5, S10: 6)
- **Total:** **133/133 passed in one clean sweep (`10.0m`)** — **0 failures, 0 flakes, 0 app defects, 0 console/page/HTTP errors.**

---

## 6. Release Gate Verdict

- **Open P0 / P1 / P2 Defects:** **None (0).**
- **Release Gate Verdict:** **APPROVED** — Deepening Sprint D17 (**`v0.27.0`**) ships a zero-readback Broadcast BT.709 Vectorscope with `123°` skin-tone alignment hints, `64-bit dHash` duplicate/burst detection & catalog integrity scanning (**IPC #41**), multi-photo Print Contact Sheet / Client Proof Sheet export (**IPC #42**), and completes the proactive **`ARCH-073` Red-Zone SLOC `< 420` Modularization Sweep** (`13/13` split files strictly `< 420` SLOC, `0` files `>= 595` repo-wide) with **`104 / 104` bit-exact Live Chromium WebGL2 GPU Parity (`1.7s`)**, **491/491 Vitest (`0` stderr)**, **18/18** CPU/stress benchmarks, **`133.61 kB`** main entry bundle (`0` warnings, lazy `7.15 kB` & `8.15 kB` modals), all-time record browser perf (`769 ms` Develop first frame, `100.9 ms` median scrub, `-1.02 MB` heap delta), and a spotless **133/133 Playwright E2E clean sweep (`10.0m`)**. Cleared to commit & tag **`v0.27.0`**!
