# Sprint 03 Specification — Precision Craft & Color (Crop/Zoom/Clipping, Tone Curve, HSL & Effects)

**Sprint Status:** Spec Ready — Pipelined 3-Branch Execution  
**Depends On:** Sprint 01 & Sprint 02 on `main`  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Automation  
**QA Verification:** Rust unit/integration tests + Frontend Vitest/TSC + Playwright E2E against `AC-3.1` through `AC-3.10` *(plus Sprint 1 & 2 regression suite)*

---

## 1. Sprint Goal & Photographer Value

Sprint 3 elevates DarkKnight into a **true fine-art darkroom** by uniting three high-impact photographic capabilities across three independent parallel engineering tracks:

1. **Precision Framing & Inspection (Crop, Straighten, Zoom/Pan & Clipping Warnings)**: Recompose non-destructively with an interactive Rule-of-Thirds Crop & Straighten overlay (`R`), aspect ratio locks, 90° rotate (`]`/`[`), flip H/V, 1:1 pixel-peeping Zoom & Pan (`Z`), and real-time Highlight/Shadow Clipping overlays (`J` + Histogram corner triangles).
2. **Tonal Sculpture (Interactive Tone Curve)**: Shape contrast and midtone luminance with a live SVG Parametric Tone Curve (Shadows, Darks, Lights, Highlights) that visualizes the exact transfer curve in real time.
3. **Surgical Color & Atmosphere (8-Channel HSL + Clarity, Dehaze & Post-Crop Vignette)**: Shift Hue, Saturation, and Luminance independently across 8 color bands (Red, Orange, Yellow, Green, Aqua, Blue, Purple, Magenta), add punch with Clarity & Dehaze, and frame the viewer's eye with Post-Crop Vignetting—all matched 1:1 between WebGL2 preview and full-resolution Rust export.

> **Backward Compatibility Rule:** All Sprint 3 `EditSettings` additions MUST default cleanly via `#[serde(default)]` (with `cropW = 1.0`, `cropH = 1.0`) so existing Sprint 1/2 SQLite catalog rows, presets, snapshots, and `localStorage` entries load with zero migration failures.

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Strictly Owned Files (No Overlap Across A/B/C) |
| :--- | :--- | :--- |
| **Branch A**<br>`feat/s3-rust-engine` | **Rust Dev** | `src-tauri/src/models.rs`<br>`src-tauri/src/imaging.rs`<br>`src-tauri/src/db.rs` *(built-in preset struct init only)*<br>`src-tauri/tests/backend_integration_tests.rs` |
| **Branch B**<br>`feat/s3-crop-zoom-clipping` | **Frontend Dev 1** | `src/types/darkknight.ts` *(adds ALL Sprint 3 `EditSettings` fields verbatim per Section 3)*<br>`src/engine/webglRenderer.ts`, `src/engine/colorPipeline.ts`<br>`src/store/useDarkKnightStore.tsx`<br>`src/components/CropOverlay.tsx` *(new)*<br>`src/components/DevelopView.tsx`<br>`src/components/Histogram.tsx`<br>`src/components/KeyboardShortcuts.ts`<br>`src/styles/cropZoom.css` *(new)*<br>`src/engine/__tests__/cropGeometry.test.ts` *(new)* |
| **Branch C**<br>`feat/s3-tone-curve-hsl` | **Frontend Dev 2** | **100% new isolated files — zero edits to existing Sprint 1/2 files!**<br>`src/types/colorTools.ts` *(new — standalone typed definitions matching Section 3 verbatim)*<br>`src/engine/colorToolsMath.ts` *(new — pure TS Parametric Curve, 8-band HSL, Clarity/Dehaze/Vignette math)*<br>`src/components/ToneCurvePanel.tsx` *(new)*<br>`src/components/HslColorPanel.tsx` *(new)*<br>`src/components/EffectsPanel.tsx` *(new)*<br>`src/components/DevelopColorAccordion.tsx` *(new — drop-in wrapper component)*<br>`src/styles/colorTools.css` *(new)*<br>`src/engine/__tests__/colorToolsMath.test.ts` *(new)* |

