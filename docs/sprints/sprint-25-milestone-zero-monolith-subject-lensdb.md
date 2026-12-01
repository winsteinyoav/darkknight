# Milestone Deepening Sprint D15 Specification (`v0.25.0`) — 100% Zero-Monolith Slices, `-45%` Lazy Entry Bundle, One-Click `Auto Mask Subject` & Shared 12-Lens Optical Profile DB (`ARCH-062`–`ARCH-065`)

**Sprint Type:** **Quarter-Century Milestone Architecture, Bundle Speed, Subject Masking & Optical Lens DB Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Spec Locked — Runs Immediately After Deepening Sprint D14 (`v0.24.0` — `100/100` Live WebGL2 GPU Parity Milestone, 123/123 E2E)  
**Architect Tasks Closed:** `ARCH-062` (`13 → 0` Monolithic `useDarkKnight()` Component Callers!), `ARCH-063` (Lazy Modal/View Code-Splitting cutting `index-*.js` `491.63 kB → < 270 kB`, `-45%` Entry JS), `ARCH-064` (One-Click `< 12 ms` `Auto Mask Subject`), `ARCH-065` (Canonical Shared 12-Lens Optical Profile Database `shared/lens_profiles.json` incl. Canon EOS R50 RF-S Lineup)  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Milestone Gate  
**Quality Gate:** `0` `useDarkKnight()` Component Imports + Main Entry Bundle **`< 270 kB`** (`0` Vite warnings) + **`100/100`** Live WebGL2 GPU Parity + Zero-Stderr Vitest + Playwright Milestone E2E (`AC-D15.1` through `AC-D15.8`)

---

## 1. Quarter-Century Milestone Goal (`v0.25.0`)

Reaching **`v0.25.0`** locks in architectural perfection across both React runtime and bundle delivery while adding two signature one-click pro workflows:

