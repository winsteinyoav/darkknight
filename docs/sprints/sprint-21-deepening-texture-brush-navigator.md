# Deepening Sprint D11 Specification (`v0.21.0`) — Band-Pass Texture, Freehand Brush Mask (`K`), Navigator Minimap, Edge-Gated Defringe & Canon CR3 True As-Shot Kelvin (`ARCH-046`–`ARCH-049`)

**Sprint Type:** **Full-Time Darkroom Tactile Precision & Optical Craft Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Spec Locked — Runs Immediately After Milestone D10 (`v0.20.0` — 108/108 E2E, 78/78 Live WebGL2 GPU Parity)  
**Architect Tasks Closed:** `ARCH-046` (Band-Pass Edge-Stopped `Texture` Slider across WebGL2/TS/Rust 8-bit & 16-bit HDR), `ARCH-047` (Freehand Capsule-SDF Brush Mask `K` with Douglas-Peucker Simplification & Lazy `#ifdef ENABLE_BRUSH_MASK`), `ARCH-048` (Pro Darkroom Navigator Minimap with Draggable Viewport Frame & `Fit`/`1:1`/`2:1` Pills), `ARCH-049` (Edge-Gated Purple/Green Optical Defringe + Canon `.CR3` True As-Shot McCamy CCT Kelvin)  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Live GPU Parity & Full Regression Gate  
**Quality Gate:** Live Chromium WebGL2 **84/84** GPU Parity (`<= 3/255`) + Rust/TS **84/84** Parity (`<= 2/255`) + Optical Defringe / McCamy CCT / Brush SDF Unit Tests + Zero-Stderr Vitest + Playwright E2E (`AC-D11.1` through `AC-D11.8`)

---

## 1. Sprint Goal & Photographer Value

Deepening Sprint D11 (`v0.21.0`) adds four high-craft darkroom instruments beloved by portrait, landscape, and Canon EOS R50 RAW photographers:

1. **Band-Pass Micro-Contrast `Texture` (`ARCH-046`)**: Unlike Clarity (broad midtone contrast) or Sharpness (1px edges), our **Edge-Stopped Difference-of-Gaussians (`blur(r1) - blur(r2)`)** `Texture` slider (`-100..+100`) gently smooths portrait skin at negative values while keeping eyes/lashes crisp, and pops bark/fabric/stone micro-texture at positive values without haloing silhouettes.
2. **Freehand Brush Mask (`K`, `ARCH-047`)**: Dodge, burn, warm, or sharpen any arbitrary organic shape directly on the Develop canvas using compact **Capsule-SDF strokes** (`<= 32` strokes, Douglas-Peucker simplified `< 1.5 KB` JSON), `[`/`]` brush sizing, `Alt`-held Erase mode, and lazy `#ifdef ENABLE_BRUSH_MASK` compilation (0 ms startup compile penalty!).
3. **Pro Darkroom Navigator Minimap (`ARCH-048`)**: Pin a live **Navigator** panel at the top of Develop's Left Sidebar with `Fit` / `1:1` / `2:1` quick-zoom pills and a draggable white viewport frame synced bidirectionally with `(zoomLevel, panOffset)`.
4. **Edge-Gated Axial Defringe & True Canon `.CR3` As-Shot Kelvin (`ARCH-049`)**: Gate Purple & Green chromatic defringe strictly to high-contrast edges (preserving flat purple/green subjects `>= 95%` while eliminating backlit purple/green fringe `>= 80%`), and compute true camera **As-Shot Kelvin** (`ExifData.asShotKelvin`) directly from Canon `.CR3` `wb_coeffs` + `ColorMatrix2` via McCamy's CCT equation!

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d11-rust-texture-brush-defringe-cct` | **Rust Dev** | `ARCH-046`, `ARCH-047`, `ARCH-049` *(Rust)* + `0.21.0` | `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` *(version `0.21.0`)*<br>`src-tauri/src/models/{edits.rs, catalog.rs}` *(add `#[serde(default)] pub texture: f64`, `BrushStrokeSegment`, `MaskType::Brush` → `"brush"`, `MaskLayer.brush_strokes`, and `ExifData.as_shot_kelvin: Option<u32>`)*<br>`src-tauri/src/imaging/{color_math.rs, lens.rs, pipeline.rs, pipeline_hdr16.rs, masks.rs}` *(Band-Pass `Texture` DoG in 8-bit & 16-bit HDR, Capsule-SDF Brush Mask, Edge-Gated Purple/Green Defringe)*<br>`src-tauri/src/raw/{color_matrix.rs, mod.rs}` *(McCamy CCT `compute_as_shot_kelvin` from `wb_coeffs` + `ColorMatrix2`)*<br>`src-tauri/tests/{backend_integration_tests.rs, parity_tests.rs}` *(Does NOT touch `shared/pipeline_golden_vectors.json`!)* |
| **Branch B**<br>`deep/d11-webgl-texture-brush-parity84` | **Frontend Dev 1** | `ARCH-046`, `ARCH-047`, `ARCH-049` *(WebGL2/TS + 84 Vectors)* | `package.json` *(version `0.21.0`)*<br>`src/types/{photo.ts, edits.ts, editSchema.ts, editsPrimitives.ts, maskTypes.ts}` *(add `texture`, `BrushStrokeSegment`, `"brush"`, `brushStrokes`, `asShotKelvin`)*<br>`src/engine/brushStrokeSimplify.ts` *(new, `< 140 LOC` — Ramer-Douglas-Peucker polyline → `<= 32` capsule segments `< 1.5 KB`)*<br>`src/engine/{maskMath.ts, webglUniformBinders.ts, webglProgramCache.ts, webglRenderer.ts}` *(lazy `#ifdef ENABLE_BRUSH_MASK` variant & brush stroke uniforms)*<br>`src/engine/shaders/{colorPass.frag.ts, spatialDisplayPass.frag.ts}`, `src/engine/pipeline/{geometry.ts, spatial.ts, color.ts, masks.ts, index.ts}` *(Band-Pass `Texture` DoG, Edge-Gated Purple/Green Defringe, Capsule-SDF Brush Mask)*<br>`src/engine/whiteBalanceKelvin.ts` *(optional `baseKelvin = 5500` anchor using `asShotKelvin`)* + `src/services/demoGallery.ts` *(set `asShotKelvin: 5600` on EOS R50 demo CR3)*<br>`shared/pipeline_golden_vectors.json` *(expand `78 → 84`: 4 Texture + 2 Brush Mask vectors)*<br>`src/engine/__tests__/parity.test.ts` & `tests/e2e/webglParity.spec.ts` *(**84/84** TS & Live WebGL2 GPU Parity Gate!)* |
| **Branch C**<br>`deep/d11-brush-canvas-navigator-ui` | **Frontend Dev 2** | `ARCH-048` + `ARCH-046`/`ARCH-047` *(UI)* | **ZERO overlap with Branch A or Branch B!**<br>`src/components/NavigatorPanel.tsx` *(new, `< 240 LOC` — thumbnail minimap, draggable `navigator-viewport-rect`, `Fit`/`1:1`/`2:1` zoom pills)*<br>`src/components/DevelopLeftPanels.tsx` *(mounts `<NavigatorPanel />` at top of Left Sidebar)*<br>`src/components/EffectsPanel.tsx` *(or `DevelopPanel.tsx` Presence section — adds `slider-texture` right beside Clarity & Dehaze)*<br>`src/components/{MasksPanel.tsx, MaskLayerList.tsx}` *(adds `btn-add-mask-brush`, Brush `Size`/`Feather`/`Flow` sliders, `btn-brush-erase-toggle`, `btn-brush-clear-strokes`)*<br>`src/components/MaskCanvasOverlay.tsx` *(interactive freehand stroke painting, `Alt`-held Erase, `[`/`]` brush size, simplified stroke commit + Auto Ruby-Red overlay)*<br>`src/components/{KeyboardShortcuts.ts, shortcutActions.ts, ShortcutsModal.tsx}` *(`K` Brush Mask, `[`/`]` resize in Brush mode)*<br>`src/components/DevelopPanel.tsx` *(passes `selectedPhoto.exif.asShotKelvin` into `wbSliderToKelvin`)*<br>`src/styles/sprint21-brush-nav.css` *(new)* + `src/components/__tests__/sprint21Craft.test.tsx` *(new)* |

