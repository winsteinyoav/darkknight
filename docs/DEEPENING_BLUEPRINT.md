# DarkKnight — Image Quality, Performance & UX Craft Deepening Blueprint

> **Historical Archive (`v0.8.5`):** Point-in-time algorithmic deepening blueprint from `2026-11-30`. See [README.md](../README.md) and [CHANGELOG.md](../CHANGELOG.md) for `v0.72.0+`.

**Author:** Principal Software Architect  
**Date:** 2026-11-30  
**Baseline:** `main @ 7f4d2c1` (Post-S8.5 `v0.8.5` 18/18 ARCH closed; Sprint 9 `.CR3` & Sprint 10 `v0.10.0` in flight)  
**Mandate:** Post-v0.10.0, DarkKnight transitions permanently from horizontal feature breadth into **Full-Time Stabilization, Algorithmic Depth, Performance Engineering & Darkroom UX Craft**. Every opinionated algorithm (**Auto Enhance**, **Night Denoise**, **Filmic Highlight Roll-Off**, **RAW Color Science**, **Super Resolution**) must be mathematically grounded, artifact-free, and genuinely competitive with flagship desktop RAW processors — and every pixel of the UI must feel crisp, tactile, and instantaneous.

---

## 1. Executive Critique — Where DarkKnight Currently Cuts Corners

DarkKnight's architecture (`v0.8.5`–`v0.10.0`) is remarkably clean structurally (**18/18 `ARCH` debt items closed**, 2-pass WebGL2 FBO, `rayon` parallel Rust, 54+ golden parity vectors). However, an honest Principal-level audit of our **image processing algorithms** and **darkroom UX craft** exposes **6 high-impact quality ceilings** that separate "functional prototype" from "pro photographer's daily driver":

| Domain | Current Implementation | Honest Critique / Failure Mode | Deepening Target (D1–D3) |
| :--- | :--- | :--- | :--- |
| **Auto Mode** | `src/engine/autoTone.ts` (1D 256-bin histogram) + S10 Gray-World AWB | Blind to scene type & spatial noise. Blows out starry night skies toward `p50=0.48`, turns orange sunsets cyan-gray, boosts noise with fixed `clarity=+12`, and `computeAutoTone()` returns a Basic-only object. | **Scene-Adaptive Auto Enhance v2**: 2D tile scene classifier (Night / Snow / Backlit / Sunset / Portrait), Minkowski `p=6` AWB with sunset & skin protection, noise-gated Presence. |
| **Night Denoise** | S8.5 5-tap cross bilateral (`denoiseMath.ts`, `denoise.rs`, `spatialDisplayPass.frag.ts`) | Single-pixel luminance diff `|L(q)-L(p)|` cannot tell high-ISO "firefly" noise from real stars/edges. Single-scale chroma leaves 8–24 px purple/green Canon APS-C blotches. | **Fast 3×3 Patch NLM + Star-Guard + 3-Scale Guided Chroma Pyramid**: `O(N)` separable box-filtered patch distance in `rayon` Rust; star-preserving GPU pass; multi-scale YCbCr chroma cleaning. |
| **Highlight Roll-Off & Tone** | `src/engine/pipeline/basic.ts:82-148`, `colorPass.frag.ts` | Hard per-channel `clamp01` after WB, Exposure, Contrast, AND Tone Regions. Causes hue-skewing yellow/salmon clipped highlights and muddy gray pulled highlights / washed-out lifted shadows. | **Extended HDR Headroom + Filmic Shoulder**: `RGBA16F` Pass 1 FBO (`f32` Rust), smooth hyperbolic/AgX shoulder above `0.75` with chromatic convergence toward white, multiplicative log-domain shadow/highlight recovery. |
| **RAW Color Science** | `src-tauri/src/raw.rs:68-182` (+ S9 `rawler` integration) | Zero camera `ColorMatrix2` (raw sensor RGB → sRGB = flat reds/greenish skin), single-threaded 3×3 bilinear Bayer demosaic (zipper artifacts), pre-WB `[0,1]` clamp causes **pink/magenta clipped skies**. | **EOS R50 DNG `ColorMatrix2` + Bradford D65**, Pre-WB **Channel-Ratio Highlight Magenta Recovery**, `rayon` **5×5 Malvar–He–Cutler (MHC)** demosaicing + 4096-entry sRGB LUT. |
| **Super Resolution** | S10 2-iter IBP + Sobel (`sprint-10.md:117-127`) | Isotropic bicubic + Sobel unsharp creates halos on diagonal lines & cannot hallucinate lost micro-texture at 2×. | **Structure-Tensor Edge-Directed IBP** (CPU fallback) + **Native Tiled `ort` (ONNX Runtime) Real-ESRGAN / SwinIR** with 32 px overlap-blend tiles (zero tile seams). |
| **UX Craft & Latency** | `Histogram.tsx`, `DevelopToolbar.tsx`, `DevelopPanel.tsx`, `controls.css`, `colorPass.frag.ts` | **0** `devicePixelRatio` calls anywhere (blurry HiDPI canvases + wrong 1:1 zoom); `DevelopToolbar` overflows 504 px center column at `1024×680`; 10+ bare `outline: none` rules; `DevelopPanel` still subscribes to monolithic `useDarkKnight()`; `3,116 ms` Develop first-frame WebGL compile stall; no `±1` photo prefetch. | True **HiDPI DPR rendering & 1:1 physical zoom**, darkroom **`Tab`/`F7`/`F8`** collapsible panels + responsive toolbar, **click-to-type / Shift-scrub / origin-fill sliders + panel A/B switches**, global **`:focus-visible`** rings, **`< 250 ms`** Develop shader startup + **`±1` prefetch**. |

