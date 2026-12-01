# Deepening Sprint D2 Specification (`v0.12.0`) — Canon EOS R50 RAW Color Science, Extended HDR Filmic Roll-Off & Structure-Tensor Super Resolution

**Sprint Type:** **Full-Time Feature Deepening & Image Quality Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Spec Ready — Runs Immediately After Deepening Sprint D1 (`v0.11.0`)  
**Architect Tasks Closed:** `ARCH-020` (Canon EOS R50 RAW Color Science & 5×5 MHC Demosaic), `ARCH-021` (`RGBA16F` Extended HDR Headroom & $C^1$ Filmic Highlight Roll-Off), `ARCH-023` (Super Resolution Structure-Tensor & Tiled ONNX Readiness)  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Quality & Full Regression Gate  
**Quality Gate:** Quantitative Image Quality Suites (`tests/quality/superResQuality.test.ts` + `parity.test.ts` + Rust IQ/perf benchmarks) + Playwright E2E (`AC-D2.1` through `AC-D2.8`) *(100% zero-regression across Sprint 1–10 & D1)*

---

## 1. Sprint Goal & Photographic Standard

Deepening Sprint D2 (`v0.12.0`) upgrades the **core optical & colorimetric foundation** of DarkKnight so Canon EOS R50 `.CR3` RAW files, high-contrast backlit scenes, and `2×`/`4×` upscaled prints look unmistakably photographic rather than digital:

1. **True Canon EOS R50 RAW Color Science (`ARCH-020`)**: Replace naive 3×3 bilinear sensor-to-sRGB demosaicing with **`rayon`-parallel 5×5 Malvar–He–Cutler (MHC)** gradient-corrected Bayer demosaicing, **Pre-WB Channel-Ratio Highlight Magenta Recovery** (100% magenta-free blown skies), calibrated **Canon EOS R50 DNG `ColorMatrix2` (D65) + Bradford chromatic adaptation** (true Canon reds & natural skin tones), and a 4096-entry sRGB LUT—completing full 24MP decode in **`< 180 ms`**.
2. **Extended-Headroom `RGBA16F` HDR Pipeline & $C^1$ Filmic Highlight Roll-Off (`ARCH-021`)**: Upgrade WebGL2 Pass 1 → Pass 2 FBO from `RGBA8` to **`gl.RGBA16F`** (graceful `RGBA8` fallback when float FBOs are unsupported) and keep Rust/TS Stage B unclamped (`>= 0.0`, HDR headroom up to `8.0`) through White Balance → Exposure → Highlights/Shadows → Contrast. Pulling `Highlights -80` after `+2.0 EV` Exposure now recovers real cloud gradients instead of flat gray, shadows stay black-anchored, and bright colors converge smoothly toward creamy filmic white via a **$C^1$-continuous hyperbolic shoulder**.
3. **Structure-Tensor Anisotropic Super Resolution & Tiled ONNX Readiness (`ARCH-023`)**: Upgrade `2×`/`4×` Super Resolution from isotropic bicubic + Sobel to **Structure-Tensor Anisotropic Edge-Directed Interpolation** (smoothing strictly along edges to eliminate diagonal jaggies while halo-clamped sharpening perpendicular to edges) + 2-iteration Back-Projection (IBP) + seam-free **`256×256` cosine-feathered `32 px` overlap tiling** ready for native `ort` ONNX Real-ESRGAN / SwinIR models, verified by quantitative PSNR, SSIM, edge-sharpness, and zero-ringing tests.

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d2-rust-r50-raw-hdr` | **Rust Dev** | `ARCH-020`, `ARCH-021` *(Rust)*, `ARCH-023` *(Rust SuperRes)* | `src-tauri/Cargo.toml` *(version `0.12.0`, optional `ai-superres` Cargo feature stub)*<br>`src-tauri/tauri.conf.json` *(version `0.12.0`)*<br>`src-tauri/src/models/edits.rs` *(add `#[serde(default = "default_process_version_v2")] pub process_version: u8`)*<br>`src-tauri/src/raw/{mod.rs, demosaic.rs, color_matrix.rs, highlight_recovery.rs}` *(replaces `src-tauri/src/raw.rs`, each `< 350 LOC`)*<br>`src-tauri/src/imaging/{color_math.rs, pipeline.rs, super_res.rs}` *(unclamped `f32` HDR Stage B + $C^1$ filmic shoulder + Structure-Tensor Anisotropic IBP + `256×256`/`32px` cosine tile runner)*<br>`src-tauri/tests/{backend_integration_tests.rs, parity_tests.rs, perf_benchmarks.rs}` |
| **Branch B**<br>`deep/d2-webgl-hdr-filmic` | **Frontend Dev 1** | `ARCH-021` *(WebGL2 + TS + Golden Parity)* | `package.json` *(version `0.12.0`)*<br>`src/types/{edits.ts, editSchema.ts, darkknight.ts}` *(add `processVersion?: 1 \| 2` default `2`, `HdrFboMode = "rgba16f" \| "rgba8"`)*<br>`src/engine/shaders/{colorPass.frag.ts, spatialDisplayPass.frag.ts}` *(extended HDR Stage B + multiplicative Highlights/Shadows + black anchor + $C^1$ hyperbolic shoulder & chromatic convergence)*<br>`src/engine/webglRenderer.ts`, `src/engine/webglUniformBinders.ts` *(`EXT_color_buffer_float` / `EXT_color_buffer_half_float` feature-detected `gl.RGBA16F` Pass 1 FBO + `RGBA8` fallback)*<br>`src/engine/pipeline/{basic.ts, index.ts}` *(exact TS CPU parity for `processVersion === 2`, keeping `processVersion === 1` legacy compatibility)*<br>`src/components/DevelopView.tsx` *(expose `data-hdr-fbo="rgba16f" \| "rgba8"` on `develop-canvas`)*<br>`shared/pipeline_golden_vectors.json` *(add `>= 10` v2 HDR/Filmic golden vectors → `>= 64` total)*<br>`src/engine/__tests__/parity.test.ts` |
| **Branch C**<br>`deep/d2-superres-tensor-iq` | **Frontend Dev 2** | `ARCH-023` *(TS SuperRes + Quantitative IQ Suite)* | **Isolated SuperRes engine & Quality Suite — zero overlap with A or B!**<br>`src/engine/structureTensorSuperRes.ts` *(new — Structure-Tensor Anisotropic Edge-Directed `2×`/`4×` upscaler + halo-clamped IBP + `256×256` cosine-feathered `32px` overlap tile engine)*<br>`src/engine/superResEngine.ts` *(delegates to `structureTensorSuperRes.ts`, preserving 100% existing exports)*<br>`src/components/SuperResolutionModal.tsx` *(adds `"Structure-Tensor IBP (Tiled)"` engine indicator, keeping all Sprint 10 `data-testid`s intact)*<br>`tests/quality/superResQuality.test.ts` *(new — quantitative PSNR, SSIM, diagonal edge sharpness, zero-ringing overshoot & tile-seam continuity Vitest suite)* |

