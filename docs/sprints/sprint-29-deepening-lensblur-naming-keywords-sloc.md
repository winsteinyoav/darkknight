# Deepening Sprint D19 Specification (`v0.29.0`) — Optical Lens Blur & Bokeh (`112/112` Live GPU Parity), Pro 9-Token EXIF Filename Builder, Hierarchical Keywords (`lr:hierarchicalSubject`) & Wave-3 SLOC Sweep (`ARCH-078`–`ARCH-081`)

**Sprint Type:** **Full-Time Optical Bokeh Physics, Commercial Delivery Naming, Taxonomy & Wave-3 Red-Zone Modularization Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Active — Launched Immediately After Deepening Sprint D18 (`v0.28.0` — `108/108` Live WebGL2 GPU Parity)  
**Architect Tasks Closed:** `ARCH-078` (Optical Lens Blur & Golden-Angle Vogel Disk Bokeh + Lazy `#ifdef ENABLE_LENS_BLUR`, **`108 → 112`** Live Chromium WebGL2 GPU Parity), `ARCH-079` (Pro 9-Token EXIF Export Filename Builder with Live 3-Photo Preview), `ARCH-080` (Hierarchical Keywords `Places > Japan > Tokyo` + Ancestor Roll-Up Filter + Adobe XMP `<lr:hierarchicalSubject>`), `ARCH-081` (Wave-3 Red-Zone SLOC Sweep: all 5 targets `< 400` non-blank SLOC!)  
**Execution Model:** **4 Parallel Git Branches (Zero Merge Conflicts: A Rust, B Engines + `108→112` Parity + `browserStudio` Split, C UI + `MasksPanel`/`UiContext` Splits, D QA E2E)** -> Merge Integration -> QA Gate  
**Hard Engineering Ceilings:** All 5 Wave-3 split files **`< 400` non-blank SLOC** & every non-fixture production file **`< 595` SLOC** • **`0`** `useDarkKnight(` imports in `src/components/**` • Main entry `dist/assets/index-*.js` **`< 270 kB`** (`0` Vite warnings) • **`0`** Vitest stderr warnings • **`112 / 112`** Live Chromium WebGL2 GPU Parity (`<= 3/255`)

---

## 1. Sprint Goal & Photographer Value (`v0.29.0`)

Deepening Sprint D19 (`v0.29.0`) gives kit-lens shooters (like Canon EOS R50 `RF-S 18-45mm f/4.5-6.3`) optical shallow-DOF bokeh, equips working studios with pro EXIF-driven export naming and hierarchical keyword taxonomies, and sweeps our final Wave-3 files strictly below `400` SLOC:

1. **Optical Lens Blur & Depth-of-Field Bokeh (`ARCH-078`)**: Synthesize creamy shallow-DOF background bokeh (`Radial` subject focus OR `Tilt-Shift` miniature horizontal focus plane) via a 16-tap **Golden-Angle Vogel Disk** with specular highlight bokeh boost, gated behind lazy 8th Pass-2 bit **`#ifdef ENABLE_LENS_BLUR`** (`0 ms` startup compile penalty, **`112/112`** Live Chromium WebGL2 GPU parity!).
2. **Pro 9-Token EXIF Export Filename Builder (`ARCH-079`)**: Build studio delivery naming templates effortlessly via clickable pills (`{orig}`, `{date}`, `{time}`, `{seq3}`, `{camera}`, `{lens}`, `{iso}`, `{focal}`, `{rating}` — 100% backward compatible with `{original}` & `{seq}`) with OS-safe sanitization and a live **3-photo renamed preview** inside `BatchExportModal`.
3. **Hierarchical Keywords & Standard XMP `<lr:hierarchicalSubject>` (`ARCH-080`)**: Organize large shoots into nested trees (`Places > Japan > Tokyo`, `Client > Wedding > Ceremony`) with zero DB migrations, collapsible `KeywordTreeView` with ancestor roll-up counts (clicking `Places` filters all descendants!), and lossless standard `<lr:hierarchicalSubject>` (`"Places|Japan|Tokyo"`) XMP round-trip!
4. **Wave-3 Red-Zone SLOC Sweep (`ARCH-081`)**: Slim all 5 remaining Wave-3 files (`browserStudio.ts`, `MasksPanel.tsx`, `UiContext.tsx`, `models/edits.rs`, `models/catalog.rs`) strictly **`< 400` non-blank SLOC**!

---

