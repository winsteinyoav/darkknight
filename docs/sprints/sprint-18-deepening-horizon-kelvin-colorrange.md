# Deepening Sprint D8 Specification (`v0.18.0`) — Auto Straighten & Horizon Ruler, Kelvin WB Presets, Color Range Masking & Zero-650-LOC Modularity Wave 6 (`ARCH-034`–`ARCH-037`)

**Sprint Type:** **Full-Time Pro Darkroom Tools, Color Science & Final Zero-650-LOC Modularity Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Spec Ready — Runs Immediately After Deepening Sprint D7 (`v0.17.0` — 97-test QA gate, 33/33 historical ARCH closed)  
**Architect Tasks Closed:** `ARCH-034` (Auto Straighten & Interactive Horizon Level Ruler), `ARCH-035` (Real Kelvin `2000K–12000K` Dual WB Readout & 6 Studio WB Presets), `ARCH-036` (Color Range Local Masking across Rust, WebGL2 & TS + 70-Vector Golden Parity), `ARCH-037` (Modularity Wave 6 achieving **ZERO non-fixture production files `> 650 LOC` repo-wide!**)  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Quality & Full Regression Gate  
**Quality Gate:** 70-Vector Rust/TS Golden Parity (`<= 2/255`) + Vitest (`autoStraighten.test.ts`, `kelvinAndStraighten.test.ts`, `parity.test.ts`, 0 stderr) + Playwright E2E (`AC-D8.1` through `AC-D8.8`) *(100% zero-regression across all 97 Sprint 1–D7 E2E tests)*

---

## 1. Sprint Goal & Photographer Value

Deepening Sprint D8 (`v0.18.0`) brings three beloved everyday darkroom precision instruments into DarkKnight while completing our **Zero-650-LOC Modularity Milestone** across the entire codebase:

1. **Auto Straighten & Interactive Horizon Level Ruler (`ARCH-034`)**: Level crooked horizons and tilted buildings in one click (`Auto Straighten` via `< 4 ms` 2D Scharr orientation-histogram analysis accurate to `±0.5°`) OR drag the **Horizon Level Ruler** directly along any ocean horizon or doorframe inside Crop Mode!
2. **Real Kelvin (`2000K–12000K`) Dual Readout & 6 Studio WB Presets (`ARCH-035`)**: Think in real photographic color temperature with a reciprocal-mired `2,000 K – 12,000 K` live readout right beside Temperature and instant presets (*As Shot*, *Daylight 5500K*, *Cloudy 6500K*, *Shade 7500K*, *Tungsten 3200K*, *Fluorescent 4000K*)—without disturbing `slider-value-temperature` compatibility!
3. **Color Range Local Masking (`ARCH-036`)**: Isolate ONLY a blue sky, lush green foliage, or a red dress using a circular-hue + saturation-gated feathered **Color Range Mask** (`btn-add-mask-color-range`), rendered in real time inside `#ifdef ENABLE_MASKS` (zero startup compile cost!) and matched 1:1 in full-res Rust export + 70-vector golden parity!
4. **Modularity Wave 6 (`ARCH-037`)**: Slim the final three `> 650 LOC` production modules (`color.ts`, `developWorkflowActions.ts`, `DevelopView.tsx`) cleanly under `< 500 LOC`, achieving **ZERO non-fixture production files `> 650 LOC` across both Rust and TypeScript!**

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d8-rust-color-range-mask` | **Rust Dev** | `ARCH-036` *(Rust)* + `0.18.0` | `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` *(version `0.18.0`)*<br>`src-tauri/src/models/edits.rs` *(add `MaskType::ColorRange` → `"colorRange"` + `color_hue`, `color_sat_min`, `color_range`, `color_feather` with `#[serde(default = ...)]`)*<br>`src-tauri/src/imaging/masks.rs` *(circular-hue + saturation-gated smoothstep Color Range mask evaluation)*<br>`src-tauri/tests/{backend_integration_tests.rs, parity_tests.rs}` |
| **Branch B**<br>`deep/d8-auto-straighten-color-range-webgl` | **Frontend Dev 1** | `ARCH-034` + `ARCH-036` *(WebGL2/TS/UI)* + `color.ts` split | `package.json` *(version `0.18.0`)*<br>`src/engine/autoStraighten.ts` *(new — `< 4 ms` 2D Scharr orientation-histogram dominant-angle detector, `±0.5°` accuracy)*<br>`src/engine/__tests__/autoStraighten.test.ts` *(new — synthetic tilted horizon/architecture accuracy tests)*<br>`src/components/CropOverlay.tsx` *(`btn-auto-straighten`, `btn-horizon-tool`, interactive SVG `horizon-ruler-line`)*<br>`src/types/{editsPrimitives.ts, maskTypes.ts}` *(add `"colorRange"` + `colorHue`/`colorSatMin`/`colorRange`/`colorFeather` defaults & clamping)*<br>`src/engine/maskMath.ts`, `src/engine/shaders/spatialDisplayPass.frag.ts`, `src/engine/webglUniformBinders.ts` *(Color Range mask inside `#ifdef ENABLE_MASKS`)*<br>`src/components/MasksPanel.tsx` *(`btn-add-mask-color-range` + Hue/Range/SatMin/Feather sliders)*<br>`src/engine/pipeline/hslCalibration.ts` *(new, `< 280 LOC`)* + `src/engine/pipeline/color.ts` *(`676 → < 450 LOC`)*<br>`shared/pipeline_golden_vectors.json` *(expand `66 → 70` canonical vectors adding 4 Color Range vectors)* + `src/engine/__tests__/parity.test.ts` |
| **Branch C**<br>`deep/d8-kelvin-wb-modularity-wave6` | **Frontend Dev 2** | `ARCH-035` + `ARCH-037` *(Modularity Wave 6)* | **ZERO overlap with Branch A or Branch B!**<br>`src/engine/whiteBalanceKelvin.ts` *(new — reciprocal-mired bidirectional `wbSliderToKelvin` / `kelvinToWbSlider` + 6 `WB_PRESETS`)*<br>`src/engine/__tests__/kelvinAndStraighten.test.ts` *(new — strictly unit-testing `whiteBalanceKelvin.ts` round-trip, monotonicity & presets; zero import of Branch B files!)*<br>`src/components/DevelopPanel.tsx` *(mount `wb-preset-select` & `wb-kelvin-readout` beside Temperature, keeping `slider-value-temperature` 100% unchanged)*<br>`src/store/developBatchSyncActions.ts` *(new, `< 260 LOC`)* + `src/store/developWorkflowActions.ts` *(`729 → < 500 LOC`)*<br>`src/components/DevelopStageOverlays.tsx` *(new, `< 260 LOC`)* + `src/components/DevelopView.tsx` *(`678 → < 500 LOC`)*<br>`src/styles/sprint18-wb-horizon.css` *(new)* |

### Post-Merge Integration Checklist (Tiny ~5-Line Verification After Merging A + B + C)
1. Import `src/styles/sprint18-wb-horizon.css` in `src/main.tsx`.
2. Confirm `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, and `src-tauri/tauri.conf.json` all report `"0.18.0"`.
3. Confirm **ZERO non-fixture production files `> 650 LOC`** across `src/` and `src-tauri/src/`.
4. Run `npx tsc --noEmit`, `npm test` (0 stderr), `npm run bench`, `npm run build`, and full Playwright E2E suite (all 97 Sprint 1–D7 tests + new D8 tests).

---

## 3. Exact Shared Data Contract & Mathematical Specifications

### 3.1 Color Range Local Mask (`ARCH-036` — Branches A & B)

> **CRITICAL RUST NOTE:** In `src-tauri/src/models/edits.rs`, the 4 Color Range fields on `MaskLayer` MUST use explicit `#[serde(default = "...")]` default functions (`default_color_hue() -> 210.0`, `default_color_sat_min() -> 0.15`, `default_color_range() -> 30.0`, `default_color_feather() -> 40.0`) so legacy Sprint 5–D7 masks deserialize with valid defaults! `MaskType::ColorRange` serializes as `"colorRange"`.

