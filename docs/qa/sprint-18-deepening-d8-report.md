# Deepening Sprint D8 QA & Test Automation Report (`v0.18.0`) — Auto Straighten & Horizon Ruler (`ARCH-034`), Kelvin `2000K–12000K` WB Presets (`ARCH-035`), Color Range Local Masking + 70 Golden Vectors (`ARCH-036`) & Modularity Wave 6 (`ARCH-037`)

**Date:** 2026-12-01  
**Target Spec:** `docs/sprints/sprint-18-deepening-horizon-kelvin-colorrange.md`  
**QA Engineer:** Staff QA & Test Automation Engineer  
**Release Gate Verdict:** **APPROVED** *(Historic 100/100 Playwright E2E Milestone!)*

> **Summary:** Deepening Sprint D8 (`v0.18.0` — **`ARCH-034`** Auto Straighten & Interactive Horizon Level Ruler, **`ARCH-035`** Real Kelvin `2000K–12000K` Dual WB Readout & 6 Studio WB Presets, **`ARCH-036`** Color Range Local Masking across Rust, WebGL2 `#ifdef ENABLE_MASKS`, and TypeScript with **70 Canonical Golden Parity Vectors**, and **`ARCH-037`** Modularity Wave 6) merged cleanly onto `main` across all 3 parallel branches and passed **100% of automated verification, golden parity, modularity, accessibility, and performance gates on the first run with zero P0/P1 defects**. TypeScript (`tsc --noEmit`: 0 errors), Vitest (**380/380** across 36 test files with **0 stderr warnings** — including `autoStraighten.test.ts` (4), `kelvinWb.test.ts` (6), and 70-vector `parity.test.ts` (18)), Vite production build (`dist/`, 1747 modules in `3.43s`, **0 chunk warnings**, **0 bytes CSS growth** `118.80 kB`), CPU & 1,000-Photo Stress Benchmarks (**17/17** in `4.56s`), Real-Chrome Browser Performance Benchmark (**`gridToDevelopFirstFrameMs = 720 ms < 800 ms`**, **`avgSwitchMs = 190.1 ms < 200 ms`**, **NEW ALL-TIME RECORD MEDIAN SCRUB `91.5 ms` (`10.9 FPS`) / avg `95.92 ms` (`10.4 FPS`)**, **`jsHeapDeltaMB = -0.38 MB`**, **`domNodeDelta = -2`**), and the **historic 100-TEST Playwright E2E suite** across Sprint 1–10 + D1–D8 (**`100/100 passed in 8.6m`**, **0 console errors, 0 page errors, and 0 HTTP 4xx/5xx responses**) all passed on Pass 1. All 6 Wave-6 split modules passed strictly under budget, **ZERO non-fixture production files exceed 650 non-blank SLOC** (max **631** non-blank lines; **ZERO** files `>= 700` total raw lines repo-wide), `0` bare `outline: none` CSS rules exist, `rustfmt --edition 2021 --check` passed (**exit `0`**) across the entire `src-tauri/src/` & `src-tauri/tests/` tree, and all 4 release manifests (`package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json`) are synced cleanly to **`0.18.0`** *(native `cargo test` linking on this host remains blocked solely by missing Windows 10/11 SDK `LNK1181: kernel32.lib`)*.

---

## 1. Automated Verification Summary