### Post-Merge Integration Hook (Tiny 10-Line Wiring Step on Merge)
After merging Branches A + B + C into `main` (which merges with **0 file conflicts**):
1. Import `src/styles/cropZoom.css` and `src/styles/colorTools.css` in `src/main.tsx` (or `src/styles/darkroom.css`).
2. Mount `<DevelopColorAccordion />` inside `src/components/DevelopPanel.tsx` right below the Basic slider groups (passing `selectedPhoto.edits`, `disabled`, `setEditValue` / `updateEditPatch`, `commitEditStep`, `resetSingleEdit`).
3. Update `ShortcutsModal.tsx` to list the 4 new Sprint 3 shortcuts (`R`, `Z`, `J`, `[` / `]`).

---

## 3. Frozen Shared Data Contract (`EditSettings` Sprint 3 Extensions)

> **CRITICAL RUST NOTE:** In `src-tauri/src/models.rs`, `crop_w` and `crop_h` MUST use `#[serde(default = "default_one")]` (`fn default_one() -> f64 { 1.0 }`) — NOT plain `#[serde(default)]` which would yield `0.0` for legacy Sprint 1/2 JSON rows! All other numeric fields default to `0.0`, booleans to `false`, `rotation` to `0`, and `hsl` to `HslAdjustments::default()` (all 8 bands `{ h: 0.0, s: 0.0, l: 0.0 }`).

### 3.1 Canonical TypeScript & Rust Schema (`#[serde(rename_all = "camelCase")]`)

```ts
export type RotationDegrees = 0 | 90 | 180 | 270;

export type HslColorBand =
  | "red"
  | "orange"
  | "yellow"
  | "green"
  | "aqua"
  | "blue"
  | "purple"
  | "magenta";

export interface HslBandValues {
  h: number; // -100 to 100, default 0
  s: number; // -100 to 100, default 0
  l: number; // -100 to 100, default 0
}

export interface HslAdjustments {
  red: HslBandValues;
  orange: HslBandValues;
  yellow: HslBandValues;
  green: HslBandValues;
  aqua: HslBandValues;
  blue: HslBandValues;
  purple: HslBandValues;
  magenta: HslBandValues;
}

export interface EditSettings {
  // --- Sprint 1 Basic (unchanged) ---
  temperature: number;       // -100..100, default 0
  tint: number;              // -100..100, default 0
  exposure: number;          // -5.0..5.0, default 0
  contrast: number;          // -100..100, default 0
  highlights: number;        // -100..100, default 0
  shadows: number;           // -100..100, default 0
  whites: number;            // -100..100, default 0
  blacks: number;            // -100..100, default 0
  vibrance: number;          // -100..100, default 0
  saturation: number;        // -100..100, default 0

  // --- Sprint 3 Crop & Geometry ---
  cropX: number;             // 0.0..0.95, default 0.0
  cropY: number;             // 0.0..0.95, default 0.0
  cropW: number;             // 0.05..1.0, default 1.0  (Rust: serde(default = "default_one"))
  cropH: number;             // 0.05..1.0, default 1.0  (Rust: serde(default = "default_one"))
  straighten: number;        // -45.0..45.0 degrees, default 0.0
  rotation: RotationDegrees; // 0 | 90 | 180 | 270, default 0 (clockwise)
  flipH: boolean;            // default false
  flipV: boolean;            // default false

  // --- Sprint 3 Presence & Effects ---
  clarity: number;           // -100..100, default 0
  dehaze: number;            // -100..100, default 0
  vignette: number;          // -100..100, default 0 (negative darkens edges, positive brightens)

  // --- Sprint 3 Parametric Tone Curve ---
  curveHighlights: number;   // -100..100, default 0
  curveLights: number;       // -100..100, default 0
  curveDarks: number;        // -100..100, default 0
  curveShadows: number;      // -100..100, default 0

  // --- Sprint 3 8-Channel HSL / Color Mixer ---
  hsl: HslAdjustments;       // 8 bands, each defaulting to { h: 0, s: 0, l: 0 }
}
```