```ts
export type MaskType = "linear" | "radial" | "luminance" | "colorRange";

// Added to MaskLayer (all defaulted cleanly for legacy masks):
export interface MaskLayer {
  // ...all Sprint 5 fields unchanged...
  colorHue: number;      // 0.0..360.0 deg, default 210.0 (Sky Blue)
  colorSatMin: number;   // 0.0..1.0, default 0.15 (neutral-gray rejection gate)
  colorRange: number;    // 5.0..90.0 deg half-width, default 30.0
  colorFeather: number;  // 0.0..100.0, default 40.0
}
```

#### Exact 3-Way Formula (`evaluateColorRangeAlpha(mask, r, g, b)` — GLSL, TS & Rust Parity)
1. Compute HSV `(H ∈ [0, 360), S ∈ [0, 1])`:
   - `maxC = max(r, max(g, b))`, `minC = min(r, min(g, b))`, `delta = maxC - minC`
   - `S = maxC > 1e-5 ? delta / maxC : 0.0`
   - Standard piecewise 60° hue `H` (0 if `delta <= 1e-5`).
2. **Circular Hue Distance**:
   `rawDiff = abs(H - colorHue)`
   `hueDist = min(rawDiff, 360.0 - rawDiff)`
3. **Feathered Hue Window**:
   `halfW = clamp(colorRange, 5.0, 90.0)`
   `fDeg = max(1.0, (colorFeather / 100.0) * halfW)`
   `hueAlpha = 1.0 - smoothstep(max(0.0, halfW - fDeg * 0.5), halfW + fDeg * 0.5, hueDist)`
4. **Saturation Gate (Rejects Neutral Grays)**:
   `satRamp = max(0.02, colorSatMin * 0.4 + 0.03)`
   `satAlpha = colorSatMin <= 0.001 ? 1.0 : smoothstep(max(0.0, colorSatMin - satRamp), colorSatMin + satRamp * 0.5, S)`
5. `rawAlpha = clamp(hueAlpha * satAlpha, 0.0, 1.0)`; apply `mask.inverted ? (1.0 - rawAlpha) : rawAlpha`.

---

### 3.2 Auto Straighten & Horizon Level Ruler (`ARCH-034` — Branch B)

1. **`detectHorizonAngle(rgba, width, height)` (`src/engine/autoStraighten.ts`, `< 4 ms` @ `160×120`)**:
   - Compute 3×3 Scharr gradients `(Ix, Iy)` on Rec.709 luminance `Y`.
   - For interior edge pixels with `mag = hypot(Ix, Iy) > 0.08`:
     - Edge tangent orientation modulo `90°` into `[-45°, +45°)` (captures both tilted horizons and vertical architecture!).
     - Accumulate `mag` into `0.25°` bins over `[-15°, +15°]` (`121` bins), smooth with 5-tap Gaussian `[1, 4, 6, 4, 1] / 16`.
     - Parabolic sub-bin peak interpolation → `tiltDeg`; if confidence ratio `< 0.15`, return `{ angleDeg: 0, confidence }`; else return `{ angleDeg: clamp(-round(tiltDeg * 2) / 2, -15, 15), confidence }`.
2. **Interactive Horizon Ruler (`CropOverlay.tsx`)**:
   - **`Auto Straighten`** button (`data-testid="btn-auto-straighten"`) inside `crop-toolbar`: runs `detectHorizonAngle` on `getSourceAnalysisBuffer()`, updates `edits.straighten`, and commits ONE History step (`"Auto Straighten +X.X°"`).
   - **`Level`** button (`data-testid="btn-horizon-tool"`): toggles interactive drag-ruler mode (`data-horizon-mode="true"`). Dragging across any horizon renders `<line data-testid="horizon-ruler-line">` + live angle HUD; pointer release applies `-angleMod90` clamped to `[-45°, +45°]`, commits ONE `"Horizon Level"` History step, and exits ruler mode.