### Post-Merge Integration Checklist (Tiny ~5-Line Verification After Merging A + B + C)
1. Confirm `src-tauri/tests/parity_tests.rs` (Branch A) validates all `>= 64` golden vectors in `shared/pipeline_golden_vectors.json` (Branch B), including both `processVersion: 1` legacy vectors and `processVersion: 2` HDR/Filmic vectors within `<= 2/255`.
2. Confirm `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json` all report `"0.12.0"`.
3. Run `npx tsc --noEmit`, `npm test` (including `tests/quality/superResQuality.test.ts` and `parity.test.ts`), `npm run bench`, `npm run build`, and full Playwright E2E suite.

---

## 3. Exact Mathematical Specifications (Cross-Engine Parity)

### 3.1 Canon EOS R50 RAW Color Science & 5×5 MHC Demosaic (`ARCH-020` — Branch A)

#### A. 5×5 Malvar–He–Cutler (MHC) Gradient-Corrected Bayer Demosaicing (`raw/demosaic.rs`)
Operate on raw normalized sensor mosaic `M(x, y) = max(0.0, (raw(x,y) - blacklevel[c]) / max(whitelevel[c] - blacklevel[c], 1.0))` **without clamping above `1.0` yet** (retaining raw saturation flags `is_clipped = M(x,y) >= 0.985`). Parallelize rows via `rayon::par_chunks_mut` writing into a flat `Vec<[f32; 3]>` linear camera buffer:
- **Green at Red or Blue site `(C)`**:
  $$G = \frac{4 C + 2(N + S + E + W) - (N_2 + S_2 + E_2 + W_2)}{8}$$
