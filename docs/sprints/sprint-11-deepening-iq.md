# Deepening Sprint D1 Specification (`v0.11.0`) — Photographic Intelligence: Deep Scene-Adaptive Auto Enhance & Studio-Grade Night Denoise

**Sprint Type:** **Full-Time Feature Deepening & Photographic Quality Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Spec Ready — Runs Immediately After Sprint 10 (`v0.10.0`)  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Quality & Full Regression Gate  
**Quality Gate:** Quantitative Image Quality Test Suite (`tests/quality/imageQuality.test.ts`) + Rust IQ Tests + Playwright E2E (`AC-D1.1` through `AC-D1.9`) *(plus 100% zero-regression pass across Sprint 1–10)*

---

## 1. Sprint Goal & Photographic Standard

DarkKnight's feature set is now comprehensive. Starting with **Deepening Sprint D1 (`v0.11.0`)**, we shift permanently from feature breadth to **uncompromising photographic quality, craft, and performance**. Opinionated tools like **Auto Enhance** and **Night Denoise** must produce genuinely publishable photography—never naive constants or blurry checkbox filters:

1. **Deep Scene-Adaptive Auto Enhance (Real 2D Image Analysis)**:
   - Replaces static `+18 vibrance / +12 clarity` heuristics with fast `< 2 ms` 2D pixel analysis (`160×120` unmodified source buffer): **Scene Classification** (*Night/Low-Key*, *Golden Hour/Sunset*, *Backlit/High-Contrast*, *Flat/Overcast*, *Well-Exposed*, *Monochrome*), **Shades-of-Gray (`p=6`) + Neutral-Weighted AWB** with sunset & skin-tone protection (never turns a golden sunset cold blue!), **Immerkaer Laplacian Noise Estimation** (zero Clarity/Dehaze added on noisy high-ISO night shots!), **Inverse-Saturation Adaptive Vibrance** (never clips vivid colors), and a **Zero-Clipping Iterative Tone Solver**.
2. **Studio-Grade Patch-NLM Night Denoise + Star/Edge Protection**:
   - Upgrades Night Denoise from single-pixel bilateral filtering to **Fast 3×3 Patch-Based Non-Local Means (NLM)** luminance denoising + **2-Scale Luminance-Guided YCbCr Chroma Denoise** with a dedicated **Point-Star & Micro-Edge Protector**—cutting high-ISO flat-sky luminance noise variance `>= 65%` and purple/green chroma blotches `>= 75%` while keeping isolated stars (`>= 85%` peak retention) and rooflines razor-sharp!
3. **Embedded 100% 1:1 Live Detail Loupe**:
   - Adds a signature pro-darkroom **1:1 Detail Loupe** right inside `NoiseReductionSection` (draggable pan, live Noise Reduction + Sharpness + Grain rendering, instant Before/After hold-compare) so photographers judge real pixel-level noise vs detail retention without leaving Fit view!
4. **Automated Photographic Quality Gate (`tests/quality/imageQuality.test.ts`)**:
   - Proves measurable photographic improvement mathematically across **6 distinct synthetic photographic scenes** (underexposed, overexposed, golden sunset, green-cast indoor portrait, high-ISO starry night, already-balanced).

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- |
| **Branch A**<br>`deep/d1-rust-nlm-denoise` | **Rust Dev** | `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` *(version `0.11.0`)*<br>`src-tauri/src/imaging/denoise.rs` *(upgrade Night Denoise to `rayon`-parallel 3×3 Patch-NLM luminance + Point-Star/Micro-Edge protector + 2-scale luminance-guided YCbCr chroma denoise)*<br>`src-tauri/tests/backend_integration_tests.rs` *(quantitative starry-night Rust IQ tests: sky variance `-65%`, chroma `-75%`, star retention `>= 85%`, PSNR gain `>= +3.0 dB`)* |
| **Branch B**<br>`deep/d1-auto-enhance-webgl` | **Frontend Dev 1** | `package.json` *(version `0.11.0`)*<br>`src/engine/sceneAutoEnhance.ts` *(new — 2D image analyzer, Shades-of-Gray `p=6` + sunset/skin-guarded AWB, Immerkaer noise estimator, 6-class scene detector, zero-clipping tone solver)*<br>`src/engine/autoTone.ts` *(route `computeAutoEnhance` through `sceneAutoEnhance.ts` with histogram fallback)*<br>`src/engine/shaders/spatialDisplayPass.frag.ts`, `src/engine/webglRenderer.ts`, `src/engine/pipeline/spatial.ts` *(star/edge-protected Night Denoise shader + `getSourceAnalysisBuffer()` helper)*<br>`src/store/{DevelopContext.tsx, ViewportContext.tsx, developWorkflowActions.ts}` *(wire 2D analysis buffer into `applyAutoEnhance`, expose `lastAutoEnhanceScene` & `detailLoupeCenter`)*<br>`src/components/DevelopPanel.tsx` *(render `auto-enhance-scene-pill` badge showing detected scene)* |
| **Branch C**<br>`deep/d1-detail-loupe-iq-tests` | **Frontend Dev 2** | **100% new isolated files — zero edits to existing Sprint 1–10 files!**<br>`src/engine/nightDenoise.ts` *(new — pure-TS 3×3 Patch-NLM luminance denoise + star/edge protector + 2-scale luminance-guided YCbCr chroma denoise + `renderDetailLoupeCrop()`)*<br>`src/components/DetailLoupePreview.tsx` *(new — studio 100% 1:1 draggable pixel-peeping Detail Loupe with Before/After toggle & quick-focus presets)*<br>`src/styles/detailLoupe.css` *(new)*<br>`tests/quality/imageQuality.test.ts` *(new — 6-scene Quantitative Photographic Image Quality Vitest Suite)* |