---

## 2. Algorithmic Deepening Blueprint

### 2.1 Scene-Adaptive Auto Enhance v2 (`ARCH-022`)

#### Honest Critique of Current `src/engine/autoTone.ts`
1. **1D Blindness (`src/engine/autoTone.ts:28-59`):** Computes `p01, p05, p50, p95, p99` from a flat 256-bin luminance histogram and drives exposure via `rawExposure = (0.48 - p50) * 2.2`.
   - **Astrophotography / Night Street failure:** A night sky photo legitimately has `p50 ≈ 0.06`, `p95 ≈ 0.25`. Current Auto applies `+0.92 EV` exposure, `+50` shadows, and `+12` clarity (in Sprint 10), turning black sky into muddy gray soup and amplifying ISO 6400 noise!
   - **Snow / High-Key Portrait failure:** A bright snowfield has `p50 ≈ 0.78`. Current Auto pulls exposure down by `-0.66 EV`, making snow look dirty gray.
2. **Gray-World AWB Failure (`docs/sprints/sprint-10.md:98-105`):** Trimmed Gray-World forces average `R ≈ G ≈ B`. On a golden-hour sunset (dominant warm sky) or close-up portrait (dominant warm skin), Gray-World aggressively pushes `temperature` to `-25..-35` (sickly cyan-blue).
3. **Key-Stripping Footgun (`src/engine/autoTone.ts:78-89`):** `computeAutoTone()` calls `clampEditSettings({ temperature, tint, exposure, ..., saturation })` without spreading `currentEdits`, silently dropping Tone Curve, HSL, Masks, Lens, Calibration, and NR if any caller passes its output directly instead of hand-picking fields.

#### Exact Mathematical Design — 2D Scene Analyzer (`src/engine/autoEnhanceV2.ts`)
Operate on a fast downsampled **`160 × 120` sRGB buffer** (identical to our existing Histogram FBO / preview canvas — **`< 1.8 ms`** in JS, **`< 0.4 ms`** in Rust; deterministic & cross-platform).

1. **Spatial Feature Extraction (8×6 Tile Grid + Global Stats):**
   - Convert each pixel to linear RGB `(r, g, b)`, Rec.709 luminance `Y`, and BT.601 chroma `(Cb, Cr)` + saturation `S = (max - min) / (max + 1e-4)`.
   - **Center vs. Border Luminance (`Y_center`, `Y_border`):** Inner 4×4 tiles vs. outer ring tiles.
   - **High-Frequency Noise Floor (`noiseEst`):** Compute MAD (Median Absolute Deviation) of the 3×3 Laplacian `|4·Y(x,y) - Y(x±1,y) - Y(x,y±1)|` across the lowest-gradient 25% of tiles (`grad < p25`). By Immerkaer's fast noise estimator:
     $$\hat{\sigma}_{\text{noise}} = \sqrt{\frac{\pi}{2}} \cdot \frac{\text{MAD}(\nabla^2 Y)}{6}$$
   - **Skin-Tone Mask (`skinFraction`):** Pixels satisfying Chai–Ngan YCbCr skin bounds (`Cb ∈ [77, 127]/255`, `Cr ∈ [133, 173]/255`, `Y ∈ [0.15, 0.85]`).
   - **Sunset / Golden-Hour Indicator (`warmSkyScore`):** Upper-half tiles with `R > G > B`, hue `∈ [5°, 48°]`, `S > 0.32`, and low spatial gradient (smooth sky).

2. **Continuous Soft Scene Classification Weights (`w ∈ [0, 1]`):**
   - `w_night = smoothstep(0.22, 0.08, p50) * smoothstep(0.45, 0.18, p90)` (low median + dark 90th percentile).
   - `w_highKey = smoothstep(0.62, 0.78, p50) * smoothstep(0.08, 0.02, fracBelow015)`.
   - `w_backlit = smoothstep(0.18, 0.35, Y_border - Y_center) * smoothstep(0.35, 0.15, Y_center)`.
   - `w_sunset = smoothstep(0.18, 0.42, warmSkyScore)`.
   - `w_portrait = smoothstep(0.14, 0.32, skinFraction)`.

3. **Minkowski `p = 6` Shades-of-Gray AWB with Sunset & Skin Protection:**
   - Standard Gray-World (`p = 1`) is fooled by large uniform colored surfaces; Max-RGB (`p = ∞`) is fooled by specular clips. **Shades-of-Gray (`p = 6`)** on non-clipped, non-skin, mid-to-bright pixels (`Y ∈ [0.06, 0.94]`) estimates the scene illuminant `(e_R, e_G, e_B)` accurately:
     $$e_c = \left( \frac{1}{|M|} \sum_{i \in M} I_c(i)^6 \right)^{1/6}, \qquad c \in \{R, G, B\}$$
   - Convert illuminant ratio `(e_G / e_R, e_G / e_B)` to DarkKnight `(tempDelta, tintDelta)` sliders, then **attenuate AWB correction** smoothly to preserve artistic warmth & natural skin:
     $$\alpha_{\text{awb}} = 0.65 \cdot (1 - 0.72 \cdot w_{\text{sunset}}) \cdot (1 - 0.45 \cdot w_{\text{portrait}}) \cdot (1 - 0.50 \cdot w_{\text{night}})$$
     - Also clamp `|tempDelta| <= 18` and `|tintDelta| <= 10` so Auto never produces extreme color casts.