- **Red at Green site in Red row (or Blue at Green in Blue row)**:
  $$R = \frac{5 C + 4(E + W) - (NW + NE + SW + SE) - (E_2 + W_2) + 0.5(N_2 + S_2)}{8}$$
- **Red at Green site in Blue row (or Blue at Green in Red row)** *(90° transpose of above)*:
  $$R = \frac{5 C + 4(N + S) - (NW + NE + SW + SE) - (N_2 + S_2) + 0.5(E_2 + W_2)}{8}$$
- **Red at Blue site (or Blue at Red site)**:
  $$R = \frac{6 C + 2(NW + NE + SW + SE) - 1.5(N_2 + S_2 + E_2 + W_2)}{8}$$
*(Border 2-pixel strip falls back cleanly to clamped-index symmetric mirroring so no out-of-bounds panics occur.)*

#### B. Pre-WB Channel-Ratio Highlight Magenta Recovery (`raw/highlight_recovery.rs`)
1. Track unclipped sensor peak `max_raw = max(r_cam, g_cam, b_cam)` BEFORE white balance multiplication.
2. Apply green-normalized camera WB multipliers `wb = [wb_r / wb_g, 1.0, wb_b / wb_g]` (keeping values unclamped `> 1.0`!). Let `wb_ceiling = min(wb_r, wb_g, wb_b)` (normally `1.0`).
3. For pixels with `max_raw > 0.95`:
   - If all 3 raw channels `>= 0.985` (**Case A**): output neutral `(wb_ceiling, wb_ceiling, wb_ceiling)`.
   - If 1 or 2 channels `>= 0.985` (**Case B — e.g., Green clips first on sunlit clouds**):
     - Compute smooth highlight convergence factor `t = smoothstep(0.95, 1.0, max_raw)`, `t2 = t * t`.
     - Reconstruct neutral target luminance `l_target = max(r_wb, max(g_wb, b_wb))` (capped at `max(wb_r, wb_b)`).
     - Blend chromaticity smoothly toward neutral white:
       $$\text{rgb}_{\text{rec}} = \text{mix}\!\left(\text{rgb}_{\text{wb}}, \; (l_{\text{target}}, l_{\text{target}}, l_{\text{target}}), \; t^2\right)$$
   - Guarantees **0 magenta/pink highlight skew** (`|R - G| <= 2/255` and `|B - G| <= 2/255` on G-clipped sky!).