1. **100% Zero-Monolith React Architecture (`ARCH-062`)**: Migrate every single remaining component caller (`13 → 0`) off legacy `useDarkKnight()` onto granular slice hooks (`useCatalog`, `useDevelop`, `useViewport`, `useUi`), proving **0 re-renders** in `Filmstrip`, `LeftPanel`, `Toast`, `TopBar`, `FilterBar`, and `LibraryGrid` during continuous Develop slider scrubbing!
2. **`-45%` Faster Cold Startup via Lazy Chunks (`ARCH-063`)**: Code-split all heavy modals (`BatchExportModal`, `SuperResolutionModal`, `CatalogBackupModal`, `CopySettingsModal`, `ShortcutsModal`, `SmartCollectionModal`, `RemoveConfirmModal`) and `CompareView` / `SurveyView` via `React.lazy` + `<Suspense fallback={null}>` + Vite `manualChunks` (`develop-panels`, `modals-studio`), slashing main entry `index-*.js` from `491.63 kB` → **`< 270 kB`**!
3. **One-Click `Auto Mask Subject` (`< 12 ms`, `ARCH-064`)**: Click **`Auto Subject`** (`btn-auto-mask-subject`) to run fast Frequency-Tuned CIE Lab saliency + center-weighted Gaussian prior + elliptical subject fitting, creating a **100% editable** Radial Gradient pre-intersected with detected subject range and flashing the Ruby-Red Mask Overlay immediately!
4. **Canonical 12-Lens Optical Profile Database (`shared/lens_profiles.json`, `ARCH-065`)**: Calibrated distortion, vignette, and chromatic aberration profiles for Canon EOS R50's RF-S lineup (`18-45mm`, `55-210mm`, `10-18mm`, `18-150mm`), Canon RF primes/zooms, and all Demo Gallery lenses—shared verbatim between Rust (`lens_profiles.rs` via `include_str!`) and TS (`lensProfiles.ts`) with piecewise-linear `exif.focalLength` interpolation and 1-click **`Auto Profile`** (`btn-auto-lens-profile`)!

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d15-rust-lens-profile-db` | **Rust Dev** | `ARCH-065` *(Rust)* + `0.25.0` | `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` *(version `0.25.0`)*<br>`src-tauri/src/imaging/lens_profiles.rs` *(new, `< 240 LOC` — canonical JSON parser `parse_lens_profiles_json` + normalized lens matcher + piecewise-linear focal interpolator)*<br>`src-tauri/src/imaging/mod.rs`<br>`src-tauri/tests/backend_integration_tests.rs` *(tests all 12 profiles, EOS R50 RF-S 18-45mm @ 18/28/35/45mm interpolation, case/space tolerance, unknown-lens `None`)* |
| **Branch B**<br>`deep/d15-autosubject-lensdb-lazychunks` | **Frontend Dev 1** | `ARCH-063` + `ARCH-064` + `ARCH-065` *(FE + Shared DB)* | `package.json` *(version `0.25.0`)*, `vite.config.ts` *(`manualChunks`: `vendor-react`, `vendor-icons`, `engine-core`, `develop-panels`, `modals-studio`)*<br>`src/App.tsx` *(`React.lazy` + `<Suspense fallback={null}>` for modals + CompareView + SurveyView)*<br>`shared/lens_profiles.json` *(new — 12 calibrated optical profiles per Section 3.1)*<br>`src/engine/lensProfiles.ts` *(new, `< 140 LOC` — fuzzy lens matcher + piecewise-linear focal interpolation)*<br>`src/components/LensCorrectionsPanel.tsx` *(`btn-auto-lens-profile`, `lens-profile-badge`)*<br>`src/engine/autoSubjectMask.ts` *(new, `< 240 LOC` — `< 12 ms` Frequency-Tuned Lab saliency + Gaussian center prior + Radial+Intersect mask)*<br>`src/components/MasksPanel.tsx` *(`btn-auto-mask-subject`)*<br>`src/engine/__tests__/autoSubjectAndLensDb.test.ts` *(new)* |
| **Branch C**<br>`deep/d15-zero-monolith-slice-migration` | **Frontend Dev 2** | `ARCH-062` *(`13 → 0` Monolithic Callers)* | **ZERO overlap with Branch A or Branch B!**<br>`src/components/{Filmstrip.tsx, LeftPanel.tsx, Toast.tsx, CropOverlay.tsx, MaskCanvasOverlay.tsx, LibraryGrid.tsx, InspectorPanel.tsx, KeywordPanel.tsx, CompareView.tsx, SurveyView.tsx, RemoveConfirmModal.tsx, SmartCollectionModal.tsx}` *(migrate 100% off `useDarkKnight()` onto granular `useCatalog`, `useDevelop`, `useViewport`, `useUi` hooks!)*<br>`src/store/useDarkKnightStore.tsx` *(mark `useDarkKnight` `@deprecated`, preserve `<DarkKnightProvider>`)*<br>`src/store/__tests__/storePerformance.test.tsx` *(assert **0 re-renders** in `Filmstrip`, `LeftPanel`, `Toast`, `TopBar`, `FilterBar`, `LibraryGrid` during Develop scrubs!)* |

### Post-Merge Integration Step (1-Line Rust Wiring After Merging A + B + C)
1. In `src-tauri/src/imaging/lens_profiles.rs`, wire `BUILTIN_LENS_PROFILES_JSON` directly to `include_str!("../../../shared/lens_profiles.json")` (from Branch B) so Rust and TypeScript consume the exact same JSON file with 0 duplication!
2. Run `npx tsc --noEmit`, `npm test` (0 stderr), `npm run build` (verify `index-*.js < 270 kB`, 0 warnings), `npm run bench`, **`100/100` `webglParity.spec.ts`**, and full Playwright E2E suite.

---

## 3. Exact Canonical Specifications

### 3.1 Canonical 12-Lens Optical Profile Database (`shared/lens_profiles.json` — `ARCH-065`)

```ts
export interface LensFocalPoint {
  focalMm: number;
  distortion: number;          // -100..100
  vignette: number;            // -100..100
  chromaticAberration: number; // -100..100
}