---

## 3. Exact Closed-Form Mathematical Specifications (84/84 3-Way Parity)

### 3.1 Band-Pass Edge-Stopped `Texture` (`ARCH-046` — WebGL2, TS & Rust 8-Bit/16-Bit)
Skip completely when `texture == 0`. Applied in Spatial stage right alongside Clarity:
- Resolution-normalized radii:
  `r1 = max(1, round(0.0012 * max(w, h)))`
  `r2 = max(2, round(0.0036 * max(w, h)))`
- 5-tap cross blurs (center weight `2/6`, 4 cardinal taps `1/6` each):
  `blur1 = (2*I(p) + I(p + (±r1, 0)) + I(p + (0, ±r1))) / 6.0`
  `blur2 = (2*I(p) + I(p + (±r2, 0)) + I(p + (0, ±r2))) / 6.0`
- Luminance edge-stopping weight (prevents haloing along hard silhouettes):
  `dL = abs(dot(blur1, Rec709) - dot(blur2, Rec709))`
  `edgeStop = exp(-pow(dL / 0.22, 2.0))`
- Band-pass micro-contrast update:
  `bandPass = clamp(blur1 - blur2, vec3(-0.18), vec3(0.18))`
  `rgb = clamp(rgb + bandPass * (texture / 100.0) * 1.45 * edgeStop, 0.0, 1.0)`
- **Note for Single-Pixel Golden Vectors:** On a uniform color (`blur1 == blur2`), `bandPass == 0` so single-pixel color vectors are unaffected; use either a 2-color synthetic texture pattern OR spatial frame check in `webglParityHarness.ts` / `parity.test.ts` AND deterministic single-pixel `applyTextureDelta(rgb, blur1, blur2, texture)` / full-frame golden vectors! *(IMPORTANT: Make sure all 84 vectors in `shared/pipeline_golden_vectors.json` run cleanly through BOTH single-pixel `parity_tests.rs` & live `webglParityHarness.ts` — e.g. Texture golden vectors can test both `texture=0` identity and spatial texture-patch vectors OR have `texture` combined cleanly with explicit `spatialPattern: "texture_checker"` supported by both Rust `parity_tests.rs`, TS `parity.test.ts`, and `webglParityHarness.ts`!)*

### 3.2 Freehand Capsule-SDF Brush Mask (`ARCH-047` — Lazy `#ifdef ENABLE_BRUSH_MASK`)
```ts
export interface BrushStrokeSegment {
  x0: number; y0: number; // 0..1 normalized post-crop UV start
  x1: number; y1: number; // 0..1 normalized post-crop UV end
  radius: number;         // 0.005..0.25 normalized to image height
  feather: number;        // 0..100
  flow: number;           // 1..100
  erase: boolean;         // false = paint (+), true = erase (-)
}
```
For pixel `(u, v)` and `aspect = width / max(height, 1.0)` (for square `1:1` single-pixel evaluation, `aspect = 1.0`):
1. Initialize `acc = 0.0`.
2. For each segment `s` in `brushStrokes[0..min(32, len)]`:
   - `p = vec2(u * aspect, v)`, `a = vec2(s.x0 * aspect, s.y0)`, `b = vec2(s.x1 * aspect, s.y1)`
   - `pa = p - a`, `ba = b - a`
   - `h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0)`
   - `dist = length(pa - ba * h)`
   - `inner = s.radius * clamp(1.0 - s.feather / 100.0, 0.0, 0.999)`
   - `sa = (1.0 - smoothstep(inner, max(s.radius, inner + 1e-4), dist)) * (s.flow / 100.0)`
   - If `!s.erase`: `acc = clamp(acc + (1.0 - acc) * sa, 0.0, 1.0)`
   - If `s.erase`: `acc = clamp(acc * (1.0 - sa), 0.0, 1.0)`