#### C. Canon EOS R50 DNG `ColorMatrix2` (D65) + Bradford Adaptation (`raw/color_matrix.rs`)
1. Canonical **Canon EOS R50 `XYZ_D50 → Cam` (`ColorMatrix2`)**:
   $$M_{\text{XYZ}\to\text{Cam}}^{\text{R50}} = \begin{bmatrix} 0.9429 & -0.3554 & -0.0685 \\ -0.4596 & 1.2499 & 0.2323 \\ -0.0882 & 0.1932 & 0.6295 \end{bmatrix}$$
   *(Matched automatically when camera model contains `"EOS R50"`; for all other camera bodies, uses `rawler`'s embedded `RawImage::xyz_to_cam` matrix with sRGB identity fallback if unavailable.)*
2. Compute `Cam → Linear sRGB`:
   - Invert `M_XYZ_to_Cam` → `M_Cam_to_XYZ_D50`.
   - Apply standard **Bradford `D50 → D65`** chromatic adaptation matrix `M_Bradford_D50_D65` and standard IEC 61966-2-1 **`XYZ_D65 → Linear_sRGB`** matrix:
     `M_raw = M_XYZ65_to_sRGB * M_Bradford_D50_D65 * M_Cam_to_XYZ_D50`.
   - **Row-normalize `M_raw`** (divide row `i` by `sum(M_raw[i])`) so neutral white-balanced camera gray `(1.0, 1.0, 1.0)` maps strictly to linear sRGB `(1.0, 1.0, 1.0)` within **`<= 1e-4`**!
3. Feed linear `f32` sRGB directly into the export pipeline (or convert via **4096-entry precomputed `linear_to_srgb` LUT** for 8-bit cached Develop previews — 24MP total decode budget **`< 180 ms`** on 8 cores!).

---

### 3.2 Extended-Headroom HDR (`RGBA16F`) & $C^1$ Filmic Highlight Roll-Off (`ARCH-021` — Branches A & B)

#### A. WebGL2 `RGBA16F` Pass 1 FBO with Graceful Fallback (`webglRenderer.ts`)
- On WebGL2 init, probe `gl.getExtension("EXT_color_buffer_float")` (and fallback probe `EXT_color_buffer_half_float`).
- If float FBO rendering is supported AND `gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE`, allocate Pass 1 FBO texture as `gl.RGBA16F` (`gl.RGBA`, `gl.HALF_FLOAT`) and report `hdrFboMode = "rgba16f"`.
- Otherwise seamlessly fall back to `gl.RGBA8` (`gl.UNSIGNED_BYTE`) and report `hdrFboMode = "rgba8"` (with `data-hdr-fbo="rgba16f" | "rgba8"` exposed on `develop-canvas`).
- **Crucial Consistency Rule:** Even when Pass 1 FBO falls back to `RGBA8` on headless software renderers, **all Stage B math (WB → Exposure → Highlights/Shadows/Whites/Blacks → Contrast → $C^1$ Filmic Shoulder)** executes in unclamped floating-point `vec3` registers *inside Pass 1* BEFORE writing to the FBO, so **+2.0 EV Exposure + -80 Highlights recovers full highlight headroom identically on BOTH `RGBA16F` and `RGBA8`!** Using `RGBA16F` further preserves extended headroom into Pass 2 spatial ops (Clarity/Sharpness/Masking).

#### B. Stage B Extended-Range Filmic Tone Pipeline (`processVersion === 2`, Default for New/v0.12+ Edits)
Keep `r, g, b >= 0.0` **unclamped above `1.0`** (working ceiling `8.0`) through steps 1–4:
1. **White Balance (`temperature`, `tint`)**: Multiply channels by `(rWb, gWb, bWb)`, clamp lower bound `max(0.0, c)` ONLY (do NOT clamp upper bound at `1.0`!).
2. **Exposure (`exposure ∈ [-5, 5]`)**: Multiply by `expGain = pow(2.0, exposure / 2.2)` (skip if `exposure == 0.0`), lower-clamp `max(0.0, c)` ONLY.
3. **Multiplicative Highlights & Black-Anchored Shadows (`highlights`, `shadows`, `whites`, `blacks`)**:
   - Compute Rec.709 luminance `L = max(1e-5, 0.2126*r + 0.7152*g + 0.0722*b)`.
   - **Highlights (`h = highlights / 100.0`)**:
     `wH = smoothstep(0.38, 1.15, L)`
     `gainH = pow(2.0, h * 0.85 * wH)`
   - **Shadows (`s = shadows / 100.0`)**:
     `wS = (1.0 - smoothstep(0.0, 0.52, L)) * smoothstep(0.0, 0.015, L)` *(black-point anchor keeps `L = 0` rich black!)*
     `gainS = pow(2.0, s * 1.15 * wS)`
   - Scale RGB preserving chromatic ratios: `rgb *= (gainH * gainS)`.
   - **Whites & Blacks (`whites`, `blacks`)**:
     Recompute `L2 = max(1e-5, dot(rgb, Rec709))`; apply smooth upper/lower gain:
     `whiteMask = smoothstep(0.50, 1.20, L2)`, `blackMask = pow(clamp(1.0 - L2 * 2.0, 0.0, 1.0), 2.0)`
     `rgb = max(vec3(0.0), rgb * pow(2.0, (whites / 100.0) * 0.55 * whiteMask) + vec3((blacks / 100.0) * 0.22 * blackMask))`.
4. **Contrast (`contrast ∈ [-100, 100]`)**:
   - Pivot around `0.5` preserving extended highlights smoothly: `slope = 1.0 + (contrast / 100.0) * 0.5`, `rgb = max(vec3(0.0), (rgb - 0.5) * slope + 0.5)`.
5. **$C^1$-Continuous Hyperbolic Filmic Shoulder + Chromatic Convergence**:
   - Compute `L3 = 0.2126*r + 0.7152*g + 0.0722*b`, `peak = max(r, max(g, b))`.
   - **Chromatic Convergence toward White** (eliminates digital yellow/salmon sky clipping):
     `desat = clamp((peak - 0.82) / 1.8, 0.0, 0.85)`
     `rgb = mix(rgb, vec3(L3), desat * desat)`
   - **$C^1$ Hyperbolic Shoulder (knee `k = 0.78`)**:
     For each channel `x` in `r, g, b`:
     $$f(x) = \begin{cases} x & x \le 0.78 \\ 0.78 + 0.22 \cdot \dfrac{x - 0.78}{(x - 0.78) + 0.22} & x > 0.78 \end{cases}$$
     *(Exact `f(0.78) = 0.78` and `f'(0.78) = 1.0` — zero kink, zero midtone shift, smoothly compresses `[0.78, 8.0] → [0.78, 0.993]`!)*
6. Continue into Vibrance → Saturation → Calibration → Tone Curves → HSL as before.
7. **Legacy Guard (`processVersion === 1`)**: Preserve existing Sprint 1–10 Stage B path when `edits.processVersion === 1` so all 54 v1 golden vectors remain 100% reproducible, while new edits default to `processVersion = 2`!

---

### 3.3 Structure-Tensor Anisotropic Edge-Directed Super Resolution (`ARCH-023` — Branches A & C)

#### A. Local 2×2 Structure Tensor & Anisotropic Direction Extraction
On the Catmull-Rom upsampled `(scale*W × scale*H)` luminance plane `Y`:
1. Compute 3×3 Scharr gradients `(Ix, Iy)` for each pixel (superior rotational symmetry vs Sobel on 30°/45° diagonals!):
   `Scharr_x = [[-3, 0, 3], [-10, 0, 10], [-3, 0, 3]] / 32`, `Scharr_y = Scharr_x^T`.
2. Smooth structure-tensor components with a 3×3 Gaussian `[1, 2, 1; 2, 4, 2; 1, 2, 1] / 16`:
   `Jxx = G * (Ix²)`, `Jxy = G * (Ix·Iy)`, `Jyy = G * (Iy²)`.
3. Eigenvalues & coherence:
   `trace = Jxx + Jyy`, `diff = Jxx - Jyy`, `disc = sqrt(diff² + 4·Jxy²)`
   `λ1 = 0.5 * (trace + disc)`, `λ2 = 0.5 * (trace - disc)`
   `coherence C = (λ1 - λ2) / (λ1 + λ2 + 1e-6) ∈ [0, 1]`
   Edge-normal angle `φ = 0.5 * atan2(2·Jxy, diff)`:
   - Edge **normal** unit vector `n = (cos φ, sin φ)` (across the edge)
   - Edge **tangent** unit vector `t = (-sin φ, cos φ)` (along the edge)

#### B. Anisotropic Anti-Aliasing + Halo-Clamped Detail Synthesis + IBP
1. **Along-Edge Anti-Aliasing (Eliminates Diagonal Jaggies)**:
   - Sample bilinearly at `p ± t` (`alongAvg = 0.5 * (I(p + t) + I(p - t))`).
   - Blend softly along coherent edges: `rgb_aa = mix(rgb, alongAvg, 0.32 * C * smoothstep(0.0008, 0.012, λ1))`.
2. **Iterative Back-Projection (2 Iterations)**:
   - Downsample estimate back to `(W, H)` via area-box average, compute residual `orig - downsampled`, upsample residual via Catmull-Rom, add `0.55 * residual` back into high-res buffer.
3. **Across-Edge Halo-Clamped Sharpening**:
   - Sample bilinearly across the edge at `p ± n` (`acrossAvg = 0.5 * (I(p + n) + I(p - n))`).
   - Directional detail `d = rgb_ibp - acrossAvg`, weighted by `edgeMask = smoothstep(0.001, 0.018, λ1) * (0.4 + 0.6 * C)`.
   - **Strict Local-Extrema Halo Clamp**: Compute local 3×3 min/max `(lo, hi)` of `rgb_ibp`; clamp sharpened output strictly to `[lo - 0.008, hi + 0.008]` so **zero ringing/overshoot halos** can ever appear!

#### C. Seamless `256×256` Cosine-Feathered Tiled Runner (`32 px` Overlap Halo)
- Implement `planTiles(width, height, tileSize = 256, overlap = 32)` + 1D raised-cosine ramp `w(d) = 0.5 * (1 - cos(PI * clamp(d / overlap, 0, 1)))` across overlapping tile borders (`weight(x,y) = wx * wy`, accumulated and normalized by total weight!).
- Used by both Rust (`imaging/super_res.rs`, ready for optional `ort` ONNX Real-ESRGAN / SwinIR tile inference under Cargo feature `ai-superres`) and TS (`structureTensorSuperRes.ts`) — mathematically guaranteeing **zero visible tile seams** (`max seam delta <= 1/255`)!

---

## 4. Acceptance Criteria (`AC-D2.1` through `AC-D2.8`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D2.1** | **A** | **Canon EOS R50 `ColorMatrix2` & Pre-WB Magenta Recovery** | Rust unit/integration tests verify: (a) row-normalized EOS R50 `Cam → Linear sRGB` matrix maps neutral `(1, 1, 1)` to `(1, 1, 1)` within `<= 1e-4` while accurately rotating saturated red/green camera primaries; (b) a synthetic Bayer sky where Green saturates (`>= 0.99`) and Red/Blue remain unclipped reconstructs clean neutral white (`|R - G| <= 2/255` and `|B - G| <= 2/255`, zero magenta cast!). |
| **AC-D2.2** | **A** | **5×5 MHC `rayon` Demosaic Zipper Suppression & Speed** | Rust tests verify 5×5 Malvar–He–Cutler demosaicing on a synthetic high-contrast diagonal/vertical edge pattern produces measurably lower zipper color-fringe error (`>= 30%` lower RGB chroma error along the edge) than legacy 3×3 bilinear, and full 24MP (`6000×4000`) demosaic + highlight recovery + color matrix + 4096 LUT completes in **`< 180 ms`** in `perf_benchmarks.rs`. |
| **AC-D2.3** | **B + A** | **`RGBA16F` FBO & Extended HDR Highlight Recovery** | `DevelopRenderer` probes `EXT_color_buffer_float` / `EXT_color_buffer_half_float`, activates `RGBA16F` when supported with graceful `RGBA8` fallback, and sets `data-hdr-fbo` on `develop-canvas`. Setting `Exposure = +2.0 EV` + `Highlights = -80` on a bright two-tone highlight test gradient (`0.65` vs `0.85` input) preserves a **distinct tonal separation** (`output(0.85) - output(0.65) >= 12/255`) rather than clipping both to flat gray! |
| **AC-D2.4** | **B + A** | **$C^1$ Filmic Shoulder, Black Anchor & 64-Vector Parity** | `shared/pipeline_golden_vectors.json` expands from 54 → **`>= 64` canonical vectors** adding `>= 10` `processVersion: 2` HDR/Filmic vectors (proving smooth $C^1$ highlight roll-off, chromatic convergence toward white without yellow/salmon skew, and rich black-point anchoring at `L = 0` under `Shadows = +80`). Both `parity.test.ts` AND Rust `parity_tests.rs` pass **100%** within **`<= 2/255`** (with all 54 v1 legacy vectors preserved!). |
| **AC-D2.5** | **C + A** | **Structure-Tensor SuperRes Quantitative PSNR / SSIM / Edge Sharpness** | `tests/quality/superResQuality.test.ts` (and Rust `super_res` tests) prove on synthetic angled-edge, Siemens-star, and texture resolution charts (`2×` & `4×`): (a) PSNR improvement **`>= +0.8 dB`** and SSIM improvement **`>= +0.02`** over plain bilinear/bicubic upscaling; (b) **`>= 15%` sharper** perpendicular edge transition; (c) **zero overshoot ringing** (`<= 2/255` overshoot beyond plateau values) and lower diagonal staircasing energy vs isotropic bicubic+Sobel. |
| **AC-D2.6** | **C + A** | **Zero-Seam `256×256` Cosine-Feathered Tiled Execution** | Running tiled `256×256` (`32 px` cosine overlap) Super Resolution on a smooth gradient + angled-edge `400×400` image (spanning multiple tile seams) produces **`<= 1/255` max boundary seam delta** vs untiled execution in both TS (`superResQuality.test.ts`) and Rust tests. |
| **AC-D2.7** | **B + C** | **Develop UI & Super Resolution Modal Integration** | In Playwright E2E: `develop-canvas` exposes `data-hdr-fbo`, pushing `Exposure +2.0` + `Highlights -80` preserves visible highlight texture without muddy gray collapse, and `super-res-modal` runs the Structure-Tensor Tiled engine cleanly to create a sharp `2×` enhanced catalog photo. |
| **AC-D2.8** | **All** | **End-to-End Integration & Zero Regressions** | After merging Branches A + B + C: `tsc --noEmit` (0 errors), 100% Vitest unit + `parity.test.ts` (`>= 64` vectors) + `tests/quality/imageQuality.test.ts` + `tests/quality/superResQuality.test.ts` green, Vite production build green, `npm run bench` green, and **100% zero-regression pass across all Sprint 1–10 + D1 + D2 Playwright E2E tests** with 0 console/page errors. |
