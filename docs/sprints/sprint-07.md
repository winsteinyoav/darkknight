# Sprint 07 Specification — Pro Darkroom Mastery (RGB Point Curves, Spot Healing/Clone, Camera Calibration, Direct Histogram Scrubbing & Preset Amount)

**Sprint Status:** Spec Ready — Pipelined 3-Branch Execution  
**Depends On:** Sprint 01–06 + Stabilization S4.5 & S6.5 (`v0.6.5`) on `main`  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Automation  
**QA Verification:** Rust unit/integration tests + Frontend Vitest/TSC + Playwright E2E against `AC-7.1` through `AC-7.10` *(plus full Sprint 1–6 & S4.5/S6.5 regression suite)*

---

## 1. Sprint Goal & Photographer Value

Sprint 7 delivers the **four signature pro darkroom superpowers** that seasoned desktop RAW photographers demand every day:

1. **Interactive RGB / R / G / B Point Tone Curves**: Sculpt lifted matte film blacks, cinematic S-curves, and channel-specific color-split curves (e.g., teal shadows / amber highlights) with monotonic Fritsch–Carlson cubic Hermite splines rendered at 60fps via a GPU 256×1 LUT texture.
2. **Non-Destructive Spot Removal — Heal & Clone (`Q`)**: Clean sensor dust spots and portrait blemishes right on the Develop canvas—click to place a healing spot with an auto-selected clean source patch, drag target/source circles freely, tune Size/Feather/Opacity, and toggle Heal vs. Clone (up to 32 spots per photo).
3. **Camera Color Calibration**: Unlock the iconic **Calibration** panel (`Shadows Tint` + `Red`, `Green`, `Blue` Primary Hue & Saturation) for signature portrait skin tones and cinematic teal/orange palettes while preserving pure white and neutral gray balance.
4. **Direct Interactive Histogram Scrubbing + Preset Strength (`0–200%`) & `.dkpreset` Sharing**: Drag horizontally directly inside the 5 tonal zones of the live Histogram (`Blacks`, `Shadows`, `Exposure`, `Highlights`, `Whites`) to sculpt tone organically without hunting for sliders, dial any applied preset from `0%` to `200%` strength, and import/export shareable `.dkpreset` JSON files.

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- |
| **Branch A**<br>`feat/s7-mastery-rust` | **Rust Dev** | `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` *(version `0.7.0`)*<br>`src-tauri/src/models.rs` *(adds `CurvePoint`, `SpotMode`, `SpotRemoval`, and Sprint 7 fields on `EditSettings`)*<br>`src-tauri/src/imaging/{color_math.rs, pipeline.rs}` *(Fritsch–Carlson 256-entry point curve LUT, 3×3 Camera Calibration matrix + Shadow Tint, Spot Healing/Clone up to 32 spots)*<br>`src-tauri/tests/backend_integration_tests.rs` |
| **Branch B**<br>`feat/s7-healing-histogram-engine` | **Frontend Dev 1** | `src/types/darkknight.ts` *(adds all Sprint 7 types & `EditSettings` fields verbatim per Section 3)*<br>`src/engine/shaders/{colorPass.frag.ts, spatialDisplayPass.frag.ts}`, `src/engine/webglRenderer.ts`, `src/engine/pipeline/{luts.ts, color.ts, spatial.ts, index.ts}` *(256×1 RGBA8 `u_pointCurveLut`, Camera Calibration matrix uniform, Spot Healing/Clone up to 32 spots)*<br>`src/store/{DevelopContext.tsx, ViewportContext.tsx}` *(Spot CRUD, `spotMode`, `activeSpotId`, `appliedPreset` & `presetAmount` 0–200%, `.dkpreset` import/export)*<br>`src/components/Histogram.tsx` *(Direct 5-Zone Interactive Histogram Scrubbing)*<br>`src/components/SpotOverlay.tsx` *(new — draggable Heal/Clone target & source circles)*<br>`src/components/DevelopView.tsx`, `src/components/DevelopLeftPanels.tsx` *(or `LeftPanel.tsx` Presets Amount + `.dkpreset`)*, `src/components/KeyboardShortcuts.ts`<br>`src/styles/sprint07-engine.css` *(new)*<br>`package.json` *(version `0.7.0`)* |
| **Branch C**<br>`feat/s7-calibration-pointcurve-ui` | **Frontend Dev 2** | **100% new isolated files — zero edits to existing Sprint 1–6 files!**<br>`src/types/masteryTools.ts` *(new — standalone types matching Section 3 verbatim)*<br>`src/engine/masteryMath.ts` *(new — Fritsch–Carlson spline & 256-LUT builder, Camera Calibration 3×3 matrix math, Spot Heal/Clone math, `.dkpreset` JSON validator)*<br>`src/components/PointCurveEditor.tsx` *(new — interactive SVG `RGB` / `Red` / `Green` / `Blue` Point Curve editor)*<br>`src/components/CameraCalibrationPanel.tsx` *(new — collapsible Camera Calibration panel)*<br>`src/components/SpotRemovalPanel.tsx` *(new — collapsible Spot Removal inspector panel)*<br>`src/styles/masteryPanels.css` *(new)*<br>`src/engine/__tests__/masteryMath.test.ts` *(new — comprehensive Vitest unit suite)* |