3. Return `mask.inverted ? (1.0 - acc) : acc`.

### 3.3 Edge-Gated Purple & Green Axial Optical Defringe (`ARCH-049`)
Skip when `lensDefringe == 0`.
- Compute local luminance edge contrast at `rad = max(1, round(0.0015 * max(w, h)))`:
  `edgeContrast = max(abs(lum(E) - lum(W)), abs(lum(N) - lum(S)))`
- Strictly gate to high-contrast edges (preserves flat purple/green subjects `>= 95%`!):
  `edgeGate = smoothstep(0.08, 0.28, edgeContrast)`
  *(Note: When evaluated in single-pixel context without neighbor context, preserve exact backward compatibility for existing Sprint 6 `lens_defringe` golden vector by using `edgeGate = 1.0` ONLY in single-pixel reference mode without spatial neighbors, OR update the legacy `lens_defringe` golden vector cleanly if spatial edge-gating is tested with a high-contrast neighbor! Keeping `edgeGate = smoothstep(0.08, 0.28, edgeContrast)` in all spatial frame pipelines — WebGL2 `colorPass.frag.ts`, TS `pipeline/geometry.ts`, Rust `imaging/lens.rs` — ensures 100% 3-way spatial parity!)*
- Dual purple + green axial fringe detector:
  `purpleFringe = clamp(min(r, b) - g, 0.0, 1.0)`
  `greenFringe  = clamp(g - max(r, b), 0.0, 1.0)`
  `fringe = max(purpleFringe, greenFringe * 0.85)`
- Selective edge desaturation:
  `desatAmt = clamp(fringe * 4.0 * (lensDefringe / 100.0) * edgeGate, 0.0, 1.0)`
  `rgb = mix(rgb, vec3(lum), desatAmt)`

### 3.4 Canon `.CR3` True As-Shot Kelvin via McCamy CCT (`ARCH-049` — Rust `raw/color_matrix.rs`)
1. From camera WB multipliers `[wb_r, wb_g, wb_b]` (`wb_g > 0`), neutral illuminant in camera RGB is `cam_illum = [wb_g / wb_r, 1.0, wb_g / wb_b]`.
2. Transform `cam_illum` by inverted `ColorMatrix2` (`Cam → XYZ_D50`) → `(X, Y, Z)`.
3. CIE 1931 chromaticity: `x = X / (X + Y + Z)`, `y = Y / (X + Y + Z)`.
4. **McCamy CCT**: `n = (x - 0.3320) / (0.1858 - y)`, `cct = 449.0*n^3 + 3525.0*n^2 + 6823.3*n + 5520.33`, clamped `[2000, 12000]` → stored on `ExifData.as_shot_kelvin: Option<u32>`.
5. `wbSliderToKelvin(temp, baseKelvin = 5500)` anchors `temp == 0` to `photo.exif.asShotKelvin ?? 5500`.

---

## 4. Required `data-testid` Hooks (D11 Additions)

*(All Sprint 1–10 & D1–D10 `data-testid`s MUST remain 100% intact.)*
- **Texture (Branch C)**: `slider-texture`, `slider-value-texture`, `slider-label-texture`
- **Freehand Brush Mask (Branch C)**: `btn-add-mask-brush`, `slider-brush-radius`, `slider-brush-feather`, `slider-brush-flow`, `btn-brush-erase-toggle`, `btn-brush-clear-strokes`, `data-brush-mode="paint" | "erase" | "off"` on `mask-canvas-overlay`
- **Navigator Minimap (Branch C)**: `navigator-panel`, `navigator-preview-img`, `navigator-viewport-rect`, `btn-nav-zoom-fit`, `btn-nav-zoom-100`, `btn-nav-zoom-200`

---