### Post-Merge Integration Wiring (Tiny ~14-Line Step After Merging A + B + C)
1. Import `src/styles/detailLoupe.css` in `src/main.tsx`.
2. Mount `<DetailLoupePreview />` at the top of `src/components/NoiseReductionSection.tsx` (fed by active photo preview image + current `EditSettings` + `detailLoupeCenter`).
3. Ensure `tests/quality/imageQuality.test.ts` runs automatically under `npm test` (and `"quality"` script in `package.json`) validating both `sceneAutoEnhance.ts` (Branch B) and `nightDenoise.ts` (Branch C) end-to-end!

---

## 3. Deep Photographic Algorithms (Exact Mathematical Specification)

### 3.1 Deep Scene-Adaptive Auto Enhance (`src/engine/sceneAutoEnhance.ts`)

```ts
export type SceneClass =
  | "monochrome"
  | "night"
  | "sunset"
  | "backlit"
  | "flat"
  | "well-exposed"
  | "general";

export interface SceneMetrics {
  p01: number; p05: number; p25: number; p50: number; p75: number; p95: number; p99: number;
  meanLum: number;
  meanSat: number;
  p90Sat: number;
  clipHighRatio: number;    // fraction of pixels with max(r,g,b) >= 0.99
  clipLowRatio: number;     // fraction of pixels with min(r,g,b) <= 0.01
  warmFraction: number;     // hue ∈ [10°, 55°] && sat > 0.25
  skinFraction: number;     // hue ∈ [15°, 45°] && sat ∈ [0.15, 0.65] && lum ∈ [0.22, 0.82]
  estimatedNoise: number;   // Immerkaer 3×3 Laplacian MAD on flat pixels
  sogR: number; sogG: number; sogB: number; // Shades-of-Gray (p=6) illuminant estimate
}

export interface AutoEnhanceResult {
  edits: EditSettings;
  scene: SceneClass;
  sceneLabel: string;       // e.g. "Golden Hour", "Night Scene", "Backlit", "Overcast", "Balanced"
  metrics: SceneMetrics;
}
```

#### Step 1: Immerkaer Fast 2D Noise Estimator (`estimatedNoise`)
- Over interior pixels `(x, y)` whose 4-neighbor gradient `|I(x+1,y)-I(x-1,y)| + |I(x,y+1)-I(x,y-1)| < 0.10` (flat regions):
  - Evaluate 3×3 Immerkaer Laplacian kernel `K = [[1,-2,1],[-2,4,-2],[1,-2,1]]` on Rec.709 luminance `Y`.
  - `estimatedNoise = (sqrt(PI / 2) / 6.0) * mean(|K * Y|)` *(clean ISO 100 ≈ `0.002–0.012`; noisy ISO 6400 ≈ `0.035–0.12`)*.

#### Step 2: Shades-of-Gray (`p = 6`) + Neutral-Weighted AWB with Sunset & Skin Protection
1. Compute Minkowski `p = 6` channel illuminants across non-clipped pixels (`0.04 < lum < 0.94`):
   `sog_c = (mean(c^6))^(1/6)`.