## 2. Four-Branch Zero-Conflict Ownership Matrix

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C/D) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d19-rust-lensblur-naming-xmp-models` | **Rust Dev** | `ARCH-078`, `ARCH-079`, `ARCH-080`, `ARCH-081` *(Rust)* + `0.29.0` | `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` *(version `"0.29.0"`)*<br>`src-tauri/src/models/{mod.rs, edits.rs, edits_masks.rs, catalog.rs, export_types.rs}` *(each `< 400` SLOC; adds `LensBlurMode` + 6 `lens_blur_*` fields with explicit `#[serde(default = ...)]`)*<br>`src-tauri/src/imaging/lens_blur.rs` *(new, `< 220` SLOC — 16-tap Vogel Disk Bokeh 8-bit & 16-bit HDR)*<br>`src-tauri/src/imaging/export_naming.rs` *(new, `< 160` SLOC — 9-token EXIF filename expander & OS sanitizer)*<br>`src-tauri/src/imaging/{mod.rs, pipeline.rs, pipeline_hdr16.rs, export.rs}`<br>`src-tauri/src/xmp.rs` *(`<lr:hierarchicalSubject>` serialize & parse)* + `src-tauri/src/db/photos.rs` *(descendant keyword filter)*<br>`src-tauri/tests/{backend_integration_tests.rs, parity_tests.rs}` *(CRITICAL: does NOT touch `shared/pipeline_golden_vectors.json`!)* |
| **Branch B**<br>`deep/d19-webgl-lensblur112-naming-hierarchy` | **Frontend Dev 1** | `ARCH-078` *(WebGL2/TS + `108→112`)* + `ARCH-079`/`ARCH-080` *(Engines)* + `ARCH-081` *(`browserStudio`)* | `package.json` *(version `"0.29.0"`)*<br>`src/types/{edits.ts, editSchema.ts, editsPrimitives.ts}` *(`LensBlurMode` + 6 `lensBlur*` fields)*<br>`src/engine/pipeline/{lensBlur.ts, spatial.ts, index.ts}` *(new `lensBlur.ts < 170` SLOC)*<br>`src/engine/shaders/{spatialDisplayPass.frag.ts, spatialPassHelpers.glsl.ts}`, `src/engine/{webglProgramCache.ts, webglUniformBinders.ts, webglRenderer.ts}` *(8th lazy `#ifdef ENABLE_LENS_BLUR` bit)*<br>`src/engine/exportNaming.ts` *(new, `< 150` SLOC — exact 9-token expander)*<br>`src/engine/keywordHierarchy.ts` *(new, `< 140` SLOC — tree builder, roll-up counts & descendant matcher)*<br>`src/services/backend/{browserStudio.ts, browserCollections.ts, browserCatalog.ts, browserExport.ts, browserXmp.ts}` *(`browserStudio.ts < 400` SLOC; `<lr:hierarchicalSubject>`, descendant keyword filter, 9-token naming)*<br>`shared/pipeline_golden_vectors.json` *(expand **`108 → 112`** canonical vectors adding 4 Lens Blur vectors!)*<br>`src/engine/__tests__/parity.test.ts` & `tests/e2e/webglParity.spec.ts` *(**112/112** TS & Live Chromium WebGL2 GPU Parity Gate!)*<br>`src/engine/__tests__/sprint29Engines.test.ts` *(new)* |
| **Branch C**<br>`deep/d19-ui-lensblur-naming-kwtree-sloc` | **Frontend Dev 2** | `ARCH-078`/`ARCH-079`/`ARCH-080` *(UI)* + `ARCH-081` *(`MasksPanel`/`UiContext`)* | **ZERO overlap with A, B, or D!** *(Strict `0` `useDarkKnight(` usage!)*<br>`src/store/{UiContext.tsx, uiPanelStorage.ts}` *(each `< 400` SLOC)*<br>`src/components/LensBlurPanel.tsx` *(new, `< 220` SLOC)* + `src/components/DevelopPanel.tsx` *(mounts `<LensBlurPanel />`)*<br>`src/components/ExportNamingBuilder.tsx` *(new, `< 190` SLOC)* + `src/components/BatchExportModal.tsx` *(mounts `<ExportNamingBuilder />`)*<br>`src/components/KeywordTreeView.tsx` *(new, `< 210` SLOC)* + `src/components/LeftPanel.tsx` *(mounts `<KeywordTreeView />`)*<br>`src/components/{MasksPanel.tsx, MaskIntersectSection.tsx}` *(each `< 400` SLOC)*<br>`src/styles/sprint29-lensblur-kwtree.css` *(new — zero bare `outline: none`)* + `src/styles/darkroom.css`<br>`src/components/__tests__/sprint29Ui.test.tsx` *(new)* |
| **Branch D**<br>`test/d19-e2e` | **QA Automation** | D19 E2E Verification | `tests/e2e/deepeningD19.spec.ts` *(new — Playwright E2E verifying `AC-D19.1`–`AC-D19.6` against locked `data-testid`s!)* |