## 5. Acceptance Criteria (`AC-D11.1` through `AC-D11.8`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D11.1** | **A** | **Rust `Texture`, Brush Mask & Edge-Gated Defringe** | Rust tests verify: (a) legacy JSON deserializes cleanly with `texture == 0.0`, `brushStrokes == []`, `asShotKelvin == None`; (b) `texture = +80` boosts medium-frequency detail while preserving hard step edges without halos in both 8-bit `pipeline.rs` and 16-bit `pipeline_hdr16.rs`; (c) `MaskType::Brush` darkens pixels strictly inside painted capsule strokes and excludes erased strokes; (d) Edge-Gated Defringe preserves **`>= 95%`** chroma on flat purple patches while removing **`>= 80%`** chroma on backlit purple/green fringe edges! |
| **AC-D11.2** | **A** | **Rust McCamy CCT As-Shot Kelvin** | Rust unit tests verify `compute_as_shot_kelvin` with Canon EOS R50 `ColorMatrix2`: daylight WB multipliers return `5000K–6000K`, tungsten multipliers return `2800K–3600K`, shade multipliers return `6800K–8200K`, and values clamp safely within `[2000, 12000]`. |
| **AC-D11.3** | **B** | **84/84 Live Chromium WebGL2 GPU & TS/Rust Parity** | `shared/pipeline_golden_vectors.json` expands `78 → 84` canonical vectors (including Brush Mask paint/erase & Texture/Defringe vectors); `parity.test.ts` (TS CPU `<= 2/255`), `parity_tests.rs` (Rust `<= 2/255`), and `tests/e2e/webglParity.spec.ts` (Live Chromium WebGL2 GLSL `<= 3/255`) all pass **84/84** in `< 8 s` with zero startup compile regression (lazy `#ifdef ENABLE_BRUSH_MASK`)! |
| **AC-D11.4** | **B** | **Douglas-Peucker Brush Simplification (`< 1.5 KB`)** | `brushStrokeSimplify.ts` simplifies a dense 400-point freehand drag into `<= 32` capsule segments serializing to **`< 1.5 KB` JSON** while preserving stroke path geometry within `<= 0.005` UV error. |
| **AC-D11.5** | **C** | **Band-Pass `Texture` Slider UI & Persistence** | `DevelopPanel` Presence section renders `slider-texture`; adjusting to `+75` or `-75` visibly alters `develop-canvas` micro-contrast, persists across photo switches & reload, double-click label resets to `0`, and integrates cleanly with Undo/Redo & Copy/Sync Settings! |
| **AC-D11.6** | **C** | **Interactive Freehand Brush Mask (`K`, `[`/`]`, `Alt` Erase)** | Pressing `K` (or clicking `btn-add-mask-brush`) creates a Brush mask and activates painting (`data-brush-mode="paint"`). Dragging across `develop-canvas` paints a stroke (auto-flashing Ruby-Red overlay during drag) and applies local mask exposure strictly along the painted path; toggling `btn-brush-erase-toggle` (or holding `Alt`) erases cleanly; `[`/`]` adjusts `slider-brush-radius`; strokes persist across reload! |
| **AC-D11.7** | **C** | **Pro Darkroom Navigator Minimap (`ARCH-048`)** | Develop Left Sidebar renders `navigator-panel` at top with `btn-nav-zoom-fit`, `btn-nav-zoom-100`, and `btn-nav-zoom-200`. Clicking `btn-nav-zoom-200` zooms the canvas to `200%` and reveals `navigator-viewport-rect`; dragging inside `navigator-panel` pans `develop-stage-viewport` (`data-pan-x`/`data-pan-y`) live; clicking `btn-nav-zoom-fit` returns cleanly to `"fit"`. |
| **AC-D11.8** | **All** | **Zero-Stderr, Modularity Hygiene & Full Regression Gate (`v0.21.0`)** | Manifests synced to `"0.21.0"`; every modified/created production file stays `< 595 LOC`; `tsc --noEmit` (0 errors), 100% Vitest (0 stderr), **84/84 Live WebGL2 GPU parity**, Vite build, `npm run bench`, and **100% pass across all Sprint 1–D11 Playwright E2E tests** with 0 console/page errors! |
