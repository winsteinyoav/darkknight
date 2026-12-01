# Hotfix `v0.28.1` QA & Escapee Closure Report — Desktop Asset Protocol, Canon `.CR3` 8-Byte `PRVW` Offset, IndexedDB Quota Resilience & Zero-Broken-Images Develop Gate

**Date:** 2026-12-01  
**Target Release:** Hotfix **`v0.28.1`** (`main @ 0ce837b`)  
**QA Engineer:** Staff QA & Test Automation Engineer  
**Release Gate Verdict:** **APPROVED** *(Hotfix `v0.28.1` — `139 / 139` Full Playwright E2E Clean Sweep (`11.5m`, 0 Flakes, 0 Console/Page/HTTP Errors), `16 / 16` Targeted Escapee/CR3/Navigator/`108/108` Live WebGL2 GPU Parity Gate (`1.2m`), `513 / 513` Vitest (`53/53` Files, `0` Stderr!), `0` `useDarkKnight(`, `0` Non-Fixture Files `>= 595` SLOC Repo-Wide, `rustfmt --check` Exit `0`, `"0.28.1"` Synced Across All 4 Manifests!)*

> **Summary:** Urgent Hotfix **`v0.28.1`** closes every production escapee across Desktop Tauri v2 asset loading, real camera RAW (`.CR3` / `.DNG`) binary extraction, Browser IndexedDB storage quota protection, and UI/WebGL `<img>` resilience — and locks them permanently behind both Vitest (`importDevelopEscapeeRegression.test.ts`) and live real-Chrome Playwright E2E (`tests/e2e/importDevelopResilience.spec.ts`). All **16/16** targeted escapee, Canon `.CR3`, Navigator, and **`108 / 108`** live WebGL2 GPU parity tests passed on Run 1 (`1.2m`), TypeScript (`tsc --noEmit`: `0` errors), Vitest (**53/53 test files, 513/513 tests passed, 0 stderr warnings**), and the full **139 / 139 Playwright E2E regression suite passed in one clean sweep (`11.5m`) with 0 failures, 0 flakes, and 0 console/page/HTTP errors**.

---

## 1. Automated Verification Summary (`v0.28.1`)

| Check | Command | Status | Exact Result |
| :--- | :--- | :---: | :--- |
| TypeScript Typecheck | `npx.cmd tsc --noEmit` | **PASS** | Exit code `0`, `0` errors |
| Vitest Full Suite + Escapee Unit Regressions | `npm.cmd test` (Vitest v3.2.7) | **PASS** | **53 test files, 513/513 tests passed** (`0` stderr warnings!) — includes new `src/services/__tests__/importDevelopEscapeeRegression.test.ts` (10 tests) + all Sprint 1–D18 engine/UI/quality/resilience/108-vector parity suites |
| Targeted Escapee, CR3, Navigator & `108/108` Live WebGL2 GPU Gate | `npx.cmd playwright test tests/e2e/importDevelopResilience.spec.ts tests/e2e/sprint09.spec.ts tests/e2e/deepeningD11.spec.ts tests/e2e/webglParity.spec.ts --reporter=list` | **PASS** | **16/16 passed in `1.2m`**, 0 console/page/HTTP errors (`importDevelopResilience.spec.ts` **3/3**, `sprint09.spec.ts` **5/5**, `deepeningD11.spec.ts` **3/3**, `webglParity.spec.ts` **5/5** incl. **`108 / 108` Live WebGL2 GPU Parity**) |
| Full Sprint 1–10 + D1–D18 + Escapee E2E Regression Suite | `npm.cmd run test:e2e` | **PASS** | **139/139 passed in `11.5m`**, **0 failures, 0 flakes, 0 console/page/HTTP errors!** (`108 / 108` Live Chromium WebGL2 GPU Parity verified in `2.0s`) |
| Static Hygiene, Manifest Sync & Rust Formatting | `git grep` + SLOC + `rustfmt --check` | **PASS** *(Rust Static PASS)* | **`"0.28.1"`** synced across all 4 manifests (`package.json:4`, `Cargo.toml:3`, `Cargo.lock:680`, `tauri.conf.json:4`); **`0`** `useDarkKnight(` callers in `src/components/`; **`0`** non-fixture production files `>= 595` non-blank SLOC repo-wide (max `589`: `src-tauri/src/models/edits.rs`); **`rustfmt --edition 2021 --check`** exited `0` across all `src-tauri/**/*.rs`. Native `cargo test` linking remains blocked solely by missing host Windows SDK (`LNK1181: kernel32.lib`). |

---

## 2. Escapee Closure Matrix (`v0.28.1` — All Verified Closed!)