2. Compute neutral-subset means (`sat < 0.28 && 0.06 < lum < 0.92`). Blend `60% Shades-of-Gray + 40% neutral-subset` (falling back to 100% Shades-of-Gray if neutral fraction `< 5%`).
3. Raw neutralizing WB:
   - `rawTemp = clamp(Math.round(((illumB - illumR) / max(illumR + illumB, 0.05)) * 125), -45, 45)`
   - `rbAvg = 0.5 * (illumR + illumB)`
   - `rawTint = clamp(Math.round(((illumG - rbAvg) / max(illumG + rbAvg, 0.05)) * 135), -35, 35)`
4. **Opinionated Photographic Guards**:
   - **Monochrome (`p90Sat < 0.06`)**: `temperature = 0, tint = 0`.
   - **Golden Hour / Sunset (`warmFraction > 0.22 && illumR > illumB * 1.15 && p50 >= 0.18`)**: Damp cooling (`rawTemp < 0`) by **`0.15×`** and clamp `temperature >= -6` so sunsets stay luminous golden-amber instead of turning clinical blue!
   - **Skin-Tone Guard (`skinFraction > 0.12`)**: Keep `temperature >= -12` and `|tint| <= 14` (unless strong green cast `rawTint > 18`, where green removal is still permitted up to `+24`!).

#### Step 3: Scene-Adaptive Tone Solver with Zero-Clipping Guarantee
- **Night / Low-Key (`p50 < 0.22 && p95 < 0.72`)**:
  - Preserves nocturnal mood! Targets `p50 ≈ 0.25` (NEVER washes night sky to `0.50`!), caps `exposure ∈ [-0.30, +0.65]`, opens shadows cautiously weighted by cleanliness `shadows = clamp(round(26 * (1 - clamp(estimatedNoise * 12, 0, 0.75))), 5, 28)`, protects bright point lights (`highlights = p95 > 0.65 ? -20 : 0`), **`clarity = 0`**, **`dehaze = 0`**!
- **Backlit / High-Contrast (`(p95 - p05) > 0.76 && p25 < 0.24 && (p95 > 0.86 || clipHighRatio > 0.025)`)**:
  - Recovers highlights strongly (`highlights = -35..-65`), opens shadows (`shadows = +28..+52`), keeps `exposure` gentle (`[-0.35, +0.45]`).
- **Flat / Overcast (`(p95 - p05) < 0.48`)**:
  - Restores micro-depth: `contrast = +16..+28`, expands `whites` / anchors `blacks`, adds `dehaze = +8..+14` (if `estimatedNoise < 0.028`) and `clarity = +8..+14`.
- **Already Well-Exposed (`p50 ∈ [0.36, 0.60] && p05 ∈ [0.04, 0.18] && p95 ∈ [0.76, 0.94] && clipHighRatio < 0.02`)**:
  - Restrained micro-polish ONLY: `|exposure| <= 0.15`, `|contrast| <= 8`, `|highlights| <= 12`, `|shadows| <= 12` — respects well-shot photography instead of over-cooking it!
- **Iterative Zero-Clipping Guard (All Scenes)**:
  - Simulate `p99` through the exact Stage B forward curve (`exposure`, `contrast`, `highlights`, `whites`). While `projectedP99 > 0.985`, reduce `whites` (then `highlights` / `exposure`) in small steps until `projectedP99 <= 0.98` — mathematically guaranteeing Auto Enhance NEVER blows out intact highlights!

#### Step 4: Adaptive Vibrance & Noise-Aware Clarity
- **Adaptive Vibrance**:
  - `monochrome` → `0`.
  - Otherwise `vibrance = clamp(Math.round((0.44 - meanSat) * 55), 0, 26)` (already vivid images with `meanSat >= 0.44` receive `0` extra vibrance so neon/flowers never clip!). Multiply by `0.55` when `skinFraction > 0.15` to keep skin natural.
- **Noise-Aware Clarity**:
  - If `scene === "night" || estimatedNoise > 0.030`: **`clarity = 0`**!
  - Otherwise `clarity = clamp(Math.round((1.0 - estimatedNoise * 28) * (scene === "flat" ? 14 : 8)), 0, 14)`.

---

### 3.2 Studio-Grade Patch-NLM Night Denoise + Star Protection (Rust `denoise.rs`, TS `nightDenoise.ts`, WebGL2)

