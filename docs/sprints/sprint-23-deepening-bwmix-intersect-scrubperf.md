# Deepening Sprint D13 Specification (`v0.23.0`) — 8-Channel B&W Luminance Mixer (`V`), Mask Range Intersection, WebGL2 Hot-Path Scrub Optimization & Split-Screen Curtain Polish (`ARCH-054`–`ARCH-057`)

**Sprint Type:** **Full-Time Darkroom B&W Craft, Mask Compositing Power & GPU Hot-Path Speed Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Spec Locked — Runs Immediately After Deepening Sprint D12 (`v0.22.0` — 116/116 E2E, 88/88 Live WebGL2 GPU Parity, Zero `>= 595` SLOC Repo-Wide)  
**Architect Tasks Closed:** `ARCH-054` (Pro 8-Channel B&W Luminance Mixer + Auto B&W Mix + `V` Shortcut, 92 Vectors), `ARCH-055` (Mask Range Intersection `MaskLayer.intersect` with Luminance/Color Range, 96 Vectors), `ARCH-056` (WebGL2 Pass-1 Dirty-Signature Cache, `ResizeObserver` Sizing, Drop Mid-Frame `gl.flush()`, rAF Coalescing & 64 ms Histogram Backoff), `ARCH-057` (Split-Screen Double-Click Recenter, `BEFORE`/`AFTER` Badges & Horizontal/Vertical Orientation Toggle)  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Live GPU Parity & Performance Gate  
**Quality Gate:** Live Chromium WebGL2 **96/96** GPU Parity (`<= 3/255`) + Rust/TS **96/96** Parity (`<= 2/255`) + Scrub Latency **`< 80 ms`** & First Frame **`< 750 ms`** + Zero-Stderr Vitest + Playwright E2E (`AC-D13.1` through `AC-D13.8`)

---

## 1. Sprint Goal & Photographer Value

Deepening Sprint D13 (`v0.23.0`) unites fine-art monochrome darkroom craft, surgical range-intersected masking, and blistering GPU scrub responsiveness:

1. **8-Channel Black & White Luminance Mixer (`V`, `ARCH-054`)**: Press `V` (or toggle `Black & White`) to enter full Zone-System monochrome with independent Red, Orange, Yellow, Green, Aqua, Blue, Purple, and Magenta luminance sliders (`Auto B&W Mix` included!) running **before** 3-Way Color Grading — unlocking classic Ansel Adams dark-blue skies AND warm Selenium/Sepia split-toned fine-art B&W prints!
2. **Mask Range Intersection (`ARCH-055`)**: Intersect any **Linear**, **Radial**, or **Brush** mask with **Luminance Range** or **Color Range** (`alpha = alpha_primary * alpha_intersect`) right inside existing `#ifdef ENABLE_MASKS` — drag one rough sky gradient, intersect with Blue Sky, and watch mountains and treetops stay untouched automatically!
3. **WebGL2 Hot-Path Scrub Engine (`ARCH-056`)**: Skip `RGBA16F` Pass 1 completely via a Pass-1 Dirty-Signature Cache when scrubbing Pass-2-only controls (Clarity, Texture, Dehaze, Vignette, 3-Way Grading, NR, Masks, Split), cache canvas size via `ResizeObserver` (0 per-frame `getBoundingClientRect()` reflows), remove mid-frame `gl.flush()`, and coalesce rapid slider events via `rAF` + `64 ms` histogram backoff!
4. **Split-Screen Curtain Polish (`ARCH-057`)**: Double-click the Split divider to snap back to `50%`, read crisp `"BEFORE"` / `"AFTER"` badges inside each curtain pane, and toggle **Vertical (Left/Right)** ↔ **Horizontal (Top/Bottom)** split orientation (`btn-split-orientation`)!

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d13-rust-bwmix-intersect` | **Rust Dev** | `ARCH-054`, `ARCH-055` *(Rust)* + `0.23.0` | `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` *(version `0.23.0`)*<br>`src-tauri/src/models/edits.rs` *(add `bw_enabled`, `BwMixAdjustments`, `bw_mix`, `MaskIntersectMode`, `MaskIntersectConfig`, `MaskLayer.intersect` — all `#[serde(default)]`)*<br>`src-tauri/src/imaging/{color_math.rs, pipeline.rs, pipeline_hdr16.rs, masks.rs}` *(8-channel B&W Mixer before 3-Way Color Grading in 8-bit & 16-bit HDR + `MaskLayer.intersect` evaluation)*<br>`src-tauri/tests/{backend_integration_tests.rs, parity_tests.rs}` *(Does NOT touch `shared/pipeline_golden_vectors.json`!)* |
| **Branch B**<br>`deep/d13-webgl-bwmix-intersect-scrubperf` | **Frontend Dev 1** | `ARCH-054`, `ARCH-055` *(WebGL2/TS + 96 Vectors)* + `ARCH-056` *(Hot-Path Perf)* | `package.json` *(version `0.23.0`)*<br>`src/types/{edits.ts, editSchema.ts, editsPrimitives.ts, maskTypes.ts}` *(add `bwEnabled`, `BwMixAdjustments`, `bwMix`, `MaskIntersectMode`, `MaskIntersectConfig`, `MaskLayer.intersect`, `SplitOrientation`)*<br>`src/engine/shaders/{colorPass.frag.ts, spatialDisplayPass.frag.ts}`, `src/engine/{webglRenderer.ts, webglUniformBinders.ts, webglParityHarness.ts, maskMath.ts}` *(B&W Mix, `u_maskIntersectA/B` inside `#ifdef ENABLE_MASKS`, `u_splitOrientation`, Pass-1 Dirty-Signature Cache, `ResizeObserver` sizing, drop mid-frame `gl.flush()`, `pass1RenderCount` telemetry)*<br>`src/engine/pipeline/{color.ts, hslCalibration.ts, masks.ts, index.ts}`<br>`src/engine/autoBwMix.ts` *(new, `< 120 LOC`)*<br>`shared/pipeline_golden_vectors.json` *(expand `88 → 96`: 4 B&W Mix + 4 Mask Intersection vectors)*<br>`src/engine/__tests__/parity.test.ts` & `tests/e2e/webglParity.spec.ts` *(**96/96** TS & Live Chromium WebGL2 GPU Parity Gate!)* |
| **Branch C**<br>`deep/d13-bwmix-intersect-split-ui` | **Frontend Dev 2** | `ARCH-054`/`ARCH-055` *(UI)* + `ARCH-056` *(rAF Coalesce)* + `ARCH-057` *(Split Curtain + `V`)* | **ZERO overlap with Branch A or Branch B!**<br>`src/components/BwMixerPanel.tsx` *(new, `< 260 LOC` — `toggle-bw-mix`, `btn-auto-bw-mix`, `slider-bwMix-red`..`magenta`, `btn-reset-bw-mix`)*<br>`src/components/DevelopPanel.tsx` *(mounts `<BwMixerPanel />` cleanly)*<br>`src/components/MasksPanel.tsx` *(adds Intersect Range controls: `select-mask-intersect-mode`, `slider-mask-intersect-min/max/hue/range/feather`)*<br>`src/store/{ViewportContext.tsx, storeTypes.ts}` *(`splitOrientation: "vertical" \| "horizontal"`, `toggleSplitOrientation`, `recenterSplitPosition`)*<br>`src/components/{DevelopView.tsx, DevelopStageOverlays.tsx, DevelopToolbar.tsx, shortcutActions.ts, KeyboardShortcuts.ts, ShortcutsModal.tsx}` *(rAF render coalescing + 64 ms scrub histogram backoff, double-click split divider recenter, `split-badge-before`, `split-badge-after`, `btn-split-orientation`, `V` B&W shortcut)*<br>`src/styles/sprint23-bw-split.css` *(new)* + `src/components/__tests__/sprint23BwIntersect.test.tsx` *(new)* |

---

## 3. Exact Closed-Form Mathematical Specifications (96/96 3-Way Parity)

### 3.1 8-Channel B&W Luminance Mixer (`ARCH-054` — Runs After HSL, Before 3-Way Color Grading)
Skip completely when `bwEnabled == false`.
1. Compute Rec.709 luminance `Y = 0.2126*r + 0.7152*g + 0.0722*b`.
2. Compute HSV `(H ∈ [0, 360), S ∈ [0, 1])` (`S = maxC > 1e-5 ? (maxC - minC) / maxC : 0.0`).
3. Evaluate exact piecewise-linear circular band weight `mixNorm = mix(bwMix[k], bwMix[k+1], t) / 100.0` across canonical centers `[0:red, 30:orange, 60:yellow, 120:green, 180:aqua, 240:blue, 275:purple, 315:magenta, 360:red]`.
4. Saturation-gated luminance shift (neutral grays `S == 0` remain 100% invariant):
   $$\Delta L = \text{mixNorm} \cdot 0.45 \cdot \text{clamp}(S, 0.0, 1.0)^{0.75}$$