4. **Scene-Adaptive Tone & Noise-Gated Presence:**
   - **Adaptive Target Median `Y_target`:**
     $$Y_{\text{target}} = \text{mix}\big(\text{mix}(0.44, 0.16, w_{\text{night}}), \; 0.66, \; w_{\text{highKey}}\big) + 0.08 \cdot w_{\text{backlit}}$$
   - **Exposure (`EV`):** Log-domain gain `ev = clamp(log2((Y_target + 0.04) / (p50 + 0.04)) * 0.72, -1.35, +1.45)`, further capped so `p99 * 2^ev <= 0.98` (never blows out unclipped highlights!).
   - **Backlit Shadow/Highlight Split:** When `w_backlit > 0.3`, lift `shadows` up to `+48` and pull `highlights` down to `-55` to balance foreground subject against bright sky.
   - **Noise-Gated Clarity & Dehaze:**
     $$\text{cleanFactor} = 1 - \text{smoothstep}(0.012, 0.045, \hat{\sigma}_{\text{noise}})$$
     - `clarity = round(14 * cleanFactor * (1 - 0.75 * w_portrait) * (1 - w_night))` (never sharpens sensor noise or skin pores!).
     - `dehaze = round(clamp((p05 - 0.05) * 180, 0, 22) * cleanFactor * (1 - w_night))` (only adds Dehaze when black haze actually exists!).
     - `vibrance = round(clamp((0.38 - meanSat) * 85, 0, 24) * (1 - 0.35 * w_sunset))` (never over-saturates already vivid sunsets).
   - **Auto Night Denoise Hint:** If `w_night > 0.5 && noiseEst > 0.025`, optionally recommend/apply gentle `noiseReduction.color = 28` and `noiseReduction.luminance = round(clamp(noiseEst * 550, 12, 38))` (gated via a UI checkbox or Auto Enhance profile so users stay in control).
   - **Immutable Merge Guarantee:** Always spread `...currentEdits` so non-Basic edits (Masks, Curves, HSL, Lens, Spots, Calibration) are NEVER wiped.

---

### 2.2 Fast Patch-Based NLM + Star-Guard + Guided Multi-Scale Chroma Night Denoise (`ARCH-023`)

#### Honest Critique of Current NR (`src/engine/denoiseMath.ts`, `src-tauri/src/imaging/denoise.rs`)
1. **Why 5-Tap Bilateral Fails at ISO 3200–12800:**
   - A bilateral filter measures **single-pixel intensity difference** `d = (Y(p) - Y(q))^2`. At high ISO, an impulse-noise pixel (`Y(p) = 0.45` inside a `0.15` dark sky) has huge `d` against ALL neighbors → every neighbor gets weight `≈ 0` → **bright speckles survive untouched**.
   - Conversely, raising `sigmaR` enough to smooth noise merges faint pinpoint stars (`1–3 px` bright peaks) and fine hair/foliage into waxy smudges.
2. **Why Single-Scale Chroma NR Leaves Canon APS-C Blotches:**
   - Demosaiced high-ISO chroma noise has spatial correlation up to `12–24 px` (purple/green clouds in dark shadows). A `±2 px` cross kernel cannot cancel `16 px` color waves!

#### Exact Mathematical Design — Hybrid Fast Patch NLM + 3-Scale Guided Chroma

```mermaid
flowchart LR
  IN["Pass 1 Output (RGB)"] --> YCC["Split Y + Cb/Cr"]
  YCC --> C1["Chroma Scale 1 (r=2px)<br/>Y-Guided Bilateral"]
  C1 --> C2["Chroma Scale 2 (r=6px)<br/>Y-Guided Bilateral"]
  C2 --> C3["Chroma Scale 3 (r=14px)<br/>Y-Guided Bilateral"]
  YCC --> SG["Star / Impulse Guard<br/>(3x3 Median + Laplacian Peak)"]
  YCC --> NLM["3x3 Patch-Distance NLM<br/>(Rust: O(N) Box-Filtered SSD;<br/>GPU: 8-Offset Patch NLM)"]
  SG --> BLEND["Detail-Preserving Blend<br/>(Protect Stars, Suppress Hot Pixels)"]
  NLM --> BLEND
  C3 --> MERGE["Recombine Y' + Cb'/Cr' → RGB"]
  BLEND --> MERGE
```

1. **Star-Preserving & Hot-Pixel Guard (`starMask`, `hotPixelFix`):**
   - For each pixel `p`, inspect its 8-connected neighbors `N_8(p)` (`m1 >= m2 >= ... >= m8` sorted luminances):
   - **Isolated 1 px Hot Pixel / Salt-and-Pepper:** `Y(p) > m1 + 3.5 * sigma_n` AND `m1 - m4 < 1.5 * sigma_n` (a single 1-pixel spike with flat surrounding ring) → replace `Y(p)` with `m1` (or median) before NLM!
   - **Real Star PSF (2–4 px Gaussian peak):** `Y(p) > 0.35` AND `m1 > 0.55 * Y(p)` AND `Y(p) - median(N_8) > 0.18` (bright center supported by bright adjacent PSF shoulders, unlike a 1 px hot pixel) → compute `starProtect ∈ [0, 1]`, attenuating NLM blend strength `alpha *= (1 - 0.88 * starProtect)` so stars stay razor-sharp!