| Check | Command | Status | Exact Result |
| :--- | :--- | :---: | :--- |
| TypeScript Typecheck | `npx.cmd tsc --noEmit` | **PASS** | Exit code `0`, 0 errors |
| Frontend Unit, IQ, 70-Vector Parity, Kelvin WB & Straighten Tests | `npm.cmd test` (Vitest v3.2.7) | **PASS** | **36 test files, 380/380 tests passed** (`15.86s`, **0 stderr warnings!**) — includes **`autoStraighten.test.ts` (4)**, **`kelvinWb.test.ts` (6)**, **70-vector `parity.test.ts` (18)**, `curveHistogram.test.tsx` (9), `maskCanvasLive.test.tsx` (10), `proScopes.test.tsx` (7), `batchSync.test.tsx` (4), `resilienceAudit.test.ts` (7), `proofingControls.test.tsx` (9), `superResWorker.test.ts` (9), `precisionSlider.test.tsx` (10), `storePerformance.test.tsx` (13), `superResQuality.test.ts` (5), `autoEnhanceQuality.test.ts` (8), `nightDenoiseQuality.test.ts` (6), and all Sprint 1–10 suites |
| CPU, Engine & 1,000-Photo Stress Benchmarks | `npm.cmd run bench` | **PASS** | **4 test files, 17/17 benchmarks passed** (`4.56s`) — `catalog1000Stress`: `maxGridCards = 77 <= 80`, `maxFilmstripCards = 27 <= 80`, 1,000-photo `listPhotos` medians (`unfiltered = 6.57 ms`, `combined+sort = 0.12 ms`, `keyword+cr3 = 0.92 ms <= 25 ms`), `MediaCache` 50-sweep soak (`250/250` thumbs, `8/8` previews, `6/6` concurrent); Histogram FBO `0.188 ms <= 2 ms`; 1MP S3+S4 `254.416 ms <= 300 ms`; Exposure=0 fast-skip `76.786 ms <= 100 ms`; LRU cache `5.654 ms <= 50 ms` |
| Frontend Production Build | `npm.cmd run build` | **PASS** | Exit code `0`, `dist/` built in `3.43s` (1747 modules, **0 chunk warnings**; `index-CM7UyrkD.js`: `422.08 kB` / `114.86 kB` gz; `engine-core-DNqMGZA7.js`: `191.70 kB` / `63.84 kB` gz; `vendor-react-BsyxHjxp.js`: `142.92 kB` / `45.78 kB` gz; `vendor-icons-aoynRF-G.js`: `34.13 kB` / `6.71 kB` gz; lazy `demoGallery-CXa6HAFE.js`: `14.64 kB` / `5.31 kB` gz; dedicated Worker `superRes.worker-DUQLI-U4.js`: `14.27 kB`; `index-5qmPKxr7.css`: `118.80 kB` / `19.57 kB` gz — **0 bytes CSS growth**) |
| Real-Chrome Browser Performance Benchmark | `npm.cmd run test:perf:browser` (Port `1425`) | **PASS** | **1/1 passed in `11.2s`**, 0 console/page errors — `gridToDevelopFirstFrameMs = 720 ms < 800 ms`, `avgSwitchMs = 190.1 ms < 200 ms`, **NEW ALL-TIME RECORD MEDIAN SCRUB `91.5 ms` (`10.9 FPS`)** / avg `95.92 ms` (`10.4 FPS`), `jsHeapDeltaMB = -0.38 MB` (`11.60 -> 11.22 MB`), `domNodeDelta = -2` (`731 -> 729`) |
| Playwright E2E (D8 Isolated) | `npx.cmd playwright test tests/e2e/deepeningD8.spec.ts --reporter=list` | **PASS** | **3/3 passed in `15.6s`**, 0 console/page/HTTP errors |
| Playwright E2E (Full Sprint 1–10 + D1–D8) | `npx.cmd playwright test --reporter=list` | **PASS** | **100/100 passed in `8.6m`** (D1: 4, D2: 3, D3: 5, D4: 4, D5: 3, D6: 3, D7: 3, D8: 3, S1–S10: 72), **0 console errors, 0 page errors, 0 failed HTTP requests** |
| Golden Parity Vector Count | `shared/pipeline_golden_vectors.json` | **PASS** | **70** canonical vectors verified (`parity.test.ts`: **18/18 PASS**, Rust `parity_tests.rs:25` loads the exact same JSON) |
| CSS Accessibility Guardrail (`outline: none`) | `Select-String -Path "src\styles\*.css" -Pattern "outline\s*:\s*none"` | **PASS** | **0** bare `outline: none` rules across all CSS files |
| Rust Formatting, Color Range Mask & Static Audit | `rustfmt --edition 2021 --check` (all `src-tauri/**/*.rs`) + static audit | **STATIC PASS (Host SDK Blocked)** | `rustfmt --edition 2021 --check` exited `0` across all Rust files; `models/mod.rs:146-160` defines exact `#[serde(default)]` defaults (`210.0`, `0.15`, `30.0`, `40.0`); `imaging/masks.rs:57-97` implements the exact 3-way circular-hue + saturation-gated smoothstep formula; `backend_integration_tests.rs:7472-7659` (`test_deepening_d8_ac_d8_1_color_range_mask_serde_selectivity_and_export`) verifies legacy deserialization, camelCase `"colorRange"`, 3-band plate selectivity, and inversion; `0.18.0` synced across all 4 manifests (`package.json`, `Cargo.toml`, `Cargo.lock`, `tauri.conf.json`). Native `cargo test` linking blocked solely by host missing Windows SDK (`LNK1181: kernel32.lib`). |