### Post-Merge Integration Wiring (Tiny ~18-Line Step After Merging A + B + C)
1. Import `sprint07-engine.css` and `masteryPanels.css` in `src/main.tsx`.
2. Add `Parametric | Point` tab toggle inside `src/components/ToneCurvePanel.tsx` mounting `<PointCurveEditor />` (keeping Parametric as default so Sprint 3 `AC-3.7` remains 100% unchanged!).
3. Mount `<SpotRemovalPanel />` and `<CameraCalibrationPanel />` inside `src/components/DevelopPanel.tsx`.
4. Add `Q` (Spot Removal) and Direct Histogram Scrubbing hint to `ShortcutsModal.tsx`.

---

## 3. Frozen Shared Data Contract (`EditSettings` Sprint 7 Extensions)

> **CRITICAL RUST NOTE:** In `src-tauri/src/models.rs`, the 4 point curve vectors (`point_curve_rgb`, `point_curve_red`, `point_curve_green`, `point_curve_blue`) MUST use `#[serde(default = "default_identity_curve")]` returning `vec![CurvePoint { x: 0.0, y: 0.0 }, CurvePoint { x: 1.0, y: 1.0 }]` — NOT bare `#[serde(default)]` (which yields an empty `Vec` on legacy Sprint 1–6 JSON rows!). `spots` uses `#[serde(default)]` (empty `Vec`), and all 7 `cal_*` fields use `#[serde(default)]` (`0.0`).

### 3.1 Canonical TypeScript & Rust Schema (`#[serde(rename_all = "camelCase")]`)

```ts
export interface CurvePoint {
  x: number; // 0.0..1.0, sorted strictly ascending
  y: number; // 0.0..1.0
}

export type PointCurveChannel = "rgb" | "red" | "green" | "blue";

export type SpotMode = "heal" | "clone";

export interface SpotRemoval {
  id: string;       // UUID v4
  mode: SpotMode;   // "heal" | "clone"
  targetX: number;  // 0.0..1.0 normalized post-crop UV
  targetY: number;  // 0.0..1.0
  sourceX: number;  // 0.0..1.0
  sourceY: number;  // 0.0..1.0
  radius: number;   // 0.005..0.15 normalized to image height, default 0.028
  feather: number;  // 0..100, default 50
  opacity: number;  // 1..100, default 100
}

export interface DkPresetFile {
  format: "darkknight-preset";
  version: 1;
  name: string;
  category: string;
  edits: EditSettings;
}

// Added to EditSettings (Sprint 7):
export interface EditSettings {
  // ...all Sprint 1–6 fields unchanged...

  // RGB Point Tone Curves (default [{x:0,y:0},{x:1,y:1}], max 16 pts/channel)
  pointCurveRgb: CurvePoint[];
  pointCurveRed: CurvePoint[];
  pointCurveGreen: CurvePoint[];
  pointCurveBlue: CurvePoint[];

  // Spot Removal / Healing & Clone (default [], max 32 spots)
  spots: SpotRemoval[];

  // Camera Color Calibration (all default 0.0, clamped -100..100)
  calShadowTint: number;
  calRedHue: number;
  calRedSat: number;
  calGreenHue: number;
  calGreenSat: number;
  calBlueHue: number;
  calBlueSat: number;
}
```