2. **Rust Full-Res `rayon` Exact 3×3 Patch NLM (`O(N)` per Search Offset!):**
   - Naive 3×3 patch NLM over a `7×7` search window (`49` offsets × `9` patch taps = `441` ops/px) is too slow on 24MP.
   - **Key Algorithmic Trick (Darbon / Integral Separable Patch SSD):** Invert the loop order!
     - Maintain two flat `Vec<f32>` buffers: `accum_y` and `accum_w` (`W × H`, 96 MB each at 24MP — or strip-tiled in `256`-row bands using only **< 12 MB RAM**!).
     - For each search offset `(dx, dy)` in a 24-offset symmetric ring (radii `1..4`, skipping `(0,0)`):
       1. Compute pixelwise squared diff `D(x,y) = (Y(x,y) - Y(x+dx, y+dy))^2` in parallel (`rayon`).
       2. Run a **separable 3-tap horizontal + 3-tap vertical box sum** on `D` → yields exact 3×3 patch SSD `P(x,y)` in only **4 adds/px** (independent of patch size!).
       3. Accumulate `w = exp(-max(0, P(x,y) - 2·σ²) / h²)` into `accum_y` and `accum_w` (notice the `-2·σ²` unbiased noise-variance subtraction — classic Buades NLM!).
     - **Performance Budget:** 24 offsets × ~10 FLOPs/px on 24MP across 8 `rayon` cores = **`~180–280 ms`** at full 24MP export (5× faster than naive patch NLM, vastly cleaner than bilateral!).

3. **WebGL2 Real-Time 60 FPS Preview Approximation (`spatialDisplayPass.frag.ts`, guarded by `#ifdef ENABLE_NIGHT_NR`):**
   - Full 24-offset separable NLM is multi-pass; for interactive 60 fps Develop preview at `≤ 1600 px`, use an **8-offset Star-Pattern 5-tap Cross-Patch NLM** (evaluating the 5-tap cross patch `[0, ±x, ±y]` at 8 radial offsets at radius `1.5 px` and `3.5 px` with `h = 0.04 + 0.16 * lumStrength * (1 + 0.6 * nightBoost)`), gated by the **Star PSF Guard** (`starProtect`).
   - Total texture taps: `8 × 5 = 40` cached L1-coherent fetches (only compiled when `noiseReduction.luminance > 0` via `#ifdef ENABLE_NIGHT_NR`!). Runs in **`< 1.8 ms`** at `1600×1066` on integrated GPUs.

4. **3-Scale Luminance-Guided YCbCr Chroma Pyramid (Eliminates Purple/Green Night Blotches):**
   - At scales `s ∈ {1, 2, 4}` (radii `2 px, 6 px, 14 px` resolution-normalized to `max(W, H)`), filter `Cb, Cr` using **luminance-edge-stopping weights**:
     $$w(p, q) = \exp\!\left(-\frac{(Y(p) - Y(q))^2}{2\sigma_Y^2}\right) \cdot \exp\!\left(-\frac{\Delta Cb^2 + \Delta Cr^2}{2\sigma_C^2}\right)$$
     where `σ_Y = 0.06` prevents color bleeding across sharp luminance edges (e.g., red neon sign against black sky), while `σ_C = 0.08 + 0.25 * colorStrength` smoothly erases wide purple/green shadow chroma clouds!
   - Weight multi-scale chroma smoothing **stronger in dark shadows** (`shadowBoost = 1 + 0.8 * smoothstep(0.35, 0.05, Y)`), where Canon APS-C chroma blotches live.

---

### 2.3 Filmic Highlight Roll-Off & Extended HDR Headroom (`ARCH-021`)

#### Honest Critique of Current Stage B (`src/engine/pipeline/basic.ts:82-148`)
Inspecting `basic.ts` reveals why high-contrast / backlit photos clip harshly today:
- **Line 89 (WB):** `r = clamp01(r * rWb)` — immediately throws away highlight headroom above `1.0`!
- **Line 94 (Exposure):** `r = clamp01(r * expGain)` — clips bright channels independently BEFORE Highlights recovery even runs (so `Exposure = +1.5, Highlights = -100` CANNOT recover clipped skies — it just turns clipped `1.0` white into flat `0.72` gray!).
- **Line 100 (Contrast):** `r = clamp01((r - 0.5) * slope + 0.5)` — hard linear cliff at `0` and `1`.
- **Lines 123-135 (Highlights/Shadows):** Additive `r + delta` lifts pure blacks (`0.0`) into milky gray (`0.15`) and pulls clipped whites (`1.0`) into muddy gray (`0.75`) instead of smoothly compressing the upper/lower dynamic range.