### 3.2 Clamping & `hasEdits` Rules (Rust & TypeScript Parity)
- `cropW = clamp(cropW, 0.05, 1.0)`, `cropH = clamp(cropH, 0.05, 1.0)`
- `cropX = clamp(cropX, 0.0, 1.0 - cropW)`, `cropY = clamp(cropY, 0.0, 1.0 - cropH)`
- `straighten = clamp(straighten, -45.0, 45.0)`
- `rotation` normalized to `0 | 90 | 180 | 270` (`((r % 360) + 360) % 360`, snapped to nearest 90)
- `clarity`, `dehaze`, `vignette`, `curveHighlights`, `curveLights`, `curveDarks`, `curveShadows`, and every `hsl[band].{h,s,l}` clamped to `[-100.0, 100.0]` (`NaN`/`Inf` -> `0.0`).
- `hasEdits(edits)` returns `true` if ANY Sprint 1 Basic field is non-zero OR any Sprint 3 Geometry (`cropX > 0`, `cropY > 0`, `cropW < 1`, `cropH < 1`, `straighten != 0`, `rotation != 0`, `flipH`, `flipV`), Effects, Tone Curve, or HSL field differs from default.
- **No new IPC commands required for Sprint 3!** Existing `update_photo_edits`, `reset_photo_edits`, `export_photo`, `create_preset`, and `create_snapshot` automatically carry the extended `EditSettings` JSON payload seamlessly.

---

## 4. Shared Pixel & Geometry Pipeline Math (WebGL2 & Rust Export Parity)

Both **Rust `imaging.rs`** and **Frontend WebGL2 / `colorPipeline.ts` / `colorToolsMath.ts`** MUST apply stages in this exact order:

### Stage A — Geometry (Order: Rotate -> Flip -> Straighten -> Crop)
1. **Discrete 90° Rotation**: Rotate source image clockwise by `rotation` (`0`, `90`, `180`, `270`). For `90` or `270`, effective dimensions swap `(W, H) -> (H, W)`.
2. **Flip**: Apply `flipH` (mirror X) and `flipV` (mirror Y).
3. **Straighten**: Rotate around center `(0.5, 0.5)` by `straighten` degrees with bilinear sampling, scaling up automatically by the inscribed zoom factor `scale = cos(|θ|) + sin(|θ|) * max(W/H, H/W)` (or `1.0 / (cos(|θ|) - ...)` clamped safely, specifically `scale = cos(a) + sin(a) * max(aspect, 1.0/aspect)` where `a = |straighten| * PI / 180`) so no black wedge corners appear!
4. **Crop**: Extract normalized rectangle `[cropX, cropY, cropW, cropH]`.
   - In **Rust Export**: output image dimensions are `max(1, round(rotW * cropW)) × max(1, round(rotH * cropH))`.
   - In **Develop Preview**: when `cropMode === false`, viewport renders the cropped region cleanly; when `cropMode === true`, viewport renders the full rotated/straightened frame with the interactive Crop Overlay on top.

### Stage B — Sprint 1 Basic 7-Step Color Math (Unchanged)
Temp/Tint -> Exposure -> Contrast -> Highlights/Shadows/Whites/Blacks -> Vibrance -> Saturation.

### Stage C — Parametric 4-Zone Tone Curve
For each channel `x ∈ [0.0, 1.0]`:
```
sinEnv      = sin(PI * x)
wShadows    = exp(-pow((x - 0.15) / 0.16, 2.0)) * sinEnv
wDarks      = exp(-pow((x - 0.38) / 0.18, 2.0)) * sinEnv
wLights     = exp(-pow((x - 0.62) / 0.18, 2.0)) * sinEnv
wHighlights = exp(-pow((x - 0.85) / 0.16, 2.0)) * sinEnv

delta = 0.25 * (
    (curveShadows    / 100.0) * wShadows +
    (curveDarks      / 100.0) * wDarks +
    (curveLights     / 100.0) * wLights +
    (curveHighlights / 100.0) * wHighlights
)
out = clamp(x + delta, 0.0, 1.0)
```
Apply `out` identically to `r`, `g`, `b`. Notice: `(0, 0)` and `(1, 1)` stay anchored, and `curveShadows = curveDarks = curveLights = curveHighlights = 0` is an exact identity transform.

### Stage D — 8-Channel HSL / Color Mixer
1. Skip cleanly if all 24 HSL values are `0`.
2. Convert `rgb` -> `hsl` (`H ∈ [0, 360)`, `S ∈ [0, 1]`, `L ∈ [0, 1]`).
3. Piecewise-linear circular hue weights across the 8 canonical centers:
   `centers = [0 (red), 30 (orange), 60 (yellow), 120 (green), 180 (aqua), 240 (blue), 275 (purple), 315 (magenta), 360 (red)]`.
   For hue `H`, find bracket `[c_k, c_{k+1}]`, `t = (H - c_k) / (c_{k+1} - c_k)`:
   - `dH_norm = mix(band[k].h, band[k+1].h, t) / 100.0`
   - `dS_norm = mix(band[k].s, band[k+1].s, t) / 100.0`
   - `dL_norm = mix(band[k].l, band[k+1].l, t) / 100.0`