### 3.2 Clamping & `hasEdits` Rules
- `MAX_CURVE_POINTS = 16` per channel; `MAX_SPOTS = 32` per photo.
- `sanitizeCurvePoints(pts)`: clamps `x, y` to `[0, 1]`, sorts ascending by `x`, merges points closer than `0.005` in `x`, ensures `>= 2` points (fallback `[(0,0), (1,1)]`).
- `isIdentityCurve(pts)`: returns `true` if `pts.length === 2 && pts[0].x <= 0.001 && pts[0].y <= 0.001 && pts[1].x >= 0.999 && pts[1].y >= 0.999`.
- `hasEdits(edits)` returns `true` if any point curve is non-identity, `spots.length > 0`, or any `cal*` field is non-zero (in addition to Sprint 1–6 checks).
- **Zero new IPC commands required!** Existing `update_photo_edits`, `reset_photo_edits`, `export_photo`, `export_batch`, `create_preset`, `create_snapshot`, and `export_xmp_sidecar` persist and carry all Sprint 7 fields automatically.

---

## 4. Shared Mathematical Parity (WebGL2, TypeScript & Rust)

### 4.1 Spot Removal — Heal & Clone (Applied Post-Geometry, Pre-Color Grading)
For each spot `s` in `spots[0..min(32, len)]`:
- Aspect-true circular distance: `dx = (u - s.targetX) * (width / max(height, 1.0))`, `dy = v - s.targetY`, `dist = sqrt(dx*dx + dy*dy)`.
- Skip if `dist >= s.radius`.
- Radial feather mask: `inner = s.radius * clamp(1.0 - s.feather / 100.0, 0.0, 0.999)`, `alpha = (1.0 - smoothstep(inner, s.radius, dist)) * (s.opacity / 100.0)`.
- Source sample coordinate: `srcU = clamp(s.sourceX + (u - s.targetX), 0.0, 1.0)`, `srcV = clamp(s.sourceY + (v - s.targetY), 0.0, 1.0)`.
- **`"clone"`**: `patchRgb = sample(srcU, srcV)`.
- **`"heal"`**: 4-tap ring mean at radius `s.radius` around target (`tgtMean`) and source (`srcMean`); `patchRgb = clamp(srcRgb + (tgtMean - srcMean) * 0.75, 0.0, 1.0)` (preserves crisp source texture while matching target brightness & color cast!).
- Blend: `rgb = mix(rgb, patchRgb, alpha)`.

### 4.2 Camera Color Calibration (Applied After Basic Stage B, Before Tone Curve)
Skip when all 7 `cal*` fields are `0`.
1. **Shadow Tint (`calShadowTint ∈ [-100, 100]`)**:
   - `lum = 0.2126*r + 0.7152*g + 0.0722*b`, `st = (calShadowTint / 100.0) * 0.20 * pow(1.0 - lum, 2.0)`
   - `r = clamp(r + st * 0.5, 0, 1)`, `g = clamp(g - st, 0, 1)`, `b = clamp(b + st * 0.5, 0, 1)`.
2. **White-Preserving 3×3 Primary Calibration Matrix**:
   - `rh = (calRedHue/100)*0.35`, `gh = (calGreenHue/100)*0.35`, `bh = (calBlueHue/100)*0.35`
   - `rs = 1 + (calRedSat/100)*0.65`, `gs = 1 + (calGreenSat/100)*0.65`, `bs = 1 + (calBlueSat/100)*0.65`
   - Base shifted primary columns:
     - `pr = (1.0, max(0, rh), max(0, -rh))`
     - `pg = (max(0, -gh), 1.0, max(0, gh))`
     - `pb = (max(0, bh), max(0, -bh), 1.0)`
   - Saturate each column around its channel mean `(c.r + c.g + c.b) / 3.0` by `rs`, `gs`, `bs`.
   - Row-normalize the resulting 3×3 matrix `M` (`rowSum_k = pr'[k] + pg'[k] + pb'[k]`, divide row `k` by `max(rowSum_k, 1e-4)`) so **`M * (1, 1, 1) == (1, 1, 1)`** (neutral grays and pure white remain strictly unshifted!).
   - Output `rgb = clamp(M * rgb, 0.0, 1.0)`.