When `nrNightMode === true` (and `nrLuminance > 0 || nrColor > 0`):
1. **Point-Star & Micro-Edge Protector (`computeStarEdgeMask`)**:
   - Compute 8-neighbor ring mean `ringMean` and max `ringMax` around pixel `(x, y)` at radius `r1`.
   - **Point-Star Peak**: `peakExcess = max(0.0, lum(p) - ringMean)`. If `lum(p) > 0.30 && peakExcess > 0.15`: `starMask = smoothstep(0.15, 0.35, peakExcess)`.
   - **Sharp Edge Mask**: 3×3 Sobel luminance gradient `grad`; `edgeMask = smoothstep(0.18 - 0.10 * (nrDetail / 100.0), 0.42 - 0.15 * (nrDetail / 100.0), grad)`.
   - Combined protection: `protect = clamp(max(starMask, edgeMask * (0.45 + 0.55 * nrDetail / 100.0)), 0.0, 1.0)`.
2. **2-Scale Luminance-Guided YCbCr Chroma Denoise (`nrColor`, `nrSmoothness`)**:
   - Scale 1 (`r1 = max(1, round(0.0015 * max(w, h)))`) + Scale 2 wide blotch pass (`r2 = max(3, round(r1 * (2.2 + nrSmoothness / 28.0)))`).
   - Guided weight `w_q = exp(-pow((Y_q - Y_p) / 0.11, 2.0))` — completely removes wide purple/green high-ISO night-sky color blotches (`>= 75%` chroma variance drop) without bleeding color across sharp dark/bright silhouettes!
3. **3×3 Patch-Based Non-Local Means (NLM) Luminance Denoise (`nrLuminance`, `nrDetail`)**:
   - For each candidate offset `q` in search window (`[-2..+2]²` in Rust/TS; optimized patch-weighted multi-ring in WebGL2):
     - Compute 3×3 luminance patch SSD: `patchDist2 = (1/9) * sum_{dx,dy ∈ {-1,0,1}} (Y(p + d) - Y(q + d))²`.
     - Filtering bandwidth `h = (0.03 + (nrLuminance / 100.0) * 0.16) * (1.30 - (nrDetail / 100.0) * 0.70)`.
     - NLM weight `w_q = exp(-patchDist2 / max(h * h, 1e-5))`.
   - Combine NLM luminance `Y_nlm` with original `Y_p` modulated by star/edge protector:
     `effectiveBlend = (nrLuminance / 100.0) * 0.94 * (1.0 - 0.90 * protect)`
     `Y_out = mix(Y_p, Y_nlm, effectiveBlend)`.
   - Reconstruct RGB cleanly from `(Y_out, Cb_clean, Cr_clean)`.

---

## 4. UI / UX & `data-testid` Specification

### 4.1 Embedded 100% 1:1 Detail Loupe (`DetailLoupePreview.tsx`)
Mounted inside `NoiseReductionSection.tsx` right above the Noise Reduction sliders:
- Header bar: `"1:1 Detail Preview"` + **`Before / After`** toggle (`data-testid="btn-loupe-before-after"`) + quick center reset (`data-testid="btn-loupe-reset-center"`).
- Interactive `220×130` crisp pixel-peeping `<canvas data-testid="detail-loupe-canvas">` showing an actual **1:1 (100% native pixels)** crop centered at `detailLoupeCenter` (`{ x, y }`, default `{ 0.5, 0.5 }`), rendered live with current Noise Reduction (`nrLuminance`, `nrColor`, `nrDetail`, `nrSmoothness`, `nrNightMode`), `sharpness`, and `grainAmount`!
- Pointer-dragging inside `detail-loupe-canvas` pans `detailLoupeCenter` smoothly across the photo (`data-loupe-x`, `data-loupe-y` attributes exposed for QA!).
- Displays a subtle `1:1` pill (and `BEFORE` pill when comparing).

### 4.2 Scene-Adaptive Auto Enhance Indicator (`DevelopPanel.tsx`)
- When `Auto Enhance` (`btn-auto-enhance` / `Shift+A`) runs, displays a sleek, subtle neutral pill (`data-testid="auto-enhance-scene-pill"`, e.g. `"Golden Hour"`, `"Night Scene"`, `"Backlit"`, `"Overcast"`, `"Balanced"`) right next to the Auto Enhance button (clearing automatically when the photo switches or `Reset All` runs).

### 4.3 Required `data-testid` Hooks (D1 Additions)
- `auto-enhance-scene-pill`
- `detail-loupe-container`, `detail-loupe-canvas` (with `data-loupe-x`, `data-loupe-y`, `data-loupe-before="true" | "false"`), `btn-loupe-before-after`, `btn-loupe-reset-center`