4. Apply:
   - `H' = mod(H + dH_norm * 30.0 + 360.0, 360.0)`
   - `S' = clamp(S * (1.0 + dS_norm), 0.0, 1.0)`
   - `L' = clamp(L + dL_norm * 0.35 * S, 0.0, 1.0)` *(scaled by `S` so neutral grays remain unshifted)*
5. Convert `(H', S', L')` -> `rgb`, clamp `[0.0, 1.0]`.

### Stage E — Dehaze & Clarity
1. **Dehaze** (`dh = dehaze / 100.0`, skip if `0`):
   - `minC = min(r, min(g, b))`
   - `rgb = clamp((rgb - dh * 0.14 * (1.0 - minC)) * (1.0 + dh * 0.28) + dh * 0.04, 0.0, 1.0)`
   - `lum = 0.2126*r + 0.7152*g + 0.0722*b`
   - `rgb = clamp(mix(vec3(lum), rgb, 1.0 + dh * 0.22), 0.0, 1.0)`
2. **Clarity** (`cl = clarity / 100.0`, skip if `0`):
   - Compute local neighborhood average `blur` (4-tap cross at radius `2.5px` in WebGL2; 3×3/5×5 box average in Rust export).
   - `lum = 0.2126*r + 0.7152*g + 0.0722*b`
   - `midMask = 4.0 * lum * (1.0 - lum)`
   - `rgb = clamp(rgb + (rgb - blur) * cl * 0.85 * midMask, 0.0, 1.0)`

### Stage F — Post-Crop Vignette
Computed on post-crop normalized UV `(u, v) ∈ [0, 1]²` (`vig = vignette / 100.0`, skip if `0`):
- `dx = (u - 0.5) * 2.0`, `dy = (v - 0.5) * 2.0`, `dist = sqrt(dx*dx + dy*dy)`
- `vigMask = smoothstep(0.45, 1.42, dist)`
- If `vig < 0`: `rgb = clamp(rgb * (1.0 + vig * 0.85 * vigMask), 0.0, 1.0)`
- If `vig > 0`: `rgb = clamp(mix(rgb, vec3(1.0), vig * 0.65 * vigMask), 0.0, 1.0)`

### Stage G — Display-Only Clipping Overlay (`J` Key — Preview ONLY, Never Exported)
When `showClipping === true` in Frontend preview (outside Before-only mode, or respecting split):
- Highlight clip (`max(r, g, b) >= 254.0 / 255.0`): override pixel to `#ff2424` (`rgb(255, 36, 36)`).
- Shadow clip (`min(r, g, b) <= 1.0 / 255.0`): override pixel to `#246eff` (`rgb(36, 110, 255)`).
- Histogram also computes boolean `hasShadowClip` (`luma[0] + luma[1] > 0` or any R/G/B bin `<= 1` > 0.1% pixels) and `hasHighlightClip` (bin `>= 254` > 0.1% pixels) to illuminate the top-left (shadow) and top-right (highlight) warning triangles on `Histogram.tsx`!

---

## 5. UI / UX Specification by Parallel Branch

### 5.1 Branch B — Crop & Straighten (`R`), Zoom/Pan (`Z`), Clipping (`J`)
- **Crop & Straighten Overlay (`CropOverlay.tsx`, `R` key or `btn-crop-mode` in Develop toolbar)**:
  - Entering Crop Mode displays the full uncropped frame with a darkened outside mask (`rgba(0,0,0,0.62)`), crisp `#e0e0e0` crop frame, 4 draggable corner handles (`crop-handle-nw`, `crop-handle-ne`, `crop-handle-sw`, `crop-handle-se`) + draggable interior box to reposition, and a 3×3 **Rule of Thirds** grid inside.
  - Compact floating **Crop Toolbar** (`data-testid="crop-toolbar"`) right below the canvas:
    - Aspect ratio dropdown (`data-testid="crop-aspect-select"`): `Original`, `Free`, `1:1`, `4:3`, `3:2`, `16:9`, `4:5`. Selecting a locked ratio immediately adjusts the crop box centered within `[0..1]²` and locks dragging to that ratio.
    - **Straighten** slider (`data-testid="slider-straighten"`, `-45°` to `+45°`, step `0.5`, readout `slider-value-straighten`, double-click resets to `0.0°`).
    - **Rotate CCW 90°** (`[` key, `data-testid="btn-rotate-ccw"`), **Rotate CW 90°** (`]` key, `data-testid="btn-rotate-cw"`).
    - **Flip H** (`data-testid="btn-flip-h"`), **Flip V** (`data-testid="btn-flip-v"`).
    - **Reset Crop** (`data-testid="btn-reset-crop"` — resets crop/straighten/rotation/flip to defaults).
    - **Done** (`data-testid="btn-crop-done"` or `R` / `Enter` / `Escape` — commits crop history step & exits Crop Mode).