---

### 3.3 Real Kelvin (`2000K–12000K`) Reciprocal-Mired WB & 6 Presets (`ARCH-035` — Branch C)

1. **Bidirectional Reciprocal-Mired Scale (`src/engine/whiteBalanceKelvin.ts`)**:
   - Constants: `MIRED_MAX = 1e6 / 2000` (`500.0`), `MIRED_ZERO = 1e6 / 5500` (`181.818`), `MIRED_MIN = 1e6 / 12000` (`83.333`).
   - `wbSliderToKelvin(temp ∈ [-100, 100])`:
     - `temp <= 0`: `mired = MIRED_MAX + ((temp + 100) / 100) * (MIRED_ZERO - MIRED_MAX)` → `Math.round(1e6 / mired)` (`-100 → 2000K`, `0 → 5500K`).
     - `temp > 0`: `mired = MIRED_ZERO + (temp / 100) * (MIRED_MIN - MIRED_ZERO)` → `Math.round(1e6 / mired)` (`0 → 5500K`, `+100 → 12000K`).
   - `kelvinToWbSlider(kelvin ∈ [2000, 12000])`: exact algebraic inverse (`Math.round`), guaranteeing `|wbSliderToKelvin(kelvinToWbSlider(K)) - K| <= 60K` and strict monotonicity!
   - `formatKelvin(k)`: e.g. `"5,500 K"`.
2. **6 Studio WB Presets (`WB_PRESETS`)**:
   - `as-shot` (`"As Shot"`, `temp: 0, tint: 0`)
   - `daylight` (`"Daylight (5500K)"`, `5500K`, `tint: 0`)
   - `cloudy` (`"Cloudy (6500K)"`, `6500K`, `tint: +4`)
   - `shade` (`"Shade (7500K)"`, `7500K`, `tint: +8`)
   - `tungsten` (`"Tungsten (3200K)"`, `3200K`, `tint: -2`)
   - `fluorescent` (`"Fluorescent (4000K)"`, `4000K`, `tint: +18`)