---

## 5. Acceptance Criteria (`AC-D1.1` through `AC-D1.9`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D1.1** | **A** | **Rust Patch-NLM Night Denoise Quantitative IQ** | Rust integration test on a synthetic high-ISO starry night image (noisy dark sky + blotchy purple/green chroma noise + sharp 2×2 bright stars + sharp building silhouette) verifies `nrNightMode = true` (`nrLuminance = 75, nrColor = 85, nrDetail = 65, nrSmoothness = 80`): (a) reduces flat-sky luminance noise variance by **`>= 65%`**; (b) reduces flat-sky chroma variance by **`>= 75%`**; (c) retains **`>= 85%`** peak brightness on isolated stars; (d) improves overall PSNR by **`>= +3.0 dB`** vs noisy input! |
| **AC-D1.2** | **B** | **2D Scene Classifier & Sunset/Skin WB Protection** | `sceneAutoEnhance.ts` accurately classifies all 6 synthetic scenes (`sunset`, `night`, `backlit`, `flat`, `monochrome`, `well-exposed`), preserves Golden Hour warmth (`temperature >= -6` — never cools sunset blue), neutralizes indoor green cast (`tint >= +8`), and produces identical idempotent outputs on repeated calls. |
| **AC-D1.3** | **B** | **Zero-Clipping & Noise-Aware Auto Enhance** | Across all 6 synthetic scenes, `computeDeepAutoEnhance` introduces zero highlight blowouts (`projected clipHighRatio <= 0.015`), sets `clarity == 0` & `dehaze == 0` on noisy night scenes, keeps night scenes moody (`output p50 < 0.36`), adds `0` vibrance to already-saturated images (`meanSat >= 0.44`), and makes restrained micro-adjustments (`|exposure| <= 0.20`) on an already well-exposed photo. |
| **AC-D1.4** | **B** | **Develop `Auto Enhance` Scene Pill & WebGL2 Output** | Clicking `btn-auto-enhance` (or pressing `Shift+A`) in Develop displays `auto-enhance-scene-pill` with the detected scene label, updates sliders & `develop-canvas` cleanly, logs a single undoable `"Auto Enhance"` History step, and clears the pill on `Reset All`. |
| **AC-D1.5** | **C** | **Quantitative Image Quality Test Suite (`tests/quality/imageQuality.test.ts`)** | `tests/quality/imageQuality.test.ts` runs under Vitest and passes **100%** across all 6 synthetic photographic scenes + starry-night Patch-NLM denoise assertions (sky luminance variance `-65%`, chroma `-75%`, star retention `>= 85%`, PSNR gain `>= +3.0 dB`, zero Auto Enhance clipping, sunset WB preservation). |
| **AC-D1.6** | **C** | **Embedded 1:1 Live Detail Loupe (`DetailLoupePreview.tsx`)** | Expanding `panel-noise-reduction` renders `detail-loupe-canvas` with non-blank 1:1 pixel content. Dragging inside `detail-loupe-canvas` updates `data-loupe-x` / `data-loupe-y` and pans the 1:1 crop visibly; clicking `btn-loupe-before-after` toggles `data-loupe-before="true"` restoring original noisy/unmodified 1:1 pixels; clicking `btn-loupe-reset-center` recenters to `0.5, 0.5`. |
| **AC-D1.7** | **C + B** | **Detail Loupe Live Responsiveness to Night Denoise** | Clicking `btn-night-denoise` or scrubbing `slider-nrLuminance` / `slider-nrColor` / `slider-nrDetail` / `slider-nrSmoothness` immediately updates pixels on BOTH `detail-loupe-canvas` and `develop-canvas`. |
| **AC-D1.8** | **All** | **Performance Budget Guard (`< 2 ms` Analysis, Fast WebGL2)** | 2D `analyzeSceneMetrics` + `computeDeepAutoEnhance` executes in **`<= 10 ms`** (target `< 2 ms` at `160×120`); WebGL2 Develop frame render and `ARCH-019` first-frame compile remain strictly within `v0.10.0` budgets. |
| **AC-D1.9** | **All** | **End-to-End Integration & Zero Regressions** | After merging Branches A + B + C: `tsc --noEmit` (0 errors), 100% Vitest unit + parity + `tests/quality/imageQuality.test.ts` green, Vite build green, and full Playwright E2E suite across Sprint 1–10 + D1 passes with 0 console errors and 0 page errors. |