- **Zoom & Pan (`Z` key)**:
  - Zoom selector in Develop bottom toolbar (`data-testid="zoom-select"`): `Fit`, `50%`, `100%`, `200%` plus `Z` toggle button (`data-testid="btn-zoom-toggle"`, toggles `Fit` <-> `100%`).
  - Clicking the canvas (when not in Crop Mode and not dragging split divider) OR pressing `Z` toggles `Fit` <-> `100%`.
  - When zoomed (`zoomLevel !== "fit"`), cursor becomes `grab` / `grabbing` and pointer-dragging pans the canvas smoothly (`data-zoom-level` and `data-pan-x`/`data-pan-y` attributes exposed on canvas wrapper for deterministic QA!).
- **Clipping Overlays (`J` key & Histogram Corner Triangles)**:
  - Top-left corner of `Histogram.tsx`: clickable Shadow Clipping triangle (`data-testid="btn-clip-shadows"`, illuminates `#4a89dc` when shadow clipping detected or active).
  - Top-right corner of `Histogram.tsx`: clickable Highlight Clipping triangle (`data-testid="btn-clip-highlights"`, illuminates `#d94a4a` when highlight clipping detected or active).
  - Clicking either triangle or pressing `J` toggles live clipping overlays (`showClipping`) on `develop-canvas` (also exposed as `data-clipping="true" | "false"` on `develop-canvas`).

### 5.2 Branch C — Tone Curve, HSL / Color Mixer & Effects Panels
All rendered via `<DevelopColorAccordion />` as collapsible darkroom sections matching Sprint 1's `#242424` / `#2e2e2e` aesthetic:
1. **Tone Curve Section (`ToneCurvePanel.tsx`, `data-testid="panel-tone-curve"`)**:
   - Interactive **SVG Transfer Curve Graph** (`data-testid="tone-curve-svg"`, `220×140` viewBox on `#1c1c1c` backdrop):
     - Subtle 4×4 tonal zone grid + diagonal dashed identity line.
     - Crisp `#e0e0e0` SVG `<path data-testid="tone-curve-path">` plotting `curveEval(x)` across 64 samples live as sliders move.
     - Vertical drag directly on any of the 4 curve quadrants (Shadows / Darks / Lights / Highlights) adjusts that zone slider organically!
   - 4 Parametric sliders below the graph: `Highlights` (`curveHighlights`), `Lights` (`curveLights`), `Darks` (`curveDarks`), `Shadows` (`curveShadows`) — each `-100..+100`, double-click label resets single zone, plus Reset Curve icon button (`data-testid="btn-reset-curve"`).
2. **HSL / Color Mixer Section (`HslColorPanel.tsx`, `data-testid="panel-hsl"`)**:
   - Mode tabs: **`Hue`** (`hsl-tab-h`), **`Saturation`** (`hsl-tab-s`), **`Luminance`** (`hsl-tab-l`), **`All`** (`hsl-tab-all`).
   - 8 color band sliders (`Red`, `Orange`, `Yellow`, `Green`, `Aqua`, `Blue`, `Purple`, `Magenta`), each preceded by a crisp 8px circular swatch dot (`#e04848`, `#e08a38`, `#d9c83c`, `#4cb866`, `#3cb8c4`, `#4a89dc`, `#8a5cd9`, `#d455a8`), double-click label resets that slider, plus Reset HSL button (`data-testid="btn-reset-hsl"`).