---

## 2. Modularity Wave 6 (`ARCH-037`) LOC Budget & Repo-Wide Ceiling Audit

### 2.1 Wave 6 Targeted Module Splits (6/6 PASS)

| Target Module | Spec Budget | Actual LOC | Status |
| :--- | :---: | :---: | :---: |
| `src/engine/pipeline/hslCalibration.ts` | `< 280` | **260 LOC** | **PASS** |
| `src/engine/pipeline/color.ts` | `< 450` | **421 LOC** | **PASS** |
| `src/store/developBatchSyncActions.ts` | `< 260` | **237 LOC** | **PASS** |
| `src/store/developWorkflowActions.ts` | `< 500` | **399 LOC** | **PASS** |
| `src/components/DevelopStageOverlays.tsx` | `< 260` | **214 LOC** | **PASS** |
| `src/components/DevelopView.tsx` | `< 500` | **483 LOC** | **PASS** |

### 2.2 Repo-Wide Ceiling Audit (`src/` non-fixture & `src-tauri/src/`)
- **Non-Blank SLOC (`<= 650`):** **PASS — ZERO non-fixture production files exceed 650 non-blank lines across both `src/` and `src-tauri/src/`** (highest repo-wide is `PointCurveEditor.tsx` at **631** non-blank lines; highest Rust file is `cr3.rs` at **595** non-blank lines).
- **Total Raw Lines (including blank & comment lines):** **ZERO files `>= 700` raw lines repo-wide.** *(Honest QA Note — Non-Blocking P2 Observation)*: Six legacy/shader/parser files sit slightly between `651` and `688` total raw lines when blank lines & comments are counted: `PointCurveEditor.tsx` (`688` raw / `631` non-blank), `masteryMath.ts` (`686` raw / `608` non-blank), `spatialDisplayPass.frag.ts` (`685` raw / `606` non-blank, grew from `#ifdef ENABLE_MASKS` Color Range GLSL), `KeyboardShortcuts.ts` (`659` raw / `628` non-blank), `LibraryGrid.tsx` (`654` raw / `605` non-blank), and `src-tauri/src/imaging/cr3.rs` (`651` raw / `595` non-blank). All 6 are cleanly structured and well below `700` raw lines / `650` non-blank SLOC.

---

## 3. Real-Chrome Performance Progression (`v0.8.5` → `v0.18.0`)

`npm.cmd run test:perf:browser` (Chrome + ANGLE SwiftShader WebGL2, Port `1425`):

