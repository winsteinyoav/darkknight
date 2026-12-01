# Deepening Sprint D17 Specification (`v0.27.0`) — Broadcast BT.709 Vectorscope (`123°` Skin-Tone Line), `64-bit dHash` Duplicate/Burst Detector, Print Contact Sheets & Red-Zone SLOC Sweep (`ARCH-070`–`ARCH-073`)

**Sprint Type:** **Full-Time Broadcast Color Scopes, Library Hygiene, Client Proof Sheets & Red-Zone SLOC Modularization Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Active — Launched Immediately After Deepening Sprint D16 (`v0.26.0` — `104/104` Live WebGL2 GPU Parity)  
**Architect Tasks Closed:** `ARCH-070` (Broadcast BT.709 Vectorscope & `123°` Skin-Tone `I`-Line Scope, `< 0.9 ms`, 0 extra GPU readbacks), `ARCH-071` (`64-bit dHash` Perceptual Duplicate/Burst Detector & Catalog Integrity Checker, IPC #41), `ARCH-072` (Multi-Photo Print Contact Sheet / Client Proof Sheet Export `2×2`–`5×5`, IPC #42), `ARCH-073` (Proactive SLOC Red-Zone Modularization Sweep: all 6 red-zone files `< 420` non-blank SLOC!)  
**Execution Model:** **4 Parallel Git Branches (Zero Merge Conflicts: A Rust, B Pure Engines & Shader/Spatial Splits, C UI & Lazy Modals + Store Types Split, D QA E2E)** -> Merge Integration -> QA Gate  
**Hard Engineering Ceilings:** All 6 red-zone files **`< 420` non-blank SLOC** & every non-fixture production file **`< 595` SLOC** • **`0`** `useDarkKnight(` imports in `src/components/**` • Main entry `dist/assets/index-*.js` **`< 270 kB`** (`0` Vite warnings) • **`0`** Vitest stderr warnings • **`104 / 104`** Bit-Exact Live Chromium WebGL2 GPU Parity (`<= 3/255`)

---

## 1. Sprint Goal & Photographer Value (`v0.27.0`)

Deepening Sprint D17 (`v0.27.0`) brings broadcast-grade portrait color verification, fast burst-shoot deduplication, and printable client proof sheets into DarkKnight while proactively splitting all 6 approaching-red-zone files below `420` SLOC:

1. **Broadcast BT.709 Vectorscope & `123°` Skin-Tone `I`-Line (`ARCH-070`)**: Switch the Scope panel to **Vectorscope** (`btn-histogram-mode-vectorscope`) to inspect live `Cb/Cr` chroma scatter against `75%`/`100%` Rec.709 targets (`R, Mg, B, Cy, G, Yl`), the **`123°` Skin-Tone `I`-Line**, and an automatic **Skin-Tone Cast Hint** (`vectorscope-skin-hint`) — running in **`< 0.9 ms`** directly off the cached `160×120` readback buffer with **0 extra `gl.readPixels` calls**!
2. **Smart `64-bit dHash` Duplicate / Burst Detector & Integrity Audit (`ARCH-071`)**: Scan 1,000 photos in **`< 40 ms`** (`rayon`-parallel in Rust + identical TS engine) to cluster exact/near duplicates (`Hamming <= 4`), rapid-fire bursts (`5..=10`), and missing/offline source files — with 1-click non-destructive **"Keep Best / Reject Rest"** (`flag = "reject"`, never deletes disk files!).
3. **Multi-Photo Print Contact Sheet / Client Proof Sheet (`ARCH-072`)**: Lay selected photos onto a printable `2×2`, `3×3`, `4×4`, or `5×5` Letter / A4 / Square / 4K proof sheet (`light` or `dark` archival mat, custom studio title, filenames + star ratings, embedded sRGB ICC) in both `rayon`-parallel Rust (`export_contact_sheet`) and Browser Canvas 2D!
4. **Proactive SLOC Red-Zone Modularization (`ARCH-073`)**: Split all 6 red-zone files (`colorPass.frag.ts`, `spatialDisplayPass.frag.ts`, `spatial.ts`, `storeTypes.ts`, `color_math.rs`, `export.rs`) strictly **`< 420` non-blank SLOC** while preserving **100% bit-exact `104/104` Live WebGL2 GPU parity**!

---

## 2. Four-Branch Zero-Conflict Ownership Matrix

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C/D) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d17-rust-dhash-contactsheet-sloc` | **Rust Dev** | `ARCH-071`, `ARCH-072`, `ARCH-073` *(Rust)* + `0.27.0` | `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` *(version `"0.27.0"`)*<br>`src-tauri/src/models/catalog.rs` *(add `DuplicateGroup`, `CatalogScanReport`, `ContactSheetGrid`, `ContactSheetPaper`, `ContactSheetTheme`, `ContactSheetOptions`, `ContactSheetResult`)*<br>`src-tauri/src/imaging/perceptual_hash.rs` *(new, `< 220` SLOC — `9×8` Rec.709 `64-bit dHash`, Hamming distance, Union-Find clustering, `rayon` scan)*<br>`src-tauri/src/imaging/contact_sheet.rs` *(new, `< 280` SLOC — `rayon`-parallel edit + Lanczos-3 grid sheet + header/labels + sRGB ICC)*<br>`src-tauri/src/imaging/split_toning.rs` *(new)* + `color_math.rs` *(`< 420` SLOC each)*<br>`src-tauri/src/imaging/export_sharpen.rs` *(new)* + `export.rs` *(`< 420` SLOC each)* + `imaging/mod.rs`<br>`src-tauri/src/commands/{mod.rs, catalog.rs, export.rs}` + `lib.rs` *(IPC **#41 `scan_catalog_duplicates_and_integrity`**, **#42 `export_contact_sheet`**)*<br>`src-tauri/tests/{backend_integration_tests.rs, parity_tests.rs}` |
| **Branch B**<br>`deep/d17-engines-vectorscope-dhash-sloc` | **Frontend Dev 1** | `ARCH-070`, `ARCH-071`, `ARCH-072` *(Pure Engines/Backend)* + `ARCH-073` *(Shaders/Spatial)* | `package.json` *(version `"0.27.0"`)*<br>`src/types/ipc.ts` *(`DuplicateGroup`, `CatalogScanReport`, `ContactSheet*`)*<br>`src/engine/vectorscopeMath.ts` *(new, `< 160` SLOC — BT.709 `Cb/Cr` scatter, 6 color targets, `123°` I-Line & skin-tone cast hint)*<br>`src/engine/perceptualHash.ts` *(new, `< 160` SLOC — exact `9×8` `64-bit dHash` & burst clustering matching Rust!)*<br>`src/engine/contactSheetRenderer.ts` *(new, `< 220` SLOC — Browser Canvas 2D proof sheet)*<br>`src/engine/shaders/{colorPass.frag.ts, colorPassHelpers.glsl.ts, spatialDisplayPass.frag.ts, spatialPassHelpers.glsl.ts}` *(each `< 420` SLOC, bit-exact `104/104` parity!)*<br>`src/engine/pipeline/{spatial.ts, spatialFilters.ts}` *(each `< 420` SLOC)*<br>`src/store/histogramChannel.ts`, `src/engine/webglRenderer.ts` *(expose cached `160×120` readback frame to Vectorscope — 0 extra `gl.readPixels`!)*<br>`src/services/backend/{types.ts, browserStudio.ts, browserExport.ts, tauriClient.ts}` *(`scanCatalogDuplicatesAndIntegrity`, `exportContactSheet`)*<br>`src/engine/__tests__/sprint27Engines.test.ts` *(new)* |
| **Branch C**<br>`deep/d17-ui-vectorscope-modals-storetypes` | **Frontend Dev 2** | `ARCH-070`/`ARCH-071`/`ARCH-072` *(UI/Lazy Modals)* + `ARCH-073` *(`storeTypes` Split)* | **ZERO overlap with A, B, or D!** *(Strict `0` `useDarkKnight(` usage!)*<br>`src/store/{storeTypes.ts, catalogStoreTypes.ts, developStoreTypes.ts}` *(each `< 420` SLOC, 100% re-exports preserved)* + `src/store/UiContext.tsx` *(`duplicateModalOpen`, `contactSheetModalOpen`)*<br>`src/components/VectorscopeCanvas.tsx` *(new, `< 220` SLOC — HiDPI circular graticule, `75%`/`100%` rings, 6 Rec.709 targets, `123°` I-Line & `vectorscope-skin-hint`)*<br>`src/components/Histogram.tsx` *(adds 4th mode `btn-histogram-mode-vectorscope` mounting `<VectorscopeCanvas />`)*<br>`src/components/DuplicateReviewModal.tsx` *(new, `< 320` SLOC, lazy-loaded via `React.lazy`)*<br>`src/components/ContactSheetModal.tsx` *(new, `< 280` SLOC, lazy-loaded via `React.lazy`)*<br>`src/components/TopBar.tsx` *(`btn-open-duplicate-review`, `btn-open-contact-sheet`)* + `src/App.tsx` *(lazy `<Suspense>` + `<ErrorBoundary>` mounts)*<br>`src/styles/sprint27-scopes-modals.css` *(new — zero bare `outline: none`)* + `src/styles/darkroom.css`<br>`src/components/__tests__/sprint27Ui.test.tsx` *(new)* |
| **Branch D**<br>`test/d17-e2e` | **QA Automation** | D17 E2E Verification | `tests/e2e/deepeningD17.spec.ts` *(new — Playwright E2E verifying `AC-D17.1`–`AC-D17.6` against locked `data-testid`s!)* |

---

## 3. Frozen Data Contracts & Exact Mathematical Specifications

### 3.1 Broadcast BT.709 Vectorscope & `123°` Skin-Tone `I`-Line (`ARCH-070`)
From cached `160×120` sRGB pixels `(r, g, b) ∈ [0, 1]` (zero extra GPU readback!):
- `Y  =  0.212600*r + 0.715200*g + 0.072200*b`
- `Cb = -0.114572*r - 0.385428*g + 0.500000*b` (`∈ [-0.5, +0.5]`)
- `Cr =  0.500000*r - 0.454153*g - 0.045847*b` (`∈ [-0.5, +0.5]`)
- Plot coords on unit graticule radius `R`: `px = cx + (Cb * 2.0) * R`, `py = cy - (Cr * 2.0) * R`.
- **`123°` Skin-Tone `I`-Line**: Ray from `(cx, cy)` along `angle = 123°` (`Cb < 0, Cr > 0`).
- **Skin-Tone Alignment Hint (`vectorscope-skin-hint`)**: Over pixels in `[95°, 150°]` with chroma `hypot(2*Cb, 2*Cr) ∈ [0.08, 0.55]` and `Y ∈ [0.15, 0.85]`:
  - `< 2%` coverage → `"No skin tones detected"` (`data-skin-status="none"`)
  - `|meanDeg - 123°| <= 7°` → `"Skin tones aligned on I-line"` (`data-skin-status="aligned"`)
  - `meanDeg > 130°` → `"Skin tones lean green — try +Tint"` (`data-skin-status="green-cast"`)
  - `meanDeg < 116°` → `"Skin tones lean magenta — try -Tint"` (`data-skin-status="magenta-cast"`)

### 3.2 `64-bit dHash` & Catalog Scan IPC #41 (`ARCH-071`)
1. Area-downsample image to `9 × 8` Rec.709 luminance `L(x, y)`.
2. For `y = 0..7`, `x = 0..7`: bit `y*8 + x = (L(x+1, y) > L(x, y)) ? 1 : 0` → `u64` / `BigInt` (`16`-char lowercase hex).
3. `hamming(a, b) = popcount(a ^ b)` → `<= 4` `"duplicate"`, `5..=10` `"burst"`, `similarityPct = round(((64 - dist) / 64) * 100)`.
4. **IPC Command #41**: `scan_catalog_duplicates_and_integrity(max_hamming_distance: Option<u32>)` → JS `{ maxHammingDistance?: number | null }` → `CatalogScanReport` (`scannedCount`, `duplicateGroupCount`, `burstGroupCount`, `offlineCount`, `offlinePhotoIds`, `groups: DuplicateGroup[]`, `durationMs`).

### 3.3 Contact Sheet Export IPC #42 (`ARCH-072`)
- **IPC Command #42**: `export_contact_sheet(options: ContactSheetOptions)` → JS `{ options: ContactSheetOptions }` → `ContactSheetResult` (`outputPath`, `width`, `height`, `photoCount`, `fileSize`, `format`).
- Paper sizes (300 DPI desktop; proportional `<= 1600px` Browser fast-export): `letter` (`2550×3300`), `a4` (`2480×3508`), `square` (`2400×2400`), `uhd4k` (`3840×2160`).
- Grid layouts: `"2x2"`, `"3x3"`, `"4x4"`, `"5x5"`; Themes: `"light"` (`#f6f5f2`) / `"dark"` (`#181818`).

---

## 4. Required `data-testid` Hooks (D17 Additions)

*(All Sprint 1–10 & D1–D16 `data-testid`s MUST remain 100% intact.)*
- **Vectorscope (Branch C)**: `btn-histogram-mode-vectorscope`, `vectorscope-canvas` (with `data-dpr`), `vectorscope-skin-hint` (with `data-skin-status="none" | "aligned" | "green-cast" | "magenta-cast"`), `data-scope-mode="vectorscope"` on `develop-histogram` container
- **Duplicate / Burst Review Modal (Branch C)**: `btn-open-duplicate-review`, `duplicate-review-modal`, `btn-run-duplicate-scan`, `duplicate-scan-summary`, `duplicate-group-{id}`, `btn-keep-best-group-{id}`, `offline-integrity-count`
- **Contact Sheet Modal (Branch C)**: `btn-open-contact-sheet`, `contact-sheet-modal`, `select-contact-grid`, `select-contact-paper`, `select-contact-theme`, `input-contact-title`, `toggle-contact-filenames`, `toggle-contact-ratings`, `btn-confirm-contact-sheet`

---

## 5. Acceptance Criteria (`AC-D17.1` through `AC-D17.6`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D17.1** | **B + C + D** | **Broadcast BT.709 Vectorscope & `123°` Skin-Tone Hint (`ARCH-070`)** | Clicking `btn-histogram-mode-vectorscope` renders HiDPI `vectorscope-canvas` with non-blank chroma scatter + `123°` `I`-Line and `vectorscope-skin-hint`, executing in **`< 0.9 ms`** with **0 extra `gl.readPixels` calls** (`sprint27Engines.test.ts` proves pure Red/Blue/Green map to exact BT.709 angles and skin-tone green/magenta casts flip `data-skin-status` accurately!). |
| **AC-D17.2** | **A + B + C + D** | **`64-bit dHash` Duplicate/Burst Detector & Integrity Audit (`ARCH-071`)** | Rust (`perceptual_hash.rs`) and TS (`perceptualHash.ts`) produce identical `64-bit dHash` hex outputs on synthetic images (`Hamming <= 4` for near-identical copies, `>= 20` for distinct scenes; 1,000-photo `rayon` scan `< 40 ms` + missing-file detection!). In Playwright, creating a Virtual Copy or duplicate, opening `duplicate-review-modal`, running `btn-run-duplicate-scan`, and clicking `btn-keep-best-group-{id}` non-destructively flags duplicates `"reject"` while keeping the best frame and preserving disk files! |
| **AC-D17.3** | **A + B + C + D** | **Multi-Photo Print Contact Sheet Export (`ARCH-072`)** | Opening `contact-sheet-modal` (`btn-open-contact-sheet`), selecting `"2x2"` or `"3x3"`, `"letter"`/`"square"`, `"light"`/`"dark"`, entering a title, and clicking `btn-confirm-contact-sheet` completes cleanly with `export-toast`; Rust `contact_sheet.rs` & TS `contactSheetRenderer.ts` verify exact canvas dimensions, multi-cell pixel layout, header rendering, and embedded sRGB ICC! |
| **AC-D17.4** | **A + B + C** | **Red-Zone SLOC Sweep (`< 420` SLOC) & `104/104` Bit-Exact Parity (`ARCH-073`)** | All 6 split targets (`colorPass.frag.ts`, `spatialDisplayPass.frag.ts`, `spatial.ts`, `storeTypes.ts`, `color_math.rs`, `export.rs` and their extracted companions) stay strictly **`< 420` non-blank SLOC**, EVERY non-fixture production file stays **`< 595` SLOC**, and **`104 / 104`** Live Chromium WebGL2 GPU + TS + Rust golden parity passes bit-for-bit (`<= 3/255` GPU, `<= 2/255` CPU)! |
| **AC-D17.5** | **All** | **Bundle, Slice Hygiene & `0.27.0` Manifest Sync** | All 4 manifests (`package.json`, `Cargo.toml`, `Cargo.lock`, `tauri.conf.json`) synced to `"0.27.0"`; **`0`** `useDarkKnight(` imports in `src/components/**`; `dist/assets/index-*.js < 270 kB` (`0` Vite warnings, both new modals cleanly lazy-chunked!); `npm test` prints **0 stderr warnings**! |
| **AC-D17.6** | **D + All** | **Full Zero-Regression Gate (`v0.27.0`)** | `npx tsc --noEmit` (0 errors), 100% Vitest + quality + stress + resilience suites green, **`104 / 104` Live Chromium WebGL2 GPU Parity**, and **100% pass across all Sprint 1–D16 + new `tests/e2e/deepeningD17.spec.ts` Playwright E2E tests** with 0 console/page errors! |