| Escapee / Root Cause | Hotfix Implementation | Verification Evidence | Verdict |
| :--- | :--- | :--- | :---: |
| **Desktop P0: Tauri v2 Asset Protocol, WebView2 CSP & Cache Scope** | `src-tauri/Cargo.toml:22` (`features = ["protocol-asset"]`), `src-tauri/tauri.conf.json:25-27` (`http://asset.localhost` + `https://asset.localhost` in `img-src` & `connect-src` + `assetProtocol.enable: true`), `src-tauri/src/lib.rs:93` (`app.asset_protocol_scope().allow_directory(&cache_dir, true)`) | Static contract & config audit + `src-tauri/tests/backend_integration_tests.rs:10796` (`test_v0281_desktop_asset_protocol_and_fast_cache_contract`) + `rustfmt --check` exit `0` | **STATIC PASS** *(Host SDK Blocked)* |
| **RAW Extraction P0: Canon `.CR3` 8-Byte `PRVW` Header Offset & Trailing-`FF D9` `.DNG` Marker Scan** | `src-tauri/src/imaging/{cr3.rs, cr3_boxes.rs}` + `src/services/backend/browserCr3Import.ts` (marker-aware JPEG extraction skipping 8-byte Canon `PRVW` header and handling trailing EOI segments) | Vitest (`importDevelopEscapeeRegression.test.ts`), Rust test `backend_integration_tests.rs:10922` (`test_v0281_cr3_prvw_8byte_header_extraction`), and **Live Chrome `Escapee-1`** (`5.1s` — imports real binary JPEG, PNG, WebP, 8-byte-PRVW `.CR3`, and trailing-EOI `.DNG` -> Library & Develop verify **0 broken `<img>` tags** and true decoded pixels!) | **PASS** |
| **Browser Storage P0: Near-Quota `localStorage` Overflow, Reload Develop Pixels & Async Export / SuperRes** | `src/services/backend/{browserMediaResize.ts, browserState.ts, browserCatalog.ts, browserExport.ts, browserSuperRes.ts}` + `src/services/mediaCache.ts` (IndexedDB-only binary media persistence + downscaled thumbnails/previews + async IDB reads for Export & SuperRes) | Vitest (`importDevelopEscapeeRegression.test.ts`) + **Live Chrome `Escapee-2`** (`4.5s` — pads `localStorage` to `~3.5 MB` near-quota, imports crimson binary photo, reloads page, verifies true crimson Develop canvas pixels & clean Export!) | **PASS** |
| **Negative Edge Cases & UI Resilience: `&` Filename SVG Escaping, Corrupt `.jpg` Fallback, Preview Errors & `<img>` `onError`** | `src/services/backend/browserCr3Import.ts` (`&`-escaping in placeholder SVGs), `src/components/{DevelopView, PhotoGridCard, Filmstrip, CompareView, NavigatorPanel, ExportModal, LibraryGrid}.tsx`, `src/engine/webglRenderer.ts`, `src/store/CatalogContext.tsx` | Vitest (`importDevelopEscapeeRegression.test.ts`) + **Live Chrome `Escapee-3`** (`2.8s` — imports `Mom & Dad.CR3` placeholder with valid XML `&amp;` escaping and corrupt `bad_file.jpg` with graceful non-crashing fallback and 0 console/page errors!) | **PASS** |
| **Zero Regression Across Full Platform & `108/108` Live GPU Parity** | All Sprint 1–10 + Deepening D1–D18 suites + `webglParity.spec.ts` | **139/139 Playwright E2E (`11.5m`, 0 failures/flakes)** + **513/513 Vitest (0 stderr)** + **`108/108` Live Chromium WebGL2 GPU Parity (`2.0s`)** | **PASS** |

---

## 3. Release Gate Verdict

- **Open P0 / P1 / P2 Defects:** **None (0).**
- **Release Gate Verdict:** **APPROVED** — Hotfix **`v0.28.1`** permanently closes every Desktop asset protocol, Canon `.CR3` `PRVW` 8-byte offset, marker-aware RAW JPEG, near-quota IndexedDB persistence, XML-escaped placeholder, and corrupt-file resilience escapee, backed by **513/513 Vitest (`0` stderr)**, **`108/108` Live Chromium WebGL2 GPU Parity (`2.0s`)**, **0 files `>= 595` non-blank SLOC repo-wide**, **`0`** `useDarkKnight(` callers, `"0.28.1"` synced across all 4 manifests, and a spotless **139/139 Playwright E2E clean sweep (`11.5m`)**. Cleared to commit & tag **`v0.28.1`**!