3. **Effects & Presence Section (`EffectsPanel.tsx`, `data-testid="panel-effects"`)**:
   - 3 pro sliders: **`Clarity`** (`-100..+100`), **`Dehaze`** (`-100..+100`), **`Post-Crop Vignette`** (`-100..+100`) — double-click label resets individual slider.

---

## 6. Keyboard Shortcuts (Sprint 3 Additions)

| Key | Scope | Action |
| :--- | :--- | :--- |
| `R` | Develop Module (photo selected) | Toggle **Crop & Straighten Overlay** |
| `]` / `[` | Develop Module (photo selected) | **Rotate 90° CW / CCW** (pushes History step) |
| `Z` | Develop Module (photo selected) | Toggle **Zoom Fit <-> 100% (1:1)** |
| `J` | Develop Module (photo selected) | Toggle **Highlight / Shadow Clipping Overlays** |
| `Enter` / `Escape` | Crop Mode Active | Confirm & exit **Crop Mode** |

*(All Sprint 1 & Sprint 2 shortcuts remain 100% active and unchanged.)*

---

## 7. Required `data-testid` Hooks (Sprint 3 Additions)

- **Crop & Geometry (Branch B)**:
  - `btn-crop-mode`, `crop-overlay`, `crop-toolbar`, `crop-box`, `crop-handle-nw`, `crop-handle-ne`, `crop-handle-sw`, `crop-handle-se`, `crop-aspect-select`, `slider-straighten`, `slider-value-straighten`, `slider-label-straighten`, `btn-rotate-ccw`, `btn-rotate-cw`, `btn-flip-h`, `btn-flip-v`, `btn-reset-crop`, `btn-crop-done`
- **Zoom & Clipping (Branch B)**:
  - `btn-zoom-toggle`, `zoom-select`, `develop-stage-viewport` *(with `data-zoom-level`, `data-pan-x`, `data-pan-y`)*, `btn-clip-shadows`, `btn-clip-highlights`
- **Tone Curve (Branch C)**:
  - `panel-tone-curve`, `tone-curve-svg`, `tone-curve-path`, `btn-reset-curve`, `slider-curveHighlights`, `slider-value-curveHighlights`, `slider-label-curveHighlights`, `slider-curveLights`, `slider-value-curveLights`, `slider-label-curveLights`, `slider-curveDarks`, `slider-value-curveDarks`, `slider-label-curveDarks`, `slider-curveShadows`, `slider-value-curveShadows`, `slider-label-curveShadows`
- **HSL / Color Mixer (Branch C)**:
  - `panel-hsl`, `hsl-tab-h`, `hsl-tab-s`, `hsl-tab-l`, `hsl-tab-all`, `btn-reset-hsl`
  - For each band `b` ∈ `{red, orange, yellow, green, aqua, blue, purple, magenta}` and channel `c` ∈ `{h, s, l}`:
    - `slider-hsl-${b}-${c}`, `slider-value-hsl-${b}-${c}`, `slider-label-hsl-${b}-${c}`
- **Effects (Branch C)**:
  - `panel-effects`, `slider-clarity`, `slider-value-clarity`, `slider-label-clarity`, `slider-dehaze`, `slider-value-dehaze`, `slider-label-dehaze`, `slider-vignette`, `slider-value-vignette`, `slider-label-vignette`

---

