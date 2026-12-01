# Deepening Sprint D7 Specification (`v0.17.0`) — Tactile Darkroom Craft: On-Canvas Live Mask Feathering, Tone Curve Histogram Underlay & Final Modularity Hygiene

**Sprint Type:** **Full-Time Tactile Darkroom Craft, EXIF Fidelity & Final Modularity Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Spec Ready — Runs Immediately After Deepening Sprint D6 (`v0.16.0` — 350/350 Vitest 0 stderr, 17/17 perf benchmarks, 94-test E2E)  
**Architect Tasks Closed:** `ARCH-033` (Interactive On-Canvas Live Mask Feathering & Auto Overlay) + Final Modularity Hygiene (`ColorGradingPanel.tsx` & `ViewportContext.tsx` `< 480 LOC`) + Exported EXIF Round-Trip Verification  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Craft & Full Regression Gate  
**Quality Gate:** Rust EXIF Round-Trip & RF-S Fallback Tests + Vitest (`curveHistogram.test.tsx`, `maskCanvasLive.test.tsx`, 0 stderr) + Playwright E2E (`AC-D7.1` through `AC-D7.7`) *(100% zero-regression across all 94 Sprint 1–D6 E2E tests)*

---

## 1. Sprint Goal & Photographer Value

Deepening Sprint D7 (`v0.17.0`) brings three signature tactile darkroom details directly to the photographer's fingertips while finishing our final modularization hygiene and verifying round-trip EXIF fidelity on real exports:

1. **Live Tone Curve Histogram Underlay (`PointCurveEditor` & `ToneCurvePanel`)**: See the exact tonal distribution directly behind both the Parametric and Point Tone Curve grids (switching automatically to Red, Green, or Blue channel distributions when editing individual RGB point curves!) via `histogramChannel.ts` with **zero React tree re-renders**.
2. **Tactile On-Canvas Live Mask Feathering & Auto Ruby-Red Overlay (`MaskCanvasOverlay`)**: Dragging any Linear Gradient pin or Radial Gradient handle **automatically illuminates the Ruby-Red Mask Overlay while dragging** (even when `O` is off—matching standard *"Auto"* overlay behavior!), introduces a **draggable inner Radial Feather Ring handle**, adds **`Shift`-locked circular Radial / 45°-snapped Linear angle dragging**, and displays a crisp live HUD pill (`Feather 45%` / `Angle 90°`) during drag!
3. **Final Modularity Hygiene & Exported EXIF Round-Trip Depth**: Slim `ColorGradingPanel.tsx` (`715 → < 450 LOC`) and `ViewportContext.tsx` (`740 → < 480 LOC`), auto-sync exported EXIF `Software` tag via `concat!("DarkKnight ", env!("CARGO_PKG_VERSION"))`, add Canon RF-S/EOS R50 `LensSpecification` & MakerNote lens fallbacks, and verify exported JPEG/PNG/TIFF16 EXIF round-trips cleanly back through `extract_exif` / `kamadak-exif`!

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Scope | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d7-curve-histogram-underlay` | **Frontend Dev 1** | Tone Curve Histogram Underlay + `ColorGradingPanel` Split | `package.json` *(version `0.17.0`)*<br>`src/components/CurveHistogramUnderlay.tsx` *(new, `< 140 LOC` — SVG histogram silhouette subscribed directly to `histogramChannel.ts`)*<br>`src/components/PointCurveEditor.tsx` *(mounts underlay for `rgb`/`red`/`green`/`blue`, sets `data-has-histogram` on `point-curve-svg`)*<br>`src/components/ToneCurvePanel.tsx` *(mounts luminance underlay, sets `data-has-histogram` on `tone-curve-svg`)*<br>`src/components/ColorWheelControl.tsx` *(new, `< 260 LOC`)*<br>`src/components/DetailGrainSection.tsx` *(new, `< 220 LOC`)*<br>`src/components/ColorGradingPanel.tsx` *(`715 → < 450 LOC`, 100% `data-testid`s preserved)*<br>`src/components/__tests__/curveHistogram.test.tsx` *(new)* |
| **Branch B**<br>`deep/d7-mask-canvas-live-feather` | **Frontend Dev 2** | `ARCH-033` On-Canvas Live Mask Feathering + `ViewportContext` Split | **ZERO overlap with Branch A or Branch C!**<br>`src/store/viewportToolHelpers.ts` *(new, `< 260 LOC` — extracted pure mask/spot/crop/loupe viewport helpers)*<br>`src/store/ViewportContext.tsx` *(`740 → < 480 LOC`; adds transient `isMaskDragging` + `setIsMaskDragging`)*<br>`src/components/DevelopView.tsx` *(renders effective mask overlay `showMaskOverlay \|\| isMaskDragging` + `data-mask-overlay-auto`)*<br>`src/components/MaskCanvasOverlay.tsx` *(auto Ruby-Red overlay during drag, draggable inner `mask-radial-feather-handle`, `Shift` 45°-snap Linear / circular Radial lock, live `mask-drag-hud`)*<br>`src/styles/maskCanvas.css`<br>`src/components/__tests__/maskCanvasLive.test.tsx` *(new)* |
| **Branch C**<br>`deep/d7-rust-exif-parser-tests` | **Rust Dev** | Real-World RAW/EXIF Depth & Version Sync | **Exclusively `src-tauri/**` — ZERO overlap with Branch A or Branch B!**<br>`src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` *(version `0.17.0`)*<br>`src-tauri/src/imaging/metadata_inject.rs` *(dynamic EXIF `Software`: `concat!("DarkKnight ", env!("CARGO_PKG_VERSION"))`)*<br>`src-tauri/src/imaging/exif.rs` *(Canon RF-S / EOS R50 `LensSpecification` & MakerNote lens-ID fallback)*<br>`src-tauri/tests/backend_integration_tests.rs` *(JPEG/PNG/TIFF16 exported EXIF round-trip & Canon RF-S fallback tests)* |

### Post-Merge Integration Checklist (Tiny Verification After Merging A + B + C)
1. Confirm `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, and `src-tauri/tauri.conf.json` all match `"0.17.0"`.
2. Run `npx tsc --noEmit`, `npm test` (0 stderr warnings), `npm run bench`, `npm run build`, and full Playwright E2E suite (all 94 Sprint 1–D6 tests + new D7 tests).

---

## 3. Detailed Engineering Specifications by Branch

### 3.1 Branch A — Live Tone Curve Histogram Underlay & `ColorGradingPanel` Modularization

1. **Zero-Re-Render SVG Histogram Underlay (`src/components/CurveHistogramUnderlay.tsx`, `< 140 LOC`)**:
   - Subscribes directly to `useHistogramData()` from `src/store/histogramChannel.ts` (so slider scrubs re-render ONLY the lightweight SVG `<path>`, **0** re-renders of parent `DevelopPanel`!).
   - Downsamples the 256-bin histogram into 64 crisp buckets normalized by `maxBin` (clamped safely against division by zero), emitting a closed area `<path data-testid="curve-histogram-path">` anchored to the bottom baseline of the curve SVG viewBox.
   - Channel-aware fills:
     - `channel === "rgb"` (and Parametric `ToneCurvePanel`): `luma` bins filled `rgba(255, 255, 255, 0.14)`
     - `channel === "red"`: `r` bins filled `rgba(224, 72, 72, 0.22)`
     - `channel === "green"`: `g` bins filled `rgba(76, 184, 102, 0.22)`
     - `channel === "blue"`: `b` bins filled `rgba(74, 137, 220, 0.22)`
   - Sets `data-has-histogram="true"` on `tone-curve-svg` and `point-curve-svg` whenever valid non-empty histogram bins are rendered (`"false"` when histogram is null/empty).
2. **`ColorGradingPanel.tsx` Split (`715 LOC → < 450 LOC`)**:
   - Extract `src/components/ColorWheelControl.tsx` (`< 260 LOC`) for Split Toning Highlights/Shadows Hue, Saturation, Balance & color swatch indicators.
   - Extract `src/components/DetailGrainSection.tsx` (`< 220 LOC`) for Sharpness, Film Grain, and Noise Reduction section composition.
   - Preserve **100%** of existing `panel-color-grading`, `panel-detail`, and slider `data-testid`s verbatim.

---

### 3.2 Branch B — Interactive On-Canvas Live Mask Feathering & `ViewportContext` Modularization (`ARCH-033`)

1. **Auto Ruby-Red Overlay While Dragging (`MaskCanvasOverlay.tsx` + `DevelopView.tsx`)**:
   - `ViewportContext` holds transient `isMaskDragging: boolean` (default `false`, never persisted).
   - `onPointerDown` on ANY Linear (`mask-handle-start`, `mask-handle-end`) or Radial (`mask-handle-center`, `mask-handle-radius-x`, `mask-handle-radius-y`, `mask-radial-feather-handle`) handle calls `setIsMaskDragging(true)`.
   - `DevelopView.tsx` passes `showMaskOverlay || isMaskDragging` to `DevelopRenderer.render(...)` and sets `data-mask-overlay-auto={isMaskDragging ? "true" : "false"}` on `develop-canvas`.
   - `onPointerUp` / `onPointerCancel` immediately calls `setIsMaskDragging(false)` so the red overlay disappears smoothly if `O` wasn't pinned on!
2. **Draggable Inner Radial Feather Ring (`mask-radial-feather-handle`)**:
   - For active Radial masks, render a second inner dashed SVG ellipse at semi-axes `(rx * innerScale, ry * innerScale)` where `innerScale = clamp(1 - mask.feather / 100, 0.02, 0.99)`.
   - Place a distinct diamond/ring handle (`data-testid="mask-radial-feather-handle"`) on the inner ellipse (top/north or northwest rim so it never collides with East `radius-x` or South `radius-y` handles!).
   - Dragging the feather handle computes normalized elliptical distance `d = hypot((u - cx) / rx, (v - cy) / ry)` and maps `feather = clamp(Math.round((1 - d) * 100), 0, 100)` live at 60fps, committing ONE History step (`"Mask Feather 45%"`) on release!
3. **`Shift`-Locked Precision Geometry & Live Drag HUD (`mask-drag-hud`)**:
   - **Linear `Shift`-Snap**: When `e.shiftKey` is held while dragging `mask-handle-start` or `mask-handle-end`, snap the `(dx, dy)` gradient vector angle to the nearest **45° multiple** (`Math.round(angle / (PI / 4)) * (PI / 4)`), preserving vector length cleanly.
   - **Radial `Shift`-Lock**: When `e.shiftKey` is held while dragging `mask-handle-radius-x` or `mask-handle-radius-y`, lock equal physical radius (`radiusY = radiusX * aspect` or `radiusX = radiusY / aspect`, clamped to `[0.02, 1.5]`) for a true 1:1 geometric circle!
   - **Live Drag HUD Pill (`data-testid="mask-drag-hud"`)**: Rendered near the top-center of `mask-canvas-overlay` ONLY while dragging, showing tabular live metrics:
     - Feather drag: `"Feather 45%"`
     - Linear drag: `"Angle 90°"` (plus `" · Snapped"` when `Shift` held)
     - Radial drag: `"Radius 30% × 30%"` (plus `" · Circle"` when `Shift` held)
4. **`ViewportContext.tsx` Split (`740 LOC → < 480 LOC`)**:
   - Extract pure geometry/tool helper logic into `src/store/viewportToolHelpers.ts` (`< 260 LOC`) with zero breaking changes to `useViewport()` consumers.

---

### 3.3 Branch C — Dynamic EXIF `Software`, Canon RF-S Fallbacks & EXIF Round-Trip Tests

1. **Dynamic Release Version in Exported EXIF (`metadata_inject.rs`)**:
   - Replace hardcoded `"DarkKnight ..."` `Software` tag string with `concat!("DarkKnight ", env!("CARGO_PKG_VERSION"))` so every exported JPEG, PNG, and 16-bit TIFF automatically stamps `"DarkKnight 0.17.0"` (and tracks every future release bump automatically!).
2. **Canon RF-S / EOS R50 EXIF Lens Fallbacks (`src-tauri/src/imaging/exif.rs`)**:
   - Extraction priority order for `ExifData.lens`:
     1. Standard EXIF `Tag::LensModel` (`0xA434`, e.g., `"RF-S18-45mm F4.5-6.3 IS STM"`).
     2. Canon MakerNote / known RF-S & RF lens-ID fallback lookup helper (`resolve_canon_lens_fallback`) covering popular EOS R50 lenses (`RF-S18-45mm F4.5-6.3 IS STM`, `RF-S18-150mm F3.5-6.3 IS STM`, `RF50mm F1.8 STM`, `RF35mm F1.8 MACRO IS STM`, `RF24-70mm F2.8 L IS USM`).
     3. Standard EXIF `Tag::LensSpecification` (`0xA432` 4-rational `[minFL, maxFL, minF, maxF]`) formatted cleanly (e.g., `"18-45mm f/4.5-6.3"` or `"50mm f/1.8"` for primes).
3. **Exported EXIF Round-Trip Integration Tests (`backend_integration_tests.rs`)**:
   - Export an EOS R50 photo with full EXIF to **JPEG**, **PNG**, and **16-bit TIFF** (`include_exif: true`), re-parse the exported files via `kamadak-exif` / `imaging::exif::extract_exif`, and assert exact round-trip fidelity of `camera_make`, `camera_model`, `lens`, `iso`, `aperture`, `shutter_speed`, `focal_length`, and `Software == "DarkKnight 0.17.0"`.

---

## 4. Required `data-testid` Hooks (D7 Additions)

*(All Sprint 1–10 & D1–D6 `data-testid`s MUST remain 100% intact.)*
- **Tone Curve Histogram Underlay (Branch A)**:
  - `data-has-histogram="true" | "false"` attribute on `tone-curve-svg` and `point-curve-svg`
  - `curve-histogram-path` (SVG `<path>` inside `CurveHistogramUnderlay`)
- **On-Canvas Live Mask Feathering (Branch B)**:
  - `mask-radial-feather-handle` (draggable inner feather ring handle on active Radial masks)
  - `mask-drag-hud` (live angle/feather/radius HUD pill displayed while dragging a mask handle)
  - `data-mask-overlay-auto="true" | "false"` attribute on `develop-canvas`

---

## 5. Acceptance Criteria (`AC-D7.1` through `AC-D7.7`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D7.1** | **A** | **Live Tone Curve Histogram Underlay** | In Develop, both `tone-curve-svg` (Parametric) and `point-curve-svg` (Point) set `data-has-histogram="true"` and render a non-empty `curve-histogram-path`. Switching `PointCurveEditor` channels (`RGB` → `Red` → `Green` → `Blue`) updates the underlay path/fill tint cleanly with 0 parent `DevelopPanel` re-renders (`curveHistogram.test.tsx` + Playwright E2E). |
| **AC-D7.2** | **A** | **`ColorGradingPanel.tsx` Modularization** | `ColorWheelControl.tsx` (`< 260 LOC`) and `DetailGrainSection.tsx` (`< 220 LOC`) are extracted so `ColorGradingPanel.tsx` drops **`< 450 LOC`**, preserving 100% of existing Color Grading & Detail/Grain `data-testid`s. |
| **AC-D7.3** | **B** | **Auto Ruby-Red Overlay During Mask Handle Drag** | With a Linear or Radial mask active and `showMaskOverlay === false` (`O` OFF), pressing pointer down and dragging `mask-handle-start` or `mask-handle-center` sets `data-mask-overlay-auto="true"` on `develop-canvas`, displays `mask-drag-hud`, and visibly renders the Ruby-Red Mask Overlay during drag; releasing pointer immediately sets `data-mask-overlay-auto="false"` and hides `mask-drag-hud`! |
| **AC-D7.4** | **B** | **Draggable Radial Feather Ring & `Shift`-Locked Constraints** | Adding a Radial Gradient displays `mask-radial-feather-handle`; dragging it inward/outward updates `slider-mask-feather` live and shows `"Feather N%"` in `mask-drag-hud` (committing 1 History step on release). Unit tests (`maskCanvasLive.test.tsx`) verify `Shift` snaps Linear gradient angles to exact 45° multiples and locks Radial drags to true circles. |
| **AC-D7.5** | **B** | **`ViewportContext.tsx` Modularization** | `src/store/viewportToolHelpers.ts` (`< 260 LOC`) extracts pure viewport tool helpers so `ViewportContext.tsx` drops **`< 480 LOC`** with zero regressions across zoom/pan/crop/spot/mask/soft-proof tests. |
| **AC-D7.6** | **C** | **Rust EXIF `Software` Auto-Sync, RF-S Fallback & Round-Trip** | `metadata_inject.rs` stamps `concat!("DarkKnight ", env!("CARGO_PKG_VERSION"))` (`"DarkKnight 0.17.0"`). Rust integration tests verify exported JPEG, PNG, and 16-bit TIFF EXIF round-trip cleanly through `extract_exif` / `kamadak-exif`, and `exif.rs` cleanly resolves Canon RF-S `LensSpecification` & MakerNote lens fallbacks. |
| **AC-D7.7** | **All** | **Full Zero-Regression Gate (`v0.17.0`)** | `package.json`, `Cargo.toml`, `Cargo.lock`, and `tauri.conf.json` all synced to `0.17.0`; `npx tsc --noEmit` (0 errors), 100% Vitest + quality + perf + resilience suites green (**0 stderr warnings**), Vite production build green, and **100% pass across all Sprint 1–10 + D1–D7 Playwright E2E tests** with 0 console/page errors! |