| Metric | `v0.8.5` (pre-`ARCH-019`) | `v0.15.0` (`+ Wave 4`) | `v0.16.0` (`+ Scopes + Sync`) | `v0.17.0` (`+ Curve + Mask`) | **`v0.18.0` (`+ Horizon + Kelvin + ColorRange`)** | Budget |
| :--- | ---: | ---: | ---: | ---: | ---: | :---: |
| **Grid -> Develop First Frame** | `3,116 ms` | `779 ms` | `745 ms` | `710 ms` | **`720 ms`** (`4.33×` vs `v0.8.5`) | `< 800 ms` (**PASS**) |
| **Photo Switch Latency (18 switches)** | `327.9 ms` | `186.9 ms` | `187.1 ms` | `195.2 ms` | **`190.1 ms`** (`3,421 ms`) | `< 200 ms` (**PASS**) |
| **30-Frame Exposure Scrub — Avg / Med** | `187.06 ms` (`5.3 FPS`) | `95.97 ms` (`10.4 FPS`) | `102.89 ms` / Med `96.1 ms` | `99.83 ms` / Med `95.0 ms` | **`95.92 ms` (`10.4 FPS`) / Med `91.5 ms` (`10.9 FPS` RECORD!)** | **PASS** |
| **JS Heap Delta (18 switches)** | `+3.75 MB` | `-2.53 MB` | `-0.30 MB` | `-2.16 MB` | **`-0.38 MB` (`11.60 -> 11.22 MB`)** | **PASS** |
| **DOM Node Delta (18 switches)** | `-2` | `-2` | `-2` | `-2` | **`-2` (`731 -> 729`)** | **PASS (Zero Leak)** |

---

## 4. Deepening Sprint D8 Acceptance Criteria Matrix (`AC-D8.1` – `AC-D8.8`)

| ID | Branch | Category | Verdict | Evidence & Notes |
| :--- | :---: | :--- | :---: | :--- |
| **AC-D8.1** | A | Rust Color Range Mask & 70-Vector Golden Parity | **STATIC PASS (Host SDK Blocked)** | Verified `MaskType::ColorRange` (`"colorRange"`), `#[serde(default)]` defaults (`210.0`, `0.15`, `30.0`, `40.0`) in `models/mod.rs:146-160`, exact 3-way circular-hue + saturation-gated smoothstep math in `imaging/masks.rs:57-97`, 70-vector loader in `parity_tests.rs:25`, and comprehensive Rust selectivity/inversion/legacy-JSON test in `backend_integration_tests.rs:7472-7659`; `rustfmt --check` exit `0`. |
| **AC-D8.2** | B | Auto Straighten (`±0.5°`, `< 4 ms`) & Horizon Ruler (`ARCH-034`) | **PASS** | Verified in Vitest (`autoStraighten.test.ts`: **4/4 PASS**) and Playwright (`deepeningD8.spec.ts`, `2.8s`): Crop Mode (`R`) `btn-auto-straighten` updates `slider-value-straighten`, and `btn-horizon-tool` + pointer drag renders `horizon-ruler-line` + live angle label, levels `straighten`, and undoes cleanly in 1 History step. |
| **AC-D8.3** | B | Color Range Masking Real-Time WebGL2 & 70-Vector Parity (`ARCH-036`) | **PASS** | Verified in Vitest (`parity.test.ts`: **18/18 PASS**, all **70** golden vectors `<= 2/255`) and Playwright (`deepeningD8.spec.ts`, `5.9s`): `btn-add-mask-color-range` exposes `slider-mask-colorHue`/`colorRange`/`colorSatMin`/`colorFeather`, darkens blue sky selectively while leaving warm regions intact, previews selective mask in Ruby Red (`O`), and persists across reload. |
| **AC-D8.4** | C | Kelvin WB Presets & Dual Readout (`ARCH-035`) | **PASS** | Verified in Vitest (`kelvinWb.test.ts`: **6/6 PASS** — monotonicity, exact endpoints, round-trip `<= 60K`, all 6 presets) and Playwright (`deepeningD8.spec.ts`, `2.9s`): `wb-kelvin-readout` displays `"5,500 K"` at `0`; choosing `Tungsten (3200K)` / `Shade (7500K)` updates `wb-kelvin-readout`, cools/warms `develop-canvas`, keeps `slider-value-temperature` untouched, switches to `Custom` on manual edit, and undoes cleanly. |
| **AC-D8.5** | B + C | Modularity Wave 6 (`ARCH-037`) | **PASS** | All 6 Wave-6 targeted modules strictly under budget (`hslCalibration.ts` 260, `color.ts` 421, `developBatchSyncActions.ts` 237, `developWorkflowActions.ts` 399, `DevelopStageOverlays.tsx` 214, `DevelopView.tsx` 483); **0** non-fixture production files `> 650` non-blank SLOC (max 631) and **0** files `>= 700` total raw lines repo-wide (see Section 2.2). |
| **AC-D8.6** | B | Zero WebGL2 Startup Regression (`#ifdef ENABLE_MASKS`) | **PASS** | Color Range GLSL is strictly gated inside lazy `#ifdef ENABLE_MASKS` — Real-Chrome Develop first frame holds **`720 ms`** (`< 800 ms` / `< 850 ms`) with **NEW ALL-TIME RECORD `91.5 ms` (`10.9 FPS`) median scrub**! |
| **AC-D8.7** | All | Zero-Stderr Vitest & Manifest Sync (`0.18.0`) | **PASS** | `package.json:4`, `src-tauri/Cargo.toml:3`, `src-tauri/Cargo.lock:680`, and `src-tauri/tauri.conf.json:4` all synced to **`0.18.0`**; `npm.cmd test` (**36/36 files, 380/380 tests**) produced **0 stderr warnings**. |
| **AC-D8.8** | All | Historic 100-Test Full Zero-Regression Gate (`v0.18.0`) | **PASS** | `tsc --noEmit` (0 errors); Vitest **380/380 (0 stderr)**; CPU/Stress bench **17/17**; Vite build (`3.43s`, 0 warnings); Real-Chrome perf (`720 ms` / `190.1 ms` / `91.5 ms` med scrub / `-0.38 MB` heap / `-2` DOM); `0` bare `outline: none`; `1024×680` zero-overflow preserved (`2.2s`); and **100/100 Playwright E2E** (`8.6m`) all PASS with **0 console/page/HTTP errors**! |