export interface LensProfileEntry {
  id: string;
  mount: string;
  displayName: string;
  matchPatterns: string[];
  focalPoints: LensFocalPoint[]; // sorted ascending by focalMm
}
```

| # | `id` | `displayName` | `matchPatterns` | `focalPoints` `(mm: dist / vig / ca)` |
| :- | :--- | :--- | :--- | :--- |
| 1 | `canon-rfs-18-45` | `Canon RF-S 18-45mm F4.5-6.3 IS STM` | `["rf-s18-45", "rf-s 18-45", "18-45mm f4.5-6.3"]` | `18: -28/+32/+14`, `28: -10/+20/+8`, `45: +8/+18/+6` |
| 2 | `canon-rfs-55-210` | `Canon RF-S 55-210mm F5-7.1 IS STM` | `["rf-s55-210", "rf-s 55-210", "55-210mm"]` | `55: -8/+22/+10`, `135: +10/+18/+8`, `210: +16/+24/+12` |
| 3 | `canon-rfs-10-18` | `Canon RF-S 10-18mm F4.5-6.3 IS STM` | `["rf-s10-18", "rf-s 10-18", "10-18mm"]` | `10: -42/+44/+18`, `14: -22/+30/+12`, `18: -12/+22/+8` |
| 4 | `canon-rfs-18-150` | `Canon RF-S 18-150mm F3.5-6.3 IS STM` | `["rf-s18-150", "rf-s 18-150", "18-150mm"]` | `18: -32/+36/+16`, `50: +6/+20/+8`, `150: +14/+24/+10` |
| 5 | `canon-rf-50-18` | `Canon RF 50mm F1.8 STM` | `["rf50mm f1.8", "rf 50mm f1.8", "rf 50mm f/1.8"]` | `50: -6/+26/+10` |
| 6 | `canon-rf-35-18` | `Canon RF 35mm F1.8 MACRO IS STM` | `["rf35mm f1.8", "rf 35mm f1.8", "rf 35mm f/1.8"]` | `35: -18/+30/+12` |
| 7 | `canon-rf-24-70-28` | `Canon RF 24-70mm F2.8 L IS USM` | `["rf24-70", "rf 24-70"]` | `24: -22/+28/+8`, `50: +4/+16/+4`, `70: +10/+18/+4` |
| 8 | `canon-rf-15-35-28` | `Canon RF 15-35mm F2.8 L IS USM` | `["rf15-35", "rf 15-35"]` | `15: -34/+36/+12`, `24: -14/+22/+6`, `35: -4/+16/+4` |
| 9 | `sony-fe-24-70-gm2` | `Sony FE 24-70mm F2.8 GM II` | `["fe 24-70mm f2.8 gm", "fe 24-70"]` | `24: -24/+30/+6`, `50: +4/+16/+4`, `70: +10/+18/+4` |
| 10 | `fuji-xf-33-14` | `FUJIFILM XF33mmF1.4 R LM WR` | `["xf33mmf1.4", "xf 33mm"]` | `33: -8/+24/+6` |
| 11 | `nikon-z-70-200-28` | `NIKKOR Z 70-200mm f/2.8 VR S` | `["nikkor z 70-200", "z 70-200"]` | `70: -6/+22/+4`, `135: +8/+18/+4`, `200: +12/+22/+6` |
| 12 | `leica-q3-28-17` | `Leica SUMMILUX 1:1.7/28 ASPH.` | `["summilux 1:1.7/28", "28 asph"]` | `28: -20/+32/+6` |

- **Piecewise-Linear Focal Interpolation**: Normalize `exif.lens` (lowercase + collapse spaces), match first profile where any pattern is a substring; clamp `focalMm = exif.focalLength ?? focalPoints[0].focalMm` into `[first, last]` and linearly interpolate `distortion`, `vignette`, and `chromaticAberration` (rounded to integers).
- Clicking **`Auto Profile` (`btn-auto-lens-profile`)** applies `{ lensDistortion, lensVignette, lensChromaticAberration }`, displays `lens-profile-badge` (e.g., `"Canon RF-S 18-45mm · 35mm"`), and logs 1 undoable `"Auto Lens Profile"` History step!

### 3.2 One-Click `Auto Mask Subject` (`src/engine/autoSubjectMask.ts`, `< 12 ms`, `ARCH-064`)
On the `160×120` unmodified source buffer:
1. Convert pixels to CIE Lab `(L, a, b)`; compute median border background `(L_bg, a_bg, b_bg)` across the outer `10%` frame rim.
2. Compute 3×3 smoothed Frequency-Tuned color saliency `S_color(x, y) = sqrt((L - L_bg)² + 1.4*(a - a_bg)² + 1.4*(b - b_bg)²)` modulated by a soft center Gaussian prior `G(x, y) = 0.35 + 0.65 * exp(-(((u-0.5)/0.42)² + ((v-0.5)/0.45)²))`.
3. Select pixels exceeding `max(p75(S), mean(S) * 1.15)` → compute saliency-weighted centroid `(cx, cy)` clamped `[0.20, 0.80]` and 2nd-moment semi-axes `(rx, ry)` clamped `[0.14, 0.44]`.
4. Emit a **100% editable** `MaskLayer` (`name: "Auto Subject"`, `type: "radial"`, `centerX: cx, centerY: cy, radiusX: rx, radiusY: ry, feather: 45`) pre-intersected with detected subject `colorRange` (if chromatic & distinct from border `hueDist >= 25°`) or `luminance` range (if low-saturation/monochrome), activating Mask Mode and flashing Ruby-Red overlay for `700 ms`!

---

## 4. Required `data-testid` Hooks (D15 Additions)

*(All Sprint 1–10 & D1–D14 `data-testid`s MUST remain 100% intact.)*
- **Auto Mask Subject (Branch B)**: `btn-auto-mask-subject` (inside `panel-masks`)
- **Optical Lens Profile DB (Branch B)**: `btn-auto-lens-profile`, `lens-profile-badge` (inside `panel-lens-corrections`)

---

## 5. Acceptance Criteria (`AC-D15.1` through `AC-D15.8`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D15.1** | **A** | **Rust 12-Lens Profile DB & Focal Interpolation** | Rust unit tests verify `lens_profiles.rs` parses all 12 profiles from `shared/lens_profiles.json`, matches `"RF-S18-45mm F4.5-6.3 IS STM"` @ `35mm` with exact interpolated values between `28mm` and `45mm`, handles whitespace/case variants, and returns `None` cleanly for unknown lenses. |
| **AC-D15.2** | **B** | **`-45%` Lazy Entry Bundle (`< 270 kB`, 0 Vite Warnings)** | `npm run build` completes with **0 Vite warnings**, emits separate lazy modal/view & `develop-panels` / `modals-studio` chunks, and shrinks main entry `dist/assets/index-*.js` from `491.63 kB` to **`< 270 kB`**! |
| **AC-D15.3** | **B** | **One-Click `Auto Mask Subject` (`< 12 ms`)** | `autoSubjectAndLensDb.test.ts` proves `detectAutoSubjectMask` runs in **`< 12 ms`** on a `160×120` synthetic portrait/subject-on-backdrop scene, localizing centroid `(cx, cy)` within `<= 0.08` UV of the true subject center! Clicking `btn-auto-mask-subject` in Playwright adds an editable `"Auto Subject"` Radial+Intersect mask and flashes Ruby Red! |
| **AC-D15.4** | **B** | **1-Click `Auto Lens Profile` UI (`lens-profile-badge`)** | Selecting `DK_005_Atrium_R50.CR3` (`RF-S18-45mm F4.5-6.3 IS STM`, `35mm`) in Develop displays `lens-profile-badge` (`Canon RF-S 18-45mm`); clicking `btn-auto-lens-profile` populates `lensDistortion`, `lensVignette`, and `lensChromaticAberration` in 1 undoable History step and visibly corrects `develop-canvas`! |
| **AC-D15.5** | **C** | **100% Monolithic `useDarkKnight()` Elimination (`13 → 0`)** | Static grep confirms **0** imports of `useDarkKnight` across all files in `src/components/**`. |
| **AC-D15.6** | **C** | **Zero Develop-Scrub Fan-Out (`storePerformance.test.tsx`)** | Automated render-count assertions prove continuous Develop slider scrubbing triggers **0 re-renders** in `Filmstrip`, `LeftPanel`, `Toast`, `TopBar`, `FilterBar`, and `LibraryGrid`! |
| **AC-D15.7** | **All** | **Zero `>= 595` SLOC Ceiling, Zero-Stderr & `0.25.0` Sync** | `package.json`, `Cargo.toml`, `Cargo.lock`, and `tauri.conf.json` all synced to `"0.25.0"`; every non-fixture production file stays `< 595` SLOC; `npm test` passes 100% with **0 stderr warnings**! |
| **AC-D15.8** | **All** | **Quarter-Century Milestone Zero-Regression Gate (`v0.25.0`)** | `npx tsc --noEmit` (0 errors), Vite build green (`index-*.js < 270 kB`), `npm run bench` green, **`100 / 100` Live Chromium WebGL2 GPU Parity**, and **100% pass across all Sprint 1–D15 Playwright E2E tests** with 0 console/page errors! |