## 8. Acceptance Criteria (AC-3.1 through AC-3.10)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-3.1** | **A** | **Rust Backward-Compatible Schema** | Rust integration tests verify that a Sprint 1/2 legacy `EditSettings` JSON blob (containing only the 10 Basic fields) deserializes cleanly with `cropW == 1.0`, `cropH == 1.0`, `cropX == 0.0`, `cropY == 0.0`, `straighten == 0.0`, `rotation == 0`, `flipH == false`, `flipV == false`, `clarity/dehaze/vignette/curve* == 0.0`, and all 8 HSL bands `{0, 0, 0}`, and round-trips in camelCase JSON. |
| **AC-3.2** | **A** | **Rust Geometry & Color Export Parity** | Rust integration tests verify `export_photo`: (a) cropping `cropW = 0.5, cropH = 0.5` exports an image with half width and half height; (b) `rotation = 90` swaps exported width and height; (c) `hsl.blue.s = -100` desaturates blue pixels while leaving red pixels vibrant; (d) `vignette = -100` darkens corner pixels relative to center pixels; (e) `curveHighlights = -100` lowers bright tones without touching black/white endpoints; source file bytes remain 100% immutable. |
| **AC-3.3** | **B** | **Interactive Crop Overlay & Aspect Ratios** | Pressing `R` (or clicking `btn-crop-mode`) displays `crop-overlay` and `crop-toolbar`. Selecting `"1:1"` in `crop-aspect-select` updates `crop-box` to a square aspect ratio; dragging a corner handle resizes the crop box; clicking `btn-crop-done` (or pressing `R`/`Enter`) exits Crop Mode, commits a History entry, and renders the cropped composition on `develop-canvas`. Clicking `btn-reset-crop` restores full `1.0×1.0` frame. |
| **AC-3.4** | **B** | **Straighten, Rotate 90° & Flip** | Pressing `]` (or `btn-rotate-cw`) rotates the canvas 90° CW (swapping rendered aspect orientation), `[` rotates 90° CCW, `btn-flip-h` / `btn-flip-v` mirrors pixels horizontally/vertically (verified by pixel sampling left vs right halves), and adjusting `slider-straighten` to `+15` updates `slider-value-straighten` and tilts the rendered frame without black corners. All actions persist and are undoable via `Ctrl+Z`. |
| **AC-3.5** | **B** | **Develop Zoom & Pan (`Z`)** | Pressing `Z` (or clicking `btn-zoom-toggle`) switches `develop-stage-viewport` `data-zoom-level` from `"fit"` to `"100"` (1:1); choosing `"200"` in `zoom-select` sets `"200"`. Dragging the zoomed viewport updates `data-pan-x` / `data-pan-y` smoothly. Pressing `Z` again returns to `"fit"` and resets pan to `0, 0`. |
| **AC-3.6** | **B** | **Clipping Overlays (`J` & Histogram Triangles)** | Setting `exposure` to `+4.0` illuminates `btn-clip-highlights`. Pressing `J` (or clicking `btn-clip-highlights`) sets `data-clipping="true"` on `develop-canvas` and paints clipped highlight pixels vivid red (`R > 220, G < 80, B < 80`). Setting `exposure` to `-4.5` paints crushed shadow pixels vivid blue (`B > 200, R < 80`). Pressing `J` again turns clipping off (`data-clipping="false"`) and restores normal pixels. |
| **AC-3.7** | **C** | **Interactive Parametric Tone Curve** | Expanding `panel-tone-curve` renders `tone-curve-svg` and `tone-curve-path`. Adjusting `slider-curveLights` to `+80` and `slider-curveDarks` to `-60` updates the SVG `<path d="...">` geometry AND visibly increases midtone contrast on `develop-canvas`. Double-clicking `slider-label-curveLights` resets only Lights to `0`; clicking `btn-reset-curve` zeroes all 4 curve sliders. |
| **AC-3.8** | **C** | **8-Channel HSL / Color Mixer** | Expanding `panel-hsl` renders tabs `Hue`, `Saturation`, `Luminance`, and `All`, plus all 8 color band sliders. Switching to `hsl-tab-s` and setting `slider-hsl-blue-s` to `-100` (and `slider-hsl-red-h` to `+80`) updates numeric readouts, visibly alters rendered `develop-canvas` pixel colors (verified by pixel sampling on a colorful Demo photo), and clicking `btn-reset-hsl` restores all 24 HSL values to `0`. |
| **AC-3.9** | **C** | **Effects: Clarity, Dehaze & Post-Crop Vignette** | Expanding `panel-effects` renders `slider-clarity`, `slider-dehaze`, and `slider-vignette`. Setting `slider-vignette` to `-100` measurably darkens corner pixels of `develop-canvas` by `> 20` luminance relative to baseline while keeping center pixels within `< 5` luminance. Setting `slider-clarity` (`+80`) and `slider-dehaze` (`+70`) measurably alter rendered canvas pixels and persist across photo switching and reload. |
| **AC-3.10** | **All** | **End-to-End Integration & Zero Regressions** | After merging Branches A + B + C: `tsc --noEmit` (0 errors), all Vitest unit tests (including `cropGeometry.test.ts` and `colorToolsMath.test.ts`), Vite production build, and Playwright E2E tests for Sprint 1, Sprint 2, and Sprint 3 all pass with 0 console errors and 0 page errors. |