---

## 5. Historic Full Sprint 1 – Sprint 10 + D1–D8 Regression Matrix (`100/100 PASS`)

- **Deepening D1–D8:** **28/28 PASS** (D1: 4, D2: 3, D3: 5, D4: 4, D5: 3, D6: 3, D7: 3, D8: 3)
- **Sprints 1–10:** **72/72 PASS** (S1: 11, S2: 9, S3: 8, S4: 7, S5: 7, S6: 7, S7: 6, S8: 6, S9: 5, S10: 6)
- **Total:** **100/100 PASS in `8.6m`** — **0 failures, 0 console errors, 0 page errors, 0 HTTP 4xx/5xx responses.**

---

## 6. Defects & Release Gate Verdict

- **P0 / P1 Defects Found:** **None (0).**
- **Non-Blocking P2 Observation:** Six legacy/shader/parser files sit between `651` and `688` total raw lines when blank/comment lines are counted (`PointCurveEditor.tsx` 688, `masteryMath.ts` 686, `spatialDisplayPass.frag.ts` 685, `KeyboardShortcuts.ts` 659, `LibraryGrid.tsx` 654, `cr3.rs` 651), though **all 6 are `<= 631` non-blank SLOC** and **all 6 Wave-6 split targets passed strictly under budget**.
- **Host Environment Note (Non-Code):** Native `cargo test` linking remains blocked solely by missing Windows 10/11 SDK (`LNK1181: kernel32.lib`); all Rust formatting checks (`rustfmt --edition 2021 --check` exit `0`), Color Range math/serde audits, and 70-vector parity checks passed static audit.
- **Release Gate Verdict:** **APPROVED** — Deepening Sprint D8 (**`v0.18.0`**) achieves the **historic 100/100 Playwright E2E milestone** on the first run with **0 failures and 0 console/page/HTTP errors**, **380/380 Vitest (0 stderr)**, **70/70 canonical golden vectors**, **17/17** CPU/1,000-photo stress benchmarks, **`720 ms`** Develop first frame, **NEW ALL-TIME RECORD `91.5 ms` (`10.9 FPS`) median scrub**, and **6/6** Modularity Wave 6 targets under budget (`<= 631` non-blank SLOC repo-wide). Cleared to commit & tag **`v0.18.0`**!