---

## 3. Exact Closed-Form Mathematical & Format Specifications

### 3.1 Optical Lens Blur & Vogel Disk Bokeh (`ARCH-078` — 112/112 3-Way Parity)

> **CRITICAL RUST NOTE:** Non-zero defaults MUST use explicit `#[serde(default = "...")]`: `lens_blur_mode = Radial`, `lens_blur_focus_x = 0.5`, `lens_blur_focus_y = 0.5`, `lens_blur_focus_radius = 28.0`, `lens_blur_bokeh_boost = 35.0`; `lens_blur_amount = 0.0` (exact no-op on all 108 legacy vectors!).

**Exact 3-Way Formula** (Pass 2 Spatial stage after Halation, before Film Grain; lazy `#ifdef ENABLE_LENS_BLUR`):
- Skip when `lensBlurAmount <= 0.0`.
- `aspect = width / max(height, 1.0)`, `focusR = clamp(lensBlurFocusRadius / 100.0, 0.05, 0.80)`, `transition = max(0.08, focusR * 0.65)`.
- Circle of Confusion `coc`:
  - `"radial"`: `dist = hypot((u - focusX) * aspect, v - focusY)`
  - `"tiltShift"`: `dist = abs(v - focusY)`
  - `coc = smoothstep(focusR * 0.55, focusR * 0.55 + transition, dist)` (early exit `if coc <= 0.005` → keep `rgb` razor-sharp!).
- 16-Tap Golden-Angle Vogel Disk:
  - `maxR = clamp(round(0.014 * (lensBlurAmount / 100.0) * max(width, height)), 1.0, 18.0)`, `blurR = maxR * coc`.
  - `boostGain = (lensBlurBokehBoost / 100.0) * 3.5`.
  - For `k = 0..15`:
    - `theta = float(k) * 2.39996323`, `rk = sqrt((float(k) + 0.5) / 16.0) * blurR`.
    - `q = sample(clamp(uv + vec2(cos(theta) * rk / width, sin(theta) * rk / height), 0.0, 1.0))`.
    - `w = 1.0 + boostGain * smoothstep(0.70, 0.98, dot(q, Rec709))`.
    - Accumulate `sumRgb += q * w`, `sumW += w`.
  - `rgb = clamp(mix(rgb, sumRgb / max(sumW, 1e-5), coc), 0.0, 1.0)`.

### 3.2 Pro 9-Token EXIF Export Naming (`ARCH-079`)
Supported tokens (plus backward-compatible `{original}` → `{orig}`, `{seq}` → `{seq3}`):
`{orig}`, `{date}` (`YYYYMMDD`), `{time}` (`HHMMSS`), `{seq3}` (`001`..`999`), `{camera}` (sanitized `cameraModel`), `{lens}` (sanitized `lens`), `{iso}` (`ISO200`), `{focal}` (`35mm`), `{rating}` (`5star`). OS-illegal chars `/ \ : * ? " < > |` stripped, spaces collapsed to `_`, stem capped `<= 180` chars.

### 3.3 Hierarchical Keywords & `<lr:hierarchicalSubject>` (`ARCH-080`)
- Canonical UI delimiter: `" > "` (accepts `>` or `|` on input, trims segments); standard XMP `<lr:hierarchicalSubject>` delimiter: `"|"` inside the standard XMP hierarchical subject namespace (`lr`).
- Ancestor filter rule: clicking `"Places"` matches any photo having keyword `"Places"` OR starting with `"Places > "` (case-insensitive).

---

## 4. Required `data-testid` Hooks (D19 Additions)