5. `bwY = clamp(Y + deltaL, 0.0, 1.0)` → output `rgb = vec3(bwY, bwY, bwY)`.
6. Runs in Pass 1 right after Stage D (HSL) and BEFORE Pass 2 (Vignette & 3-Way Color Grading) so Shadows/Midtones/Highlights wheels produce authentic **Selenium / Sepia split-toned B&W prints**!

### 3.2 Mask Range Intersection (`MaskLayer.intersect`, `ARCH-055`)
```ts
export type MaskIntersectMode = "none" | "luminance" | "colorRange";

export interface MaskIntersectConfig {
  mode: MaskIntersectMode; // default "none"
  lumaMin: number;         // 0.0..1.0, default 0.50
  lumaMax: number;         // 0.0..1.0, default 1.00
  colorHue: number;        // 0.0..360.0, default 210.0
  colorRange: number;      // 5.0..90.0, default 30.0
  colorSatMin: number;     // 0.0..1.0, default 0.15
  feather: number;         // 0.0..100.0, default 35.0
}
```
> **CRITICAL RUST NOTE:** `MaskIntersectConfig` defaults (`luma_min = 0.50`, `luma_max = 1.0`, `color_hue = 210.0`, `color_range = 30.0`, `color_sat_min = 0.15`, `feather = 35.0`, `mode = None`) MUST be set via `Default` + `#[serde(default)]` on `MaskLayer.intersect` so all legacy Sprint 5–D12 masks deserialize to `mode: "none"`.

**Exact Compositing Formula** (inside existing `#ifdef ENABLE_MASKS`):
1. `alphaPrimary = evaluatePrimaryMaskAlpha(mask, u, v, rgb)` (includes `mask.inverted`).
2. If `intersect.mode === "none"`: `alpha = alphaPrimary` (exact legacy identity!).
3. If `intersect.mode === "luminance"`: `alphaIntersect = evaluateLuminanceRangeAlpha(lumaMin, lumaMax, feather, rgb)` → `alpha = alphaPrimary * alphaIntersect`.
4. If `intersect.mode === "colorRange"`: `alphaIntersect = evaluateColorRangeAlpha(colorHue, colorRange, colorSatMin, feather, rgb)` → `alpha = alphaPrimary * alphaIntersect`.

### 3.3 WebGL2 Pass-1 Dirty-Signature Cache & Hot-Path Scrub (`ARCH-056`)
- Compute `pass1Signature` strictly from Pass-1 inputs (image ID/version, Geometry/Crop/Perspective/Lens, CameraProfile, Basic, Calibration, Parametric & Point Curves, HSL, B&W Mix, v1 Dehaze, Spots, Before-only flag).
- If `pass1Signature === lastPass1Signature && pass1FboValid`, **bypass Pass 1 draw completely** and jump straight to Pass 2 reading the cached `RGBA16F` `pass1Fbo` texture!
- Cache canvas CSS size via `ResizeObserver` (0 per-frame `getBoundingClientRect()` calls), drop mid-frame `gl.flush()`, coalesce slider updates to 1 draw/rAF, and throttle active-scrub Histogram FBO readbacks to `64 ms` with an exact final readback on pointer release/idle.

---

## 4. Required `data-testid` Hooks (D13 Additions)

*(All Sprint 1–10 & D1–D12 `data-testid`s MUST remain 100% intact.)*
- **8-Channel B&W Mixer (Branch C)**:
  - `panel-bw-mixer`, `toggle-bw-mix`, `btn-auto-bw-mix`, `btn-reset-bw-mix`
  - For each band `b` ∈ `{red, orange, yellow, green, aqua, blue, purple, magenta}`: `slider-bwMix-${b}`, `slider-value-bwMix-${b}`, `slider-label-bwMix-${b}`
- **Mask Range Intersection (Branch C)**:
  - `select-mask-intersect-mode` (`"none" | "luminance" | "colorRange"`)
  - `slider-mask-intersect-min`, `slider-mask-intersect-max`, `slider-mask-intersect-hue`, `slider-mask-intersect-range`, `slider-mask-intersect-feather`