### 4.3 Monotonic Fritsch–Carlson Cubic Hermite Point Curve (256-Entry Composed LUT)
Applied right after Parametric 4-Zone Tone Curve:
1. Build 1D Fritsch–Carlson monotonic cubic Hermite spline (`evaluateMonotonicSpline(points, x)`):
   - Secant slopes `d[i] = (y[i+1] - y[i]) / max(x[i+1] - x[i], 1e-6)`; endpoints `m[0] = d[0]`, `m[n-1] = d[n-2]`; interior `m[i] = (d[i-1]*d[i] <= 0) ? 0 : 0.5*(d[i-1] + d[i])`.
   - Monotonicity constraint: if `|d[i]| < 1e-6`, `m[i] = m[i+1] = 0`; else if `hypot(m[i]/d[i], m[i+1]/d[i]) > 3.0`, scale both tangents by `3.0 / hypot` so splines NEVER overshoot or invert!
   - Evaluate standard Hermite basis `h00*y0 + h10*h*m0 + h01*y1 + h11*h*m1`, clamped `[0, 1]`.
2. Precompute a **256×1 RGBA8 composed LUT**: for `i = 0..255`, `u = i / 255.0`, `mid = eval(rgbPts, u)`:
   - `LUT[i].r = eval(redPts, mid)`
   - `LUT[i].g = eval(greenPts, mid)`
   - `LUT[i].b = eval(bluePts, mid)`
3. Upload as WebGL2 256×1 `LINEAR` texture `u_pointCurveLut` (and lookup directly in TS & Rust) for exact zero-branch parity!

---

## 5. UI / UX Specification by Branch

### 5.1 Branch B — Direct Histogram Scrubbing, Spot Overlay (`Q`) & Preset Strength (`0–200%`)
- **Direct Interactive Histogram Scrubbing (`Histogram.tsx`)**:
  - Divides the histogram width into the 5 classic tonal zones:
    - `0–15%`: **Blacks** (`blacks`)
    - `15–38%`: **Shadows** (`shadows`)
    - `38–62%`: **Exposure** (`exposure`)
    - `62–85%`: **Highlights** (`highlights`)
    - `85–100%`: **Whites** (`whites`)
  - Hovering over the histogram highlights the active tonal zone column with a subtle `rgba(255,255,255,0.08)` tint and displays a crisp HUD label pill (`data-testid="histogram-zone-label"`, e.g. `"Exposure +0.45"`).
  - Pointer-dragging horizontally scrubs the corresponding Basic slider live at 60fps (`dx` mapped proportionally to slider range, e.g. `1px = 0.02 EV` for Exposure, `1px = 1` unit for others) and commits a single History step on pointer release!
- **On-Canvas Spot Removal Overlay (`SpotOverlay.tsx`, `Q` key or `btn-spot-mode`)**:
  - Cursor switches to circular brush crosshair matching current `radius`.
  - Clicking empty canvas places a new spot at `(u, v)` with auto-computed clean source `(clamp(u + 0.07, 0.05, 0.95), clamp(v - 0.03, 0.05, 0.95))` and commits `"Add Heal Spot"` / `"Add Clone Spot"` to History.
  - Renders target ring (`data-testid="spot-target-{id}"`, solid `#4c8bf5` when active) and source ring (`data-testid="spot-source-{id}"`, dashed `#e0e0e0`) connected by a subtle directional arrow; both rings are draggable at 60fps.
  - Pressing `Delete` / `Backspace` deletes the active spot; pressing `Q` or `Escape` exits Spot Mode cleanly.
- **Preset Strength (`0–200%`) & `.dkpreset` Import/Export (`DevelopLeftPanels.tsx` / `LeftPanel.tsx`)**:
  - When a preset is applied, display the **Amount** slider (`data-testid="slider-preset-amount"`, `0`–`200`, default `100`, readout `data-testid="slider-value-preset-amount"` showing `"100%"`) right at the top of the Presets panel!
  - Add compact **`Import .dkpreset`** (`data-testid="btn-import-preset"`) and per-preset **`Export .dkpreset`** (`data-testid="btn-export-preset-{id}"`) actions.