#### Exact Mathematical Design — Extended-Range Filmic Tone Pipeline
1. **Unclamped Floating-Point Working Range through Stage B:**
   - **WebGL2:** Request `EXT_color_buffer_float` (supported on 99%+ of WebGL2 desktops) and allocate Pass 1 FBO (`fboTex`) as **`gl.RGBA16F`** (gracefully falling back to `RGBA8` only on headless SwiftShader without float FBO support).
   - **Rust & TS:** Keep `[f32; 3]` unclamped (`>= 0.0`, allowing HDR headroom up to `8.0`) across **White Balance → Exposure → Highlights/Shadows/Whites/Blacks → Contrast**, applying the **Filmic Shoulder Roll-Off** right before leaving Stage B!
2. **Multiplicative / Power-Curve Shadow & Highlight Recovery (No Muddy Grays!):**
   - Compute smooth luminance `L = max(1e-5, dot(rgb, Rec709))` and channel ratio `chroma = rgb / L`.
   - **Highlights (`h = highlights / 100`):** Operate in extended range `[0.45, ∞)` using a smooth highlight weight `wH = smoothstep(0.38, 1.15, L)`. Apply multiplicative compression:
     $$L' = L \cdot 2^{h \cdot 0.85 \cdot w_H}$$
     Because it scales `L` multiplicatively, `Highlights = -80` brings overexposed `L = 1.8` sky clouds cleanly down into `L' = 0.85` WITH full cloud gradient detail intact (instead of a flat gray slab!).
   - **Shadows (`s = shadows / 100`):** Apply log-shoulder lift `L' = L * 2^(s * 1.15 * w_S)` where `w_S = (1 - smoothstep(0.0, 0.52, L)) * smoothstep(0.0, 0.015, L)` — note the `smoothstep(0.0, 0.015, L)` **black-point anchor** that keeps true blacks rich and prevents milky shadow washout!
3. **Filmic Shoulder Roll-Off with Chromatic Convergence (No Salmon/Yellow Clipped Skies!):**
   - For any pixel exceeding knee `k = 0.78`, apply a **$C^1$-continuous hyperbolic shoulder** mapping `[k, ∞) → [k, 1.0)`:
     $$f(x) = \begin{cases} x & x \le k \\ k + (1 - k) \cdot \dfrac{x - k}{(x - k) + (1 - k)} & x > k \end{cases}$$
   - Notice `f(k) = k` and `f'(k) = 1.0` — **zero kink, zero midtone shift** (preserves 100% of existing midtone parity!), while smoothly rolling off `[0.78, 6.0]` into `[0.78, 0.96]`.
   - **Chromatic Convergence (AgX/Filmic Path-to-White):** Before applying `f(x)` per channel, gently desaturate super-bright channels toward luminance `L`:
     $$\text{desat} = \text{clamp}\!\left(\frac{\max(r, g, b) - 0.82}{1.8}, \; 0, \; 0.85\right), \qquad \text{rgb}_{\text{conv}} = \text{mix}(\text{rgb}, \; \text{vec3}(L), \; \text{desat}^2)$$
     When a sunset or sun-lit cloud approaches clipping, saturated orange/blue smoothly converges toward creamy white just like film emulsion — completely eliminating digital yellow/cyan hue skew!
4. **Backward Compatibility Guardrail:**
   - Gate behind a versioned `EditSettings.processVersion?: 1 | 2` (default `2` for new/v0.11+ imports, `1` optional legacy fallback for S1–S8 golden vectors if needed — or upgrade golden vectors cleanly in D1 with a dedicated `processVersion: 1` compatibility test!).

---

### 2.4 Canon EOS R50 RAW Color Science & Native Super Resolution (`ARCH-020` & `ARCH-023`)

#### Honest Critique of `src-tauri/src/raw.rs`
Inspecting `src-tauri/src/raw.rs:68-182`:
1. **Zero Color Matrix:** `demosaic_bayer_bilinear` writes normalized sensor `rgb_lin` straight into `linear_to_srgb()` (`:174-176`). Sensor RGB primaries are NOT sRGB! Without a calibrated `cam_to_xyz` → `xyz_to_srgb` matrix, Canon reds look orange-brown, foliage looks neon-yellow, and skin tones look olive-green.
2. **Pink/Magenta Blown Highlights:** When a sensor photosite hits `whitelevel`, Green saturates first (highest QE). Multiplying `norm[idx] = ((raw - bl) / span * wb).clamp(0.0, 1.0)` clamps Green at `1.0` while Red (`wb_R ≈ 2.1`) and Blue (`wb_B ≈ 1.6`) are boosted to `1.0` BEFORE green saturates or after → clipped sky turns **vivid magenta**!
3. **3×3 Bilinear Zipper Artifacts + Single-Threaded Loop (`:130-180`):** Simple 4-neighbor averaging blurs fine diagonals and creates colored zipper edges on high-contrast lines; single-threaded nested `put_pixel` takes `1.5–3.0 s` on a 24MP EOS R50 frame.

#### Exact Mathematical Design — Pro RAW Pipeline (`src-tauri/src/raw/`)