- **Split-Screen Curtain Polish (Branch C)**:
  - `split-badge-before`, `split-badge-after` *(preserving existing `split-before-label` / `split-after-label` compatibility)*
  - `btn-split-orientation` + `data-split-orientation="vertical" | "horizontal"` on `develop-canvas`

---

## 5. Acceptance Criteria (`AC-D13.1` through `AC-D13.8`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D13.1** | **A** | **Rust B&W Mixer & Mask Intersection** | Rust tests verify: (a) legacy JSON deserializes with `bwEnabled == false`, `bwMix == all 0`, `intersect.mode == "none"`; (b) `bwEnabled = true, bwMix.blue = -80` darkens saturated blue sky pixels dramatically while leaving neutral gray pixels unchanged (`<= 1/255`), and subsequent 3-Way Color Grading tints the B&W output cleanly in both 8-bit & 16-bit HDR; (c) Linear Gradient intersected with Luminance Range or Color Range affects ONLY pixels matching BOTH primary geometry AND range condition! |
| **AC-D13.2** | **B** | **96/96 Live Chromium WebGL2 GPU & TS/Rust Parity** | `shared/pipeline_golden_vectors.json` expands `88 → 96` canonical vectors (4 B&W Mix + 4 Mask Intersection); `parity.test.ts` (TS `<= 2/255`), `parity_tests.rs` (Rust `<= 2/255`), and `tests/e2e/webglParity.spec.ts` (Live Chromium WebGL2 GLSL `<= 3/255`) all pass **96/96** in `< 8 s`! |
| **AC-D13.3** | **B** | **WebGL2 Pass-1 Dirty-Signature Cache & Hot-Path Scrub Perf** | Unit & Playwright perf tests prove: (a) dragging Pass-2-only controls (Vignette, Clarity, Split Position, Mask Exposure) skips Pass 1 (`pass1RenderCount` stays flat while Pass 2 renders live!); (b) continuous Develop scrub & first-frame latencies drop cleanly with zero per-frame `getBoundingClientRect()` reflows! |
| **AC-D13.4** | **C** | **8-Channel B&W Mixer UI, `V` Shortcut & Auto B&W Mix** | Pressing `V` (or toggling `toggle-bw-mix`) converts `develop-canvas` to monochrome (`R == G == B` when grading is 0) and logs 1 undoable History step; dragging `slider-bwMix-blue` to `-80` visibly darkens blue sky tones on canvas; clicking `btn-auto-bw-mix` applies balanced non-zero channel separation; `btn-reset-bw-mix` zeroes all 8 channels cleanly! |
| **AC-D13.5** | **C** | **Mask Range Intersection UI (`MasksPanel`)** | With an active Linear or Radial mask, switching `select-mask-intersect-mode` to `"luminance"` or `"colorRange"` reveals `slider-mask-intersect-min`/`max` or `slider-mask-intersect-hue`/`range` + `feather`, visibly restricts the mask's local effect & Ruby-Red (`O`) overlay to the intersected region, and persists across reload! |
| **AC-D13.6** | **C** | **Split-Screen Double-Click Recenter, Badges & Orientation** | In Split mode (`Y`), `split-badge-before` and `split-badge-after` render cleanly inside the curtain; dragging `split-divider` off-center and double-clicking `split-divider` snaps split position right back to `50%`; clicking `btn-split-orientation` toggles `data-split-orientation` between `"vertical"` (left/right) and `"horizontal"` (top/bottom)! |
| **AC-D13.7** | **All** | **Zero `>= 595` SLOC Ceiling & Zero-Stderr Vitest (`0.23.0`)** | Manifests synced to `"0.23.0"`; repo maintains **0 non-fixture production files `>= 595` non-blank SLOC** across BOTH `src/` and `src-tauri/src/`; `npm test` (including `sprint23BwIntersect.test.tsx`, 96-vector `parity.test.ts`, quality & stress suites) passes 100% with **0 stderr warnings**! |
| **AC-D13.8** | **All** | **Full Zero-Regression Gate (`v0.23.0`)** | `npx tsc --noEmit` (0 errors), Vite production build green, `npm run bench` green, **96/96 Live WebGL2 GPU Parity**, and **100% pass across all Sprint 1–D13 Playwright E2E tests** with 0 console/page errors! |