### 5.2 Branch C — Point Curve Editor, Camera Calibration & Spot Removal Panels
- **Point Curve Editor (`PointCurveEditor.tsx`, `data-testid="panel-point-curve"`)**:
  - Tabbed inside `ToneCurvePanel.tsx` (`data-testid="curve-mode-parametric"` | `data-testid="curve-mode-point"`).
  - Channel buttons: **`RGB`** (`point-curve-channel-rgb`), **`Red`** (`point-curve-channel-red`), **`Green`** (`point-curve-channel-green`), **`Blue`** (`point-curve-channel-blue`) — curve stroke color matches active channel (`#e0e0e0`, `#e05252`, `#52c46c`, `#4c8bf5`).
  - Interactive `220×160` SVG canvas (`data-testid="point-curve-svg"`):
    - Live Fritsch–Carlson `<path data-testid="point-curve-path">`.
    - Click empty area on curve canvas to insert a control point (`point-curve-handle-{idx}`).
    - Drag any handle smoothly (including left/right endpoints for filmic matte lifted blacks or muted whites!).
    - Double-click an interior handle to delete it; `Reset Channel` (`btn-reset-point-curve`) restores `[(0,0), (1,1)]`.
- **Camera Calibration Panel (`CameraCalibrationPanel.tsx`, `data-testid="panel-calibration"`)**:
  - Collapsible Develop panel with 7 sliders (`calShadowTint`, `calRedHue`, `calRedSat`, `calGreenHue`, `calGreenSat`, `calBlueHue`, `calBlueSat`), color-coded section headers (`Shadows`, `Red Primary`, `Green Primary`, `Blue Primary`), double-click label reset, and `Reset Calibration` (`btn-reset-calibration`).
- **Spot Removal Panel (`SpotRemovalPanel.tsx`, `data-testid="panel-spot-removal"`)**:
  - Mode toggle: **`Heal`** (`spot-mode-heal`) | **`Clone`** (`spot-mode-clone`).
  - Sliders: `Size` (`slider-spot-radius`), `Feather` (`slider-spot-feather`), `Opacity` (`slider-spot-opacity`).
  - Spot list (`spot-list-item-{id}` with delete button `btn-delete-spot-{id}`) + `Clear All Spots` (`btn-clear-spots`).

---

## 6. Keyboard Shortcuts (Sprint 7 Additions)

| Key | Scope | Action |
| :--- | :--- | :--- |
| `Q` | Develop Module (photo selected) | Toggle **Spot Removal (Heal/Clone) Mode** |
| `Delete` / `Backspace` | Spot Removal Mode (spot selected) | Delete active Spot Removal pin |
| `Escape` | Spot Removal Mode Active | Exit **Spot Removal Mode** |

---

## 7. Required `data-testid` Hooks (Sprint 7 Additions)

- **Histogram Scrubbing, Spot Canvas & Preset Amount (Branch B)**:
  - `histogram-zone-label`
  - `btn-spot-mode`, `spot-canvas-overlay`, `spot-target-{id}`, `spot-source-{id}`
  - `slider-preset-amount`, `slider-value-preset-amount`, `btn-import-preset`, `btn-export-preset-{id}`
- **Point Curve, Calibration & Spot Panel (Branch C)**:
  - `curve-mode-parametric`, `curve-mode-point`, `panel-point-curve`, `point-curve-channel-rgb`, `point-curve-channel-red`, `point-curve-channel-green`, `point-curve-channel-blue`, `point-curve-svg`, `point-curve-path`, `point-curve-handle-{index}`, `btn-reset-point-curve`
  - `panel-calibration`, `btn-reset-calibration`, plus `slider-${key}`, `slider-value-${key}`, `slider-label-${key}` for all 7 `cal*` keys
  - `panel-spot-removal`, `spot-mode-heal`, `spot-mode-clone`, `slider-spot-radius`, `slider-spot-feather`, `slider-spot-opacity`, `spot-list-item-{id}`, `btn-delete-spot-{id}`, `btn-clear-spots`

---