1. **Pre-WB Channel-Ratio Highlight Magenta Recovery:**
   - Track per-channel clip threshold in raw camera space: `clip_thresh = 0.985` (normalized `(raw - bl) / (wl - bl)` BEFORE WB multiplication!).
   - After demosaicing in unclipped camera linear space (before WB clamp), apply `wb = [wb_r / wb_g, 1.0, wb_b / wb_g]` (keeping values `> 1.0`!).
   - Compute `wb_ceiling = min(wb_r, wb_g, wb_b)` (normally `1.0` for Green). Any pixel where `max(r_cam, g_cam, b_cam) > 0.985`:
     - Count unclipped channels.
     - **Case A (All 3 clipped):** Clamp cleanly to neutral white `(wb_ceiling, wb_ceiling, wb_ceiling)`.
     - **Case B (1 or 2 channels clipped, e.g., Green clipped on bright sky):** Reconstruct missing luminance headroom from unclipped channels, then smoothly blend chromaticity toward neutral white as `clipRatio = (max_raw - 0.96) / 0.04` approaches `1.0`:
       $$\text{rgb}_{\text{rec}} = \text{mix}\!\left(\text{rgb}_{\text{wb}}, \; \text{vec3}\!\left(\max(r_{\text{wb}}, g_{\text{wb}}, b_{\text{wb}})\right), \; \text{smoothstep}(0.95, 1.0, \text{max\_raw})^2\right)$$
     - Result: **100% magenta-free blown highlights** with natural smooth transition into sky/sun!

2. **5×5 Malvar–He–Cutler (MHC) Gradient-Corrected `rayon` Demosaicing:**
   - Replace 3×3 bilinear with the classic **Malvar–He–Cutler (2004) 5×5 linear filter bank** (8-tap / 9-tap integer-ratio kernels with denominator `8` or `16`):
     - **Green at Red/Blue site:** `G = (4·C + 2·(N+S+E+W) - (N2+S2+E2+W2)) / 8` (adds a `0.5 × Laplacian` of the known channel to preserve sharp luminance edges without zippering!).
     - **Red at Green (in Red row):** `R = (5·C + 4·(E+W) - (NW+NE+SW+SE) - (E2+W2) + 0.5·(N2+S2)) / 8`.
     - **Red at Blue site (diagonal):** `R = (6·C + 2·(NW+NE+SW+SE) - 1.5·(N2+S2+E2+W2)) / 8`.
   - Parallelize row-chunks via `rayon::par_chunks_mut` writing directly to a flat `Vec<u8>` buffer (zero `put_pixel` bounds overhead) + **4096-entry precomputed `linear_to_srgb` LUT**.
   - **Performance Budget:** 24MP Canon EOS R50 (`6000×4000`) demosaic + highlight recovery + 3×3 color matrix + LUT in **`< 140 ms`** on 8 cores!