*(All Sprint 1–10 & D1–D18 `data-testid`s MUST remain 100% intact.)*
- **Optical Lens Blur (Branch C)**: `panel-lens-blur`, `select-lens-blur-mode`, `slider-lensBlurAmount`, `slider-value-lensBlurAmount`, `slider-lensBlurFocusX`, `slider-lensBlurFocusY`, `slider-lensBlurFocusRadius`, `slider-lensBlurBokehBoost`, `btn-reset-lens-blur`
- **Pro 9-Token Naming Builder (Branch C)**: `export-naming-builder`, `btn-token-orig`, `btn-token-date`, `btn-token-time`, `btn-token-seq3`, `btn-token-camera`, `btn-token-lens`, `btn-token-iso`, `btn-token-focal`, `btn-token-rating`, `export-naming-preview-list`
- **Hierarchical Keywords Tree (Branch C)**: `keyword-tree-view`, `keyword-tree-node-{slug}`, `keyword-tree-toggle-{slug}`, `keyword-tree-count-{slug}`

---

## 5. Acceptance Criteria (`AC-D19.1` through `AC-D19.6`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D19.1** | **A + B + C + D** | **Optical Lens Blur & `112/112` Live WebGL2 GPU Parity (`ARCH-078`)** | Expanding `panel-lens-blur`, setting `slider-lensBlurAmount = 80` (testing both `"radial"` and `"tiltShift"` modes), keeps the focal center razor-sharp while visibly blurring out-of-focus corners with luminous bokeh boost inside lazy `#ifdef ENABLE_LENS_BLUR` (`0 ms` startup penalty), persists across reload, and passes **`112 / 112`** golden parity across Rust (`<= 2/255`), TS (`<= 2/255`), and **Live Chromium WebGL2 GPU** (`tests/e2e/webglParity.spec.ts`, `<= 3/255`)! |
| **AC-D19.2** | **A + B + C + D** | **Pro 9-Token EXIF Filename Builder (`ARCH-079`)** | Clicking token pills (`btn-token-camera`, `btn-token-iso`, `btn-token-focal`, `btn-token-seq3`) inside `export-naming-builder` updates `export-template-input` and renders sanitized live filenames in `export-naming-preview-list` (e.g. `Canon_EOS_R50_ISO200_35mm_001.jpg`); Rust `export_naming.rs` and TS `exportNaming.ts` produce bit-for-bit identical sanitized stems across all 9 tokens & legacy `{original}`/`{seq}`! |
| **AC-D19.3** | **A + B + C + D** | **Hierarchical Keywords & `<lr:hierarchicalSubject>` XMP (`ARCH-080`)** | Tagging Photo 1 `"Places > Japan > Tokyo"` and Photo 2 `"Places > Japan > Kyoto"` renders collapsible `keyword-tree-view` where `"Places"` displays roll-up count `2`; clicking `keyword-tree-node-places` filters Library Grid to BOTH photos while clicking `keyword-tree-node-places-japan-tokyo` narrows to Photo 1; XMP export/import round-trips `<lr:hierarchicalSubject>` (`"Places|Japan|Tokyo"`) cleanly in both Rust & Browser! |
| **AC-D19.4** | **A + B + C** | **Wave-3 Red-Zone SLOC Sweep (`< 400` SLOC, `ARCH-081`)** | All 5 Wave-3 split targets (`browserStudio.ts`, `MasksPanel.tsx`, `UiContext.tsx`, `models/edits.rs`, `models/catalog.rs`) and their extracted companions (`browserCollections.ts`, `MaskIntersectSection.tsx`, `uiPanelStorage.ts`, `models/edits_masks.rs`, `models/export_types.rs`) are strictly **`< 400` non-blank SLOC**; EVERY non-fixture production file stays **`< 595` SLOC**! |
| **AC-D19.5** | **All** | **Bundle, Slice Hygiene & `0.29.0` Manifest Sync** | All 4 manifests (`package.json`, `Cargo.toml`, `Cargo.lock`, `tauri.conf.json`) synced to `"0.29.0"`; **`0`** `useDarkKnight(` imports in `src/components/**`; `dist/assets/index-*.js < 270 kB` (`0` Vite warnings); `npm test` prints **0 stderr warnings**! |
| **AC-D19.6** | **D + All** | **Full Zero-Regression Gate (`v0.29.0`)** | `npx tsc --noEmit` (0 errors), 100% Vitest + quality + stress + resilience suites green, **`112 / 112` Live Chromium WebGL2 GPU Parity**, and **100% pass across all Sprint 1–D18 + new `tests/e2e/deepeningD19.spec.ts` Playwright E2E tests** with 0 console/page errors! |