## 8. Acceptance Criteria (`AC-7.1` through `AC-7.10`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-7.1** | **A** | **Rust Backward-Compatible Schema** | Rust integration tests verify Sprint 1–6 legacy `EditSettings` JSON deserializes cleanly with identity curves `[(0,0),(1,1)]` on all 4 channels, `spots: []`, and all 7 `cal* == 0.0`, and round-trips in camelCase JSON. |
| **AC-7.2** | **A** | **Rust Point Curve, Calibration & Spot Export Parity** | Rust integration tests verify `export_photo`: (a) lifting `pointCurveRgb[0].y = 0.2` raises black pixels from `0` to `~51`; (b) Camera Calibration (`calBlueHue = -100, calBlueSat = +80`) shifts blue pixels toward cyan while keeping pure white `(255,255,255)` and mid-gray `(128,128,128)` neutral (`<= 2` channel diff); (c) a Clone spot copies distinct source pixel colors into target radius while leaving distant pixels unchanged; source bytes remain immutable. |
| **AC-7.3** | **B** | **Direct Interactive Histogram Scrubbing** | Hovering `develop-histogram` displays `histogram-zone-label` matching the hovered tonal zone (`Blacks`/`Shadows`/`Exposure`/`Highlights`/`Whites`). Dragging horizontally across the center (`Exposure`) zone measurably updates `slider-value-exposure` AND shifts `develop-canvas` brightness in real time, committing one undoable History entry on release. |
| **AC-7.4** | **B** | **On-Canvas Spot Healing & Clone (`Q`)** | Pressing `Q` (or clicking `btn-spot-mode`) activates `spot-canvas-overlay`. Clicking on the canvas creates a spot displaying `spot-target-{id}` and `spot-source-{id}`, persists across `page.reload()`, measurably alters pixels inside the target circle on `develop-canvas`, and deletes cleanly via `btn-delete-spot-{id}` or `Delete` key. |
| **AC-7.5** | **B** | **Preset Strength (`0–200%`) & `.dkpreset` Share** | Applying a preset (e.g., `Golden Hour`) reveals `slider-preset-amount` at `100%`. Sliding to `0%` restores neutral edits; sliding to `150%` amplifies numeric preset sliders proportionally (clamped within bounds) and updates `develop-canvas`. Exporting `.dkpreset` generates valid `darkknight-preset` JSON, and importing a `.dkpreset` JSON creates a new User Preset cleanly. |
| **AC-7.6** | **C** | **Interactive RGB / R / G / B Point Tone Curve** | Switching to `curve-mode-point` displays `panel-point-curve` and `point-curve-svg`. Clicking the curve adds a handle (`point-curve-handle-*`), updating `point-curve-path` and `develop-canvas` pixels; switching to `point-curve-channel-blue` and lifting shadows shifts dark pixels visibly bluer; double-clicking an interior handle removes it; `btn-reset-point-curve` restores identity. |
| **AC-7.7** | **C** | **Camera Color Calibration Panel** | Expanding `panel-calibration` renders all 7 sliders. Setting `calBlueHue = -100` & `calBlueSat = +80` (and `calShadowTint = +80`) visibly shifts colors on `develop-canvas` and persists across photo switches & reload; `btn-reset-calibration` zeroes all 7 sliders cleanly. |
| **AC-7.8** | **C** | **Spot Removal Panel & Pure Math Unit Suite** | `panel-spot-removal` toggles `Heal` / `Clone`, adjusts `Size`/`Feather`/`Opacity` for active spots, and `btn-clear-spots` removes all spots in one undoable step. `masteryMath.test.ts` passes 100% verifying Fritsch–Carlson monotonicity (zero overshoot), Calibration white preservation, Spot Heal/Clone blending, and `.dkpreset` JSON validation. |
| **AC-7.9** | **All** | **Undo/Redo, Before/After & Copy/Paste Integration** | Point Curves, Camera Calibration, Spot Removal, Histogram Scrubbing, and Preset Amount all integrate seamlessly with Undo/Redo (`Ctrl+Z`/`Ctrl+Shift+Z`), Before/After (`\` & `Y`), and Reset All (`btn-reset-edits`). |
| **AC-7.10** | **All** | **End-to-End Integration & Zero Regressions** | After merging Branches A + B + C: `tsc --noEmit` (0 errors), 100% Vitest tests green, Vite production build green, and full Playwright E2E suite across Sprint 1–7 + S4.5/S6.5 passes with 0 console errors and 0 page errors. |