3. **Canon EOS R50 DNG `ColorMatrix2` (D65) + Bradford Chromatic Adaptation:**
   - Embed Adobe DNG / LibRaw calibrated **`XYZ_to_Cam` (`ColorMatrix2`, D65)** for Canon EOS R50 (`[ 0.9429, -0.3554, -0.0685; -0.4596, 1.2499, 0.2323; -0.0882, 0.1932, 0.6295 ]` — verified against Adobe DNG Converter / `rawler` camera DB during D1 implementation, plus dynamic lookup from `rawler`'s built-in `RawImage::xyz_to_cam` for all other cameras!).
   - Invert `XYZ_to_Cam` → `Cam_to_XYZ_D50`, multiply by Bradford `D50 → D65` matrix and `XYZ_D65 → Linear_sRGB`, then **row-normalize** so neutral camera white `(1, 1, 1)` maps to exact sRGB `(1, 1, 1)` (preserving WB neutrality!).
   - Feed `16-bit` (or `f32`) linear sRGB into DarkKnight's Rust export pipeline so exported Canon `.CR3` files undergo **zero 8-bit quantization** until final JPEG/TIFF encode!

4. **Super Resolution Deepening (Dual-Tier: Structure-Tensor Edge-IBP + Native Tiled `ort`):**
   - **Tier 1 (Zero-Download Instant Native Rust):** Upgrade Sprint 10's isotropic bicubic + Sobel IBP to **Structure-Tensor Anisotropic Edge-Directed Interpolation** (compute local `2×2` structure tensor `J = [Ix², IxIy; IxIy, Iy²]` → extract dominant tangent direction `θ` and coherence `C = (λ1 - λ2)/(λ1 + λ2)` → sharpen strictly perpendicular to edges while smoothing along edges → eliminates staircasing/jaggies on diagonal architecture & eyelashes!).
   - **Tier 2 (Pro AI 2×/4× via Optional `ort` ONNX Runtime Crate):** Add tiled `256×256` inference with **`32 px` cosine-feathered overlap halo** (zero tile seams, bounded `< 350 MB` RAM even on 24MP → 96MP!) supporting lightweight `Real-ESRGAN-x2plus` / `SwinIR` ONNX models (lazy-downloaded or bundled in AppData, DirectML GPU acceleration on Windows / CoreML on macOS, transparent fallback to Tier 1 if model absent).

---

## 3. UX Craft & Performance Sloppiness Audit

Every finding below was verified directly in `src/` with exact file paths and line numbers.

### 3.1 Zero HiDPI `devicePixelRatio` Handling (Blurry Canvases & Wrong 1:1 Zoom!)
- **Evidence:** A repository-wide grep for `devicePixelRatio` across `src/components/**` and `src/engine/**` returned **0 matches**.
- **Concrete Defects:**
  1. **`src/components/Histogram.tsx:88-89`:** Hardcodes `WIDTH = 256; HEIGHT = 108;` for both canvas backing store and CSS presentation. On standard Windows laptops (`150%` or `200%` display scaling) and Retina Macs, the histogram bars and gridlines look noticeably soft/blurry.
  2. **`src/components/DevelopView.tsx:215`:** Hardcodes `renderer.setImage(img, 1600, sourceHistogram)` regardless of `window.devicePixelRatio` or viewport size — on a 4K HiDPI monitor (`dpr = 2`), a `1200 CSS px` wide stage needs `2400 physical px` to render crisp 1:1 sharpness!
  3. **Zoom `1:1` Accuracy:** Setting CSS width to `dims.width` at `zoomLevel = 1` on a `200%` display magnifies each image pixel to `2×2` physical pixels (`200%` actual zoom, soft!). True darkroom `1:1` must divide CSS size by `window.devicePixelRatio` (with optional full-res preview texture swap up to `2560` / `3200 px` when zoomed in!).
  4. **`ToneCurvePanel.tsx` / `ColorGradingPanel.tsx`:** Verify SVG/Canvas crispness on HiDPI (`1px` strokes aligned to half-pixel coordinates).

### 3.2 Cramped `1024×680` Layout & Severe `DevelopToolbar` Overflow
- **Evidence:**
  - `src-tauri/tauri.conf.json:19-20`: `"minWidth": 1024, "minHeight": 680`.
  - `src/styles/layout.css:123-136`: Fixed non-collapsible `.side-panel-left { width: 220px }` + `.develop-right-panel { width: 300px }` = **520 px** consumed, leaving only **504 px** for `.develop-stage` (and **252 px per pane** in Split / Reference View!).
  - `src/styles/develop.css:87-96`: `.stage-bottom-toolbar` has `height: 38px; display: flex; padding: 0 14px; gap: 10px;` with **NO `overflow-x: auto`, NO `flex-wrap`, and NO compact icon-only breakpoint**!
  - `src/components/DevelopToolbar.tsx:53-231`: Packs **12 interactive controls + filename/dims/GPU pill** (`WB (W)`, `Crop (R)`, `Heal (Q)`, `Masks (M)`, `Overlay (O)`, `Before / After (\)`, `Split (Y)`, `Ref (Shift+R)`, `1:1`, `Zoom select`, `Reset`, `Export...`, readout) totaling **> 980 px wide** into a **504 px** container! At `1024×680` (or even `1280×720`), the right-hand controls (`Zoom`, `Reset`, `Export...`, `WebGL2 GPU` readout) clip off-screen!
- **Fix Design:**
  1. Add darkroom-style **collapsible sidebars** (`F7` Left Panel, `F8` Right Panel, `Tab` toggle both panels, `Shift+Tab` lights-out solo stage) with subtle edge toggle chevrons.
  2. Refactor `.stage-bottom-toolbar` with **container queries (`@container`)** or responsive breakpoints: collapse text labels to icon+tooltip below `880 px` stage width, hide non-essential filename readout below `760 px`, and ensure zero clipping at `1024×680`.

### 3.3 Monolithic `useDarkKnight()` Subscription Leak in `DevelopPanel.tsx`
- **Evidence:** `src/components/DevelopPanel.tsx:79` still calls `useDarkKnight()` (the legacy combined facade) AND reads `histogram` (`:37`) even though `Histogram.tsx:99` reads from the isolated external `useHistogramData()` channel!
- **Impact:** Every unrelated catalog selection, filmstrip update, or modal state change triggers a full reconciliation of all 10 Develop sub-panels (`Basic`, `ToneCurve`, `HSL`, `Grading`, `Masks`, `Lens`, `Spots`, `Calibration`, `NR`).
- **Fix:** Migrate `DevelopPanel.tsx` to granular slice hooks (`useDevelop`, `useViewport`, `useUi`) and drop the redundant `histogram` prop from `DevelopPanel`.

### 3.4 Tactile Darkroom Slider & Panel Craft Gaps
- **Evidence:** `src/components/DevelopPanel.tsx:123-178` & `src/styles/controls.css:108-161`:
  1. **No click-to-type numeric entry:** Photographers frequently want exact values (`+0.50 EV`, `5500K`, `-25`). Clicking `.slider-value` (`DevelopPanel.tsx:141`) does nothing except double-click reset — clicking once should turn it into an inline `<input>` (Enter commits, Esc cancels).
  2. **No `Shift`-drag fine precision:** Dragging `Exposure` (`-5..+5`, step `0.05`) on a `240 px` slider moves `0.04 EV/px` — holding `Shift` should drop sensitivity to `0.1×` (`0.01 EV` micro-precision) and `Arrow` / `Shift+Arrow` should step fine/coarse consistently.
  3. **No origin-fill track bar:** Sliders render a flat `#3a3a3a` track with only a 1 px center tick (`slider-center-tick`). Rendering a subtle `--accent` fill segment from the origin (`0` for bipolar, `min` for unipolar) to the thumb gives instant visual scanability of which sliders are active!
  4. **No per-panel A/B Bypass Toggle:** Professional darkroom editors give every Develop section (Tone Curve, HSL, Color Grading, Detail/NR, Effects, Lens, Calibration) a tiny power/eye switch so photographers can toggle just that module on/off to judge its impact.

### 3.5 Accessibility & Keyboard Focus Sloppiness
- **Evidence:** Direct grep found **10 bare `outline: none` declarations** (`src/styles/controls.css:115,171,421`, `cropZoom.css:221,266`, `develop.css:453`, `library.css:174,277`, `libraryStudio.css:52`, `denoiseExportPresets.css:110`), while only **3 selectors** in the entire stylesheet codebase define `:focus-visible`!
- **Fix:** Remove bare `outline: none` in favor of a unified token-based focus ring:
  ```css
  :is(button, input, select, [tabindex]):focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  ```

### 3.6 Develop Startup Latency (`ARCH-019`) & Photo-Switch Fluidity
1. **WebGL2 Shader Compile Stall (`3,116 ms` → `< 850 ms` S10 → `< 250 ms` D1):**
   - **Root cause:** `colorPass.frag.ts` unconditionally compiles the 32-spot healing loop + full 10-band HSL + 3-way grading, and `spatialDisplayPass.frag.ts` compiles the 8-mask loop + bilateral NR + grain + vignette on Develop mount. On ANGLE/D3D11 (Windows), unrolling 32-spot & 8-mask loops stalls FXC/DXC shader compilation for `> 3 seconds`.
   - **Solution:**
     - **Phase 1 (Sprint 10, `ARCH-019`):** `#ifdef ENABLE_SPOTS` specialization in `colorPass.frag.ts` — compile fast base variant on mount (`spots.length === 0`), lazily compile spot-enabled program only when the user opens Spot Tool or loads a photo with spots.
     - **Phase 2 (Deepening D1):** Extend `#ifdef` specialization to `spatialDisplayPass.frag.ts` (`#ifdef ENABLE_MASKS`, `#ifdef ENABLE_NIGHT_NR`) + **idle `requestIdleCallback` shader warm-up** while the user is in Library Grid (pre-compiling base programs on an offscreen/shared context or immediately after first paint so switching to Develop feels **instant `< 250 ms`**!).
2. **Zero Adjacent-Photo Prefetch (`DevelopView.tsx:211-215`):**
   - Currently `loadCachedPreviewImage(preview.dataUrl)` is only called AFTER `selectedPhoto` changes, causing a visible `60–250 ms` pause when tapping `ArrowRight` during culling.
   - **Solution:** After the current photo finishes rendering (`imageReady === true`), use `requestIdleCallback` (with cancellation on fast nav) to prefetch `filteredPhotos[idx + 1]` and `filteredPhotos[idx - 1]` into `MediaCache` + `previewImageCache` (bounded by existing 8-slot LRU). Rapid arrow-key culling becomes **0 ms instant**!

---

## 4. Deepening Execution Roadmap (`ARCH-019` – `ARCH-024`)

```mermaid
flowchart LR
  S10["Sprint 10 (v0.10.0)<br/>ARCH-019 Phase 1<br/>#ifdef ENABLE_SPOTS<br/>(< 850 ms startup)"]
  D1["Deepening D1 (v0.11.0)<br/>ARCH-019 Phase 2 +<br/>ARCH-020 (RAW Color Science) +<br/>ARCH-021 (Filmic HDR Roll-Off)"]
  D2["Deepening D2 (v0.12.0)<br/>ARCH-022 (Scene Auto v2) +<br/>ARCH-023 (Patch NLM Night NR<br/>& Tiled ONNX SuperRes)"]
  D3["Deepening D3 (v0.13.0)<br/>ARCH-024 (UX Craft, HiDPI,<br/>1024x680 & Focus Rings)"]
  S10 --> D1 --> D2 --> D3
```

### Quantitative Quality & Performance Budgets (Hard CI / Bench Gates)

| Metric | Current Baseline | Target Gate | Enforced In |
| :--- | :---: | :---: | :--- |
| Develop first-frame time (no spots/masks) | `3,116 ms` | **`< 850 ms` (S10) / `< 250 ms` (D1)** | `tests/perf/` + Playwright timing |
| Next-photo switch latency (cached `±1` prefetch) | `80–240 ms` | **`< 35 ms` (≤ 2 frames)** | `DevelopView` perf test |
| 24MP Canon EOS R50 `.CR3` demosaic + ColorMatrix + Highlight Recovery | ~`1,800 ms` (bilinear, no matrix) | **`< 180 ms`** (`rayon` 5×5 MHC + LUT) | `src-tauri` `perf_benchmarks.rs` |
| 24MP Rust Full-Res 3×3 Patch NLM + 3-Scale Chroma NR | N/A (5-tap bilateral) | **`< 450 ms`** (`rayon` strip-tiled, `< 150 MB` peak) | `src-tauri` `perf_benchmarks.rs` |
| WebGL2 Preview Frame Time with Night NR active (`1600 px`) | `~1.2 ms` (5-tap) | **`< 3.5 ms` (`≥ 60 fps`)** | WebGL2 perf bench |
| Golden Parity Vectors (TS ↔ Rust ↔ WebGL2) | `54` | **`≥ 70`** (incl. Filmic Roll-Off, Patch NLM, Auto v2, EOS R50 Matrix) | Vitest + `cargo test` |
| `1024×680` Horizontal Overflow / Clipped Toolbar Controls | **Fails** (~480 px overflow) | **`0 px` overflow, 100% buttons reachable** | Playwright `1024×680` viewport check |
| HiDPI Canvas Backing Store (`dpr = 2`) | `1×` (blurry) | **`2×` physical backing store** (`Histogram`, `DevelopView`) | Vitest + Playwright DPR check |
| Bare `outline: none` without `:focus-visible` | `10` violations | **`0` violations** | CSS lint / audit check |
