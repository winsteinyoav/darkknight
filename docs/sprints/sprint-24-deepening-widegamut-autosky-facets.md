# Deepening Sprint D14 Specification (`v0.24.0`) — Wide-Gamut Pro Color Spaces (`Display P3` / `Adobe RGB`), One-Click `Auto Mask Sky`, EXIF Metadata Facet Bar & Historic `100 / 100` Live WebGL2 GPU Parity Milestone (`ARCH-058`–`ARCH-061`)

**Sprint Type:** **Full-Time Wide-Gamut Print Science, Intelligent Sky Masking, Library Facets & `100/100` GPU Parity Milestone Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Spec Locked — Runs Immediately After Deepening Sprint D13 (`v0.23.0` — 120/120 E2E, 96/96 Live WebGL2 GPU Parity)  
**Architect Tasks Closed:** `ARCH-058` (Wide-Gamut Pro Export Color Spaces `sRGB`/`Display P3`/`Adobe RGB 1998` + Genuine ICC v2.1 Profiles), `ARCH-059` (One-Click `< 10 ms` `Auto Mask Sky`), `ARCH-060` (4-Column EXIF Metadata Facet Filter Bar + `FilterBar` Granular Slice Migration), `ARCH-061` (**Historic `100 / 100` Live Chromium WebGL2 GPU Golden Parity Milestone** + 5 Point Curve Film Presets)  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA `100/100` Milestone Gate  
**Quality Gate:** Live Chromium WebGL2 **`100 / 100`** GPU Parity (`<= 3/255`) + Rust/TS **`100 / 100`** Parity (`<= 2/255`) + Wide-Gamut ICC & Matrix Verification + 1,000-Photo Facet Speed (`< 3 ms`) + Zero-Stderr Vitest + Playwright E2E (`AC-D14.1` through `AC-D14.8`)

---

## 1. Sprint Goal & Photographer Value

Deepening Sprint D14 (`v0.24.0`) reaches our historic **`100 / 100` 3-way GPU ↔ TS ↔ Rust parity milestone** while delivering three flagship pro-photographer capabilities:

1. **Wide-Gamut Pro Export Color Spaces (`sRGB` / `Display P3` / `Adobe RGB 1998`, `ARCH-058`)**: Export wide-gamut displays & fine-art print masters directly in **Display P3** or **Adobe RGB (1998)** using exact D65 linear-light primary transforms, true sRGB / `563/256` TRCs, and genuine embedded ICC v2.1 profiles in JPEG (`APP2`), PNG (`iCCP`), and 16-bit TIFF (Tag `34675`).
2. **One-Click `Auto Mask Sky` (`ARCH-059`)**: Click **`Auto Sky`** (`btn-auto-mask-sky`) in Masking to run a `< 10 ms` 2D top-edge chromaticity + vertical Sobel horizon detector that builds a **100% editable** Linear Gradient pre-intersected with detected sky Color Range or Luminance Range and flashes the Ruby-Red Mask Overlay immediately—zero cloud uploads, zero heavy ML downloads!
3. **4-Column EXIF Metadata Facet Filter Bar (`ARCH-060`)**: Filter shoots instantaneously by **Camera** (e.g., `Canon EOS R50`), **Lens** (`RF-S18-45mm`), **ISO Range** (`<=200` / `201–1600` / `>1600`), and **Format** (`CR3`, `JPEG`, `PNG`) in `< 3 ms` across 1,000 photos while migrating `FilterBar.tsx` completely off monolithic `useDarkKnight()` onto granular slices.
4. **Historic `100 / 100` Live WebGL2 GPU Parity + 5 Point Curve Film Presets (`ARCH-061`)**: Add 5 classic Point Curve presets (*Linear*, *Medium Contrast*, *Strong Contrast*, *Matte Film Fade*, *High Key Lift*) and expand `shared/pipeline_golden_vectors.json` from `96 → 100` vectors verified **100/100** across Rust, TS CPU, and Live Chromium WebGL2 GLSL!

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d14-rust-widegamut-facets` | **Rust Dev** | `ARCH-058` *(Rust)* + `ARCH-060` *(Rust)* + `0.24.0` | `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` *(version `0.24.0`)*<br>`src-tauri/src/models/catalog.rs` *(add `ExportColorSpace`: `Srgb` default, `DisplayP3`, `AdobeRgb`; add `camera_model`, `lens`, `iso_range`, `format` on `ListPhotosFilter`)*<br>`src-tauri/src/imaging/color_space.rs` *(new, `< 220 LOC` — exact D65 linear-light matrices + sRGB & `563/256` TRCs)*<br>`src-tauri/src/imaging/{mod.rs, metadata_inject.rs, export.rs}` *(genuine ICC v2.1 profiles for sRGB, Display P3, Adobe RGB in JPEG `APP2` / PNG `iCCP` / TIFF Tag `34675`)*<br>`src-tauri/src/db/photos.rs` *(SQLite `cameraModel`/`lens`/`isoRange`/`format` filter clauses)*<br>`src-tauri/tests/{backend_integration_tests.rs, parity_tests.rs}` *(Does NOT touch `shared/pipeline_golden_vectors.json`!)* |
| **Branch B**<br>`deep/d14-parity100-autosky-colorconvert` | **Frontend Dev 1** | `ARCH-058` *(TS)* + `ARCH-059` *(Auto Sky)* + `ARCH-061` *(`100/100` Parity + Curve Presets)* | `package.json` *(version `0.24.0`)*<br>`src/types/ipc.ts` *(add `ExportColorSpace = "srgb" \| "displayP3" \| "adobeRgb"`, `IsoRangeFilter`, extended `ListPhotosFilter`)*<br>`src/engine/colorSpaceExport.ts` *(new, `< 160 LOC` — bit-for-bit D65 `Linear_sRGB → Display P3 / Adobe RGB` + TRCs)*<br>`src/services/backend/{browserExport.ts, tauriClient.ts}` *(wire `colorSpace` transform in Browser export & Tauri IPC)*<br>`src/engine/autoSkyMask.ts` *(new, `< 220 LOC` — `< 10 ms` 2D top-edge + vertical Sobel horizon + sky intersect mask generator)*<br>`src/components/MasksPanel.tsx` *(`btn-auto-mask-sky`)*<br>`src/engine/curvePresets.ts` *(new, `< 120 LOC` — 5 Point Curve Film Presets)*<br>`src/components/PointCurveEditor.tsx` *(`select-curve-preset`)*<br>`shared/pipeline_golden_vectors.json` *(expand `96 → 100` canonical vectors!)*<br>`src/engine/__tests__/parity.test.ts` & `tests/e2e/webglParity.spec.ts` *(**100/100** TS & Live Chromium WebGL2 GPU Parity Gate!)*<br>`src/engine/__tests__/autoSkyAndColorSpace.test.ts` *(new)* |
| **Branch C**<br>`deep/d14-metadata-facets-export-ui` | **Frontend Dev 2** | `ARCH-060` *(UI + Slice Migration)* + `ARCH-058` *(Export UI)* | **ZERO overlap with Branch A or Branch B!**<br>`src/store/catalogMetadataFacets.ts` *(new, `< 160 LOC` — `< 3 ms` / 1,000 photos EXIF facet aggregator)*<br>`src/services/backend/browserCatalog.ts` *(apply `cameraModel`/`lens`/`isoRange`/`format` filters)*<br>`src/components/MetadataFacetStrip.tsx` *(new, `< 240 LOC` — 4-column Camera/Lens/ISO/Format facet strip)*<br>`src/components/FilterBar.tsx` *(migrated 100% off monolithic `useDarkKnight()` onto `useCatalog()` + `useUi()`, adds `btn-toggle-metadata-facets` + mounts `<MetadataFacetStrip />`)*<br>`src/components/BatchExportModal.tsx` *(`select-export-color-space`: `sRGB`, `Display P3`, `Adobe RGB (1998)`)* + `src/App.tsx` *(forward `colorSpace` on export submit)*<br>`src/styles/sprint24-facets-gamut.css` *(new)* + `src/components/__tests__/metadataFacets.test.tsx` *(new)* |

---

## 3. Exact Mathematical & Data Specifications

### 3.1 Exact D65 Linear-Light Color Space Matrices (`ARCH-058` — Rust `color_space.rs` & TS `colorSpaceExport.ts`)
Input pixel `(r_s, g_s, b_s) ∈ [0, 1]` decoded via exact sRGB EOTF (`c <= 0.04045 ? c/12.92 : pow((c+0.055)/1.055, 2.4)`) → linear `(r, g, b)`:

- **`"srgb"` (Default — Exact Identity)**: No matrix change, sRGB OETF, embeds `sRGB IEC61966-2.1` ICC v2.1 profile.
- **`"displayP3"` (D65, row sums = `1.000000`)**:
  ```
  r_p3 = 0.822462 * r + 0.177538 * g + 0.000000 * b
  g_p3 = 0.033194 * r + 0.966806 * g + 0.000000 * b
  b_p3 = 0.017083 * r + 0.072397 * g + 0.910520 * b
  ```
  Encoded via **sRGB OETF** (`c <= 0.0031308 ? 12.92*c : 1.055*pow(c, 1/2.4) - 0.055`) + genuine **`Display P3` ICC v2.1** profile (`APP2`/`iCCP`/Tag `34675`).
- **`"adobeRgb"` (Adobe RGB 1998 D65, row sums = `1.000000`)**:
  ```
  r_a  = 0.715146 * r + 0.284854 * g + 0.000000 * b
  g_a  = 0.000000 * r + 1.000000 * g + 0.000000 * b
  b_a  = 0.000000 * r + 0.041166 * g + 0.958834 * b
  ```
  Encoded via exact **Adobe RGB (1998) TRC** (`pow(clamp(c, 0.0, 1.0), 256.0 / 563.0)`) + genuine **`Adobe RGB (1998)` ICC v2.1** profile (`APP2`/`iCCP`/Tag `34675`).
- Neutral white `(1, 1, 1)` maps strictly to `(1, 1, 1)` within `<= 1e-6` in all 3 color spaces!

### 3.2 One-Click `Auto Mask Sky` (`src/engine/autoSkyMask.ts`, `< 10 ms`, `ARCH-059`)
On the `160×120` unmodified source buffer:
1. Sample top `15%` rows (`y < 0.15h`) → compute circular mean `seedHue`, median `seedSat`, and median `seedLum`.
2. For each column `x`, scan downward from `y = 1` detecting the first strong horizontal horizon boundary (vertical Sobel `|Gy| > 0.14` OR combined luminance/hue deviation from seed `> 0.26`). Take robust median across columns → `horizonY ∈ [0.22, 0.78]`.
3. Construct a **100% user-editable** `MaskLayer` (`name: "Auto Sky"`, `type: "linear"`, `startX: 0.5, startY: max(0.05, horizonY - 0.18)`, `endX: 0.5, endY: min(0.92, horizonY + 0.12)`):
   - If `seedSat >= 0.14` (blue/golden sky): `intersect: { mode: "colorRange", colorHue: Math.round(seedHue), colorRange: 34, colorSatMin: clamp(seedSat * 0.45, 0.08, 0.35), feather: 45, ... }`
   - Else (bright overcast sky): `intersect: { mode: "luminance", lumaMin: clamp(seedLum - 0.22, 0.35, 0.78), lumaMax: 1.0, feather: 35, ... }`
4. Clicking `btn-auto-mask-sky` adds the mask, logs `"Add Auto Sky Mask"` in History, selects it in Mask Mode, and triggers a `700 ms` Ruby-Red overlay flash!

### 3.3 5 Point Curve Film Presets (`src/engine/curvePresets.ts`, `ARCH-061`)
| Preset ID | Display Label | Control Points (`pointCurveRgb`) |
| :--- | :--- | :--- |
| `linear` | `Linear` | `[(0, 0), (1, 1)]` |
| `medium-contrast` | `Medium Contrast` | `[(0, 0), (0.25, 0.21), (0.75, 0.79), (1, 1)]` |
| `strong-contrast` | `Strong Contrast` | `[(0, 0), (0.25, 0.16), (0.75, 0.84), (1, 1)]` |
| `matte-film` | `Matte Film Fade` | `[(0, 0.10), (0.25, 0.24), (0.75, 0.78), (1, 0.94)]` |
| `high-key` | `High Key Lift` | `[(0, 0.04), (0.35, 0.44), (0.72, 0.82), (1, 1)]` |

---

## 4. Required `data-testid` Hooks (D14 Additions)

*(All Sprint 1–10 & D1–D13 `data-testid`s MUST remain 100% intact.)*
- **Wide-Gamut Export Color Space (Branch C)**: `select-export-color-space` (`"srgb" | "displayP3" | "adobeRgb"`)
- **Auto Mask Sky (Branch B)**: `btn-auto-mask-sky` (inside `panel-masks`)
- **EXIF Metadata Facets (Branch C)**: `btn-toggle-metadata-facets`, `metadata-facet-strip`, `facet-camera-{slug}`, `facet-lens-{slug}`, `facet-iso-low`, `facet-iso-mid`, `facet-iso-high`, `facet-format-{fmt}`
- **Point Curve Presets (Branch B)**: `select-curve-preset` (inside `panel-point-curve`)

---

## 5. Acceptance Criteria (`AC-D14.1` through `AC-D14.8`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D14.1** | **A** | **Rust Wide-Gamut Export (`Display P3` / `Adobe RGB`) & ICC v2.1** | Rust integration tests verify: (a) `Linear_sRGB → Display P3 / Adobe RGB` preserves neutral D65 white `(1,1,1)` within `<= 1e-5` while accurately remapping saturated sRGB red/green; (b) exported JPEG (`APP2`), PNG (`iCCP`), and TIFF16 (Tag `34675`) embed distinct valid ICC v2.1 profiles matching `"srgb"`, `"displayP3"`, and `"adobeRgb"`; (c) Rust `list_photos` accurately filters by `cameraModel`, `lens`, `isoRange`, and `format`. |
| **AC-D14.2** | **B** | **Historic `100 / 100` Live Chromium WebGL2 GPU Parity Milestone** | `shared/pipeline_golden_vectors.json` contains exactly **100 canonical vectors**; `parity.test.ts` (TS CPU `<= 2/255`), `parity_tests.rs` (Rust `<= 2/255`), and `tests/e2e/webglParity.spec.ts` (Live Chromium WebGL2 GLSL `<= 3/255`) all pass **`100 / 100`** in `< 9 s`! |
| **AC-D14.3** | **B** | **One-Click `Auto Mask Sky` (`< 10 ms`)** | `autoSkyAndColorSpace.test.ts` proves `detectAutoSkyMask` executes in **`< 10 ms`** on a `160×120` synthetic blue-sky-over-landscape scene (selecting top sky with `mode: "colorRange"`, `colorHue ≈ 210°`) AND on a bright overcast scene (selecting bright top sky with `mode: "luminance"`). Clicking `btn-auto-mask-sky` in Playwright adds an editable `"Auto Sky"` mask, flashes Ruby Red, and darkens ONLY the sky when lowering `slider-mask-exposure`! |
| **AC-D14.4** | **B** | **5 Point Curve Film Presets (`select-curve-preset`)** | In `PointCurveEditor`, selecting `"matte-film"` (`Matte Film Fade`) in `select-curve-preset` updates `point-curve-path` & handles (lifting black point to `0.10`), visibly lifts shadows on `develop-canvas`, logs 1 undoable History step, and `"linear"` restores `[(0,0),(1,1)]` cleanly! |
| **AC-D14.5** | **C** | **EXIF Metadata Facet Bar & `FilterBar` Slice Migration** | `FilterBar.tsx` has **0** imports of monolithic `useDarkKnight()`. Clicking `btn-toggle-metadata-facets` reveals `metadata-facet-strip` with `Camera`, `Lens`, `ISO`, and `Format` buckets. Clicking `facet-camera-canon-eos-r50` or `facet-format-cr3` narrows the Grid to `DK_005_Atrium_R50.CR3` cleanly; `filter-clear` restores all photos; `catalogMetadataFacets` runs in **`< 3 ms`** over 1,000 photos! |
| **AC-D14.6** | **C + B** | **Wide-Gamut Color Space Selector in Export Modal** | Inside `export-modal`, `select-export-color-space` defaults to `"srgb"` and lets users select `"displayP3"` or `"adobeRgb"`, completing export cleanly with `export-toast` and matching Rust `color_space.rs` matrix math bit-for-bit (`autoSkyAndColorSpace.test.ts`)! |
| **AC-D14.7** | **All** | **Zero `>= 595` SLOC Ceiling & Zero-Stderr Vitest (`0.24.0`)** | Manifests synced to `"0.24.0"`; repo maintains **0 non-fixture production files `>= 595` non-blank SLOC** across BOTH `src/` and `src-tauri/src/`; `npm test` runs 100% green with **0 stderr warnings**! |
| **AC-D14.8** | **All** | **Full Zero-Regression Gate (`v0.24.0`)** | `npx tsc --noEmit` (0 errors), Vite production build green, `npm run bench` green, **`100 / 100` Live WebGL2 GPU Parity**, and **100% pass across all Sprint 1–D14 Playwright E2E tests** with 0 console/page errors! |