3. **Zero-Regression White Balance UI (`DevelopPanel.tsx`)**:
   - Compact `<select data-testid="wb-preset-select">` in the White Balance header (shows `"Custom"` when manual sliders don't match a preset; selecting any preset updates `temperature` + `tint` and logs `"WB Preset: <Label>"` in History!).
   - Compact `<span data-testid="wb-kelvin-readout">` right beside the Temperature slider readout (`"5,500 K"`), leaving `data-testid="slider-value-temperature"` **100% untouched**!

---

## 4. Required `data-testid` Hooks (D8 Additions)

*(All Sprint 1–10 & D1–D7 `data-testid`s MUST remain 100% intact.)*
- **Auto Straighten & Horizon Ruler (Branch B)**:
  - `btn-auto-straighten`, `btn-horizon-tool`, `horizon-ruler-line`
- **Color Range Local Masking (Branch B)**:
  - `btn-add-mask-color-range`, `slider-mask-colorHue`, `slider-mask-colorRange`, `slider-mask-colorSatMin`, `slider-mask-colorFeather`
- **Kelvin WB Presets & Dual Readout (Branch C)**:
  - `wb-preset-select`, `wb-kelvin-readout`

---

## 5. Acceptance Criteria (`AC-D8.1` through `AC-D8.8`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D8.1** | **A** | **Rust Color Range Mask & 70-Vector Golden Parity** | Rust integration tests verify legacy Sprint 1–D7 `MaskLayer` JSON deserializes cleanly with `colorHue = 210, colorSatMin = 0.15, colorRange = 30, colorFeather = 40`; `MaskType::ColorRange` (`"colorRange"`) selectively darkens blue sky pixels (`H ≈ 210°`) while leaving warm red/orange foreground (`H ≈ 15°`) and neutral gray (`S ≈ 0`) unchanged; `parity_tests.rs` passes all **70** golden vectors within `<= 2/255`. |
| **AC-D8.2** | **B** | **Auto Straighten Accuracy (`±0.5°`, `< 4 ms`) & Horizon Ruler** | `autoStraighten.test.ts` proves `detectHorizonAngle` recovers synthetic `+5°`, `-7.5°`, and `0°` tilted horizons within **`±0.5°`** in `< 4 ms` (returning `0°` on uniform featureless images). In Playwright Crop Mode (`R`), clicking `btn-auto-straighten` updates `slider-value-straighten`, and activating `btn-horizon-tool` + dragging draws `horizon-ruler-line` and levels `straighten` in one undoable History step! |
| **AC-D8.3** | **B** | **Color Range Masking Real-Time WebGL2 & UI (`ARCH-036`)** | Clicking `btn-add-mask-color-range` creates a Color Range mask exposing `slider-mask-colorHue`, `slider-mask-colorRange`, `slider-mask-colorSatMin`, and `slider-mask-colorFeather`. Setting `colorHue = 210` and `slider-mask-exposure = -3.0` visibly darkens blue pixels on `develop-canvas` while keeping red/orange regions intact; pressing `O` previews the selective color-range mask in Ruby Red; `parity.test.ts` passes all **70** vectors (`<= 2/255`). |
| **AC-D8.4** | **C** | **Kelvin WB Presets & Dual Readout (`ARCH-035`)** | `kelvinAndStraighten.test.ts` proves `wbSliderToKelvin` / `kelvinToWbSlider` are strictly monotonic over `2000K–12000K` (`0 → 5500K`, `-100 → 2000K`, `+100 → 12000K`) with round-trip accuracy `<= 60K`. In Playwright Develop, `wb-kelvin-readout` shows `"5,500 K"` at `0`; choosing `"Tungsten (3200K)"` in `wb-preset-select` cools `temperature` (`< -40`), updates `wb-kelvin-readout` to `"3,200 K"`, visibly cools `develop-canvas`, keeps `slider-value-temperature` intact, and logs 1 undoable History step! |
| **AC-D8.5** | **B + C** | **Zero-650-LOC Modularity Wave 6 (`ARCH-037`)** | `hslCalibration.ts` (`< 280 LOC`) slims `color.ts` to `< 450 LOC`; `developBatchSyncActions.ts` (`< 260 LOC`) slims `developWorkflowActions.ts` to `< 500 LOC`; `DevelopStageOverlays.tsx` (`< 260 LOC`) slims `DevelopView.tsx` to `< 500 LOC` — achieving **ZERO non-fixture production files `> 650 LOC`** across both `src/` and `src-tauri/src/`! |
| **AC-D8.6** | **B** | **Zero WebGL2 Startup Regression (`#ifdef ENABLE_MASKS`)** | Color Range evaluation lives strictly inside existing lazy `#ifdef ENABLE_MASKS` — preserving `v0.14.0+` Develop first-frame speed (`< 850 ms`) and zero startup overhead when no masks are present! |
| **AC-D8.7** | **All** | **Zero-Stderr Vitest & Version Sync (`0.18.0`)** | `package.json`, `src-tauri/Cargo.toml`, `Cargo.lock`, and `tauri.conf.json` all synced to `0.18.0`; `npm test` (including `autoStraighten.test.ts`, `kelvinAndStraighten.test.ts`, 70-vector `parity.test.ts`, `resilienceAudit.test.ts`, quality & stress suites) runs **100% green with 0 stderr warnings**. |
| **AC-D8.8** | **All** | **Full Zero-Regression Gate (`v0.18.0`)** | `npx tsc --noEmit` (0 errors), Vite production build green, `npm run bench` green, and **100% pass across all Sprint 1–10 + D1–D8 Playwright E2E tests** with 0 console/page errors! |
