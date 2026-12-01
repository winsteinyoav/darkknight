# Deepening Sprint D9 Specification (`v0.19.0`) — Live WebGL2 GPU Parity Gate, On-Canvas Color Range Eyedropper, Perspective/Upright Keystone & Presets Quick-Search/Favorites (`ARCH-038`–`ARCH-041`)

**Sprint Type:** **Full-Time GPU Parity Assurance, Architectural Optical Craft & Presets Ergonomics Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Spec Ready — Runs Immediately After Deepening Sprint D8 (`v0.18.0` — 100-test E2E, 37/37 ARCH closed, 0 production files `> 650 LOC`)  
**Architect Tasks Closed:** `ARCH-038` (Real-Chrome Live WebGL2 GPU 74-Vector Golden Parity Gate), `ARCH-039` (On-Canvas Color Range Eyedropper), `ARCH-040` (Optical Perspective / Upright Keystone Homography across Rust, WebGL2 & TS), `ARCH-041` (Presets Quick-Search, Categories, Favorites & `DevelopLeftPanels` Split)  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Live GPU Parity & Full Regression Gate  
**Quality Gate:** Live Chromium WebGL2 74-Vector GPU Parity (`tests/e2e/webglParity.spec.ts`, `<= 3/255` in `< 8 s`) + Rust/TS 74-Vector Parity (`<= 2/255`) + Vitest (0 stderr) + Playwright E2E (`AC-D9.1` through `AC-D9.8`) *(100% zero-regression across all 100 Sprint 1–D8 E2E tests)*

---

## 1. Sprint Goal & Craft Standard

Deepening Sprint D9 (`v0.19.0`) closes the ultimate verification loop in computational photography while adding three deeply tactile pro-photographer tools:

1. **Real-Chrome Live WebGL2 GPU Parity Gate (`ARCH-038`)**: Until now, golden parity validated TS CPU ↔ Rust CPU. Sprint D9 ships a dedicated real-Chromium WebGL2 test harness (`tests/e2e/webglParity.spec.ts`) executing **ALL 74 canonical golden vectors directly through the compiled WebGL2 GLSL shaders (`DevelopRenderer` → `gl.readPixels`)** and asserting max channel delta **`<= 3/255`** in `< 8 s` — guaranteeing **true 3-way WebGL2 GPU ↔ TS CPU ↔ Rust Native parity** on every future release!
2. **Optical Perspective / Upright Keystone (`ARCH-040`)**: Correct converging vertical skyscrapers and skewed horizontal facades via an exact closed-form projective homography with **mathematically exact auto-inscribed cropping** (zero black wedge borders at any `-100..+100` setting!) across WebGL2, TS, and both 8-bit & 16-bit Rust export pipelines.
3. **On-Canvas Color Range Eyedropper (`ARCH-039`)**: Click **`Pick Color`** (`btn-mask-color-picker`) on any Color Range mask and click directly on a blue sky, green leaf, or red coat on `develop-canvas` to sample a `5×5` averaged HSV patch, set exact `(colorHue, colorSatMin)` in one undoable History step, and briefly flash the Ruby-Red Mask Overlay so the photographer sees their exact selection immediately!
4. **Develop Presets Quick-Search, Categories & Favorites (`ARCH-041`)**: Search presets instantaneously (`input-preset-search`), browse collapsible groups (*Favorites*, *Color & Film*, *Monochrome*, *User*), pin star favorites persisted safely via `storageGuard.ts`, and split `DevelopLeftPanels.tsx` (`561 → < 80 LOC`) cleanly into `PresetsSidebarPanel.tsx` and `HistorySnapshotsPanel.tsx`.

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d9-rust-perspective-keystone` | **Rust Dev** | `ARCH-040` *(Rust)* + `0.19.0` | `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` *(version `0.19.0`)*<br>`src-tauri/src/models/edits.rs` *(add `#[serde(default)] pub perspective_vertical: f64` & `pub perspective_horizontal: f64`, `-100..100`, default `0.0`)*<br>`src-tauri/src/imaging/{geometry.rs, pipeline.rs, pipeline_hdr16.rs}` *(projective homography UV warp + exact auto-inscribed crop reused by 8-bit & 16-bit export!)*<br>`src-tauri/tests/{backend_integration_tests.rs, parity_tests.rs}` |
| **Branch B**<br>`deep/d9-webgl-gpu-parity-perspective` | **Frontend Dev 1** | `ARCH-038` + `ARCH-040` *(WebGL2/TS/UI)* | `package.json` *(version `0.19.0`)*<br>`src/types/{editSchema.ts, edits.ts, editsPrimitives.ts}` *(add `perspectiveVertical`, `perspectiveHorizontal`, `-100..100`, default `0`)*<br>`src/engine/cropGeometry.ts`, `src/engine/shaders/colorPass.frag.ts`, `src/engine/webglUniformBinders.ts`, `src/engine/pipeline/index.ts` *(exact matching projective homography UV warp + uniforms)*<br>`src/components/LensCorrectionsPanel.tsx` *(`slider-perspectiveVertical`, `slider-perspectiveHorizontal`, `btn-reset-perspective`)*<br>`shared/pipeline_golden_vectors.json` *(expand `70 → 74` canonical vectors adding 4 Perspective Keystone vectors)* + `src/engine/__tests__/parity.test.ts`<br>`src/engine/webglParityHarness.ts` *(new — dev/test-only harness exposing `DevelopRenderer` vector execution to Playwright)*<br>`tests/e2e/webglParity.spec.ts` *(new — live Chromium WebGL2 74-vector GPU parity gate `<= 3/255` in `< 8 s`)* |
| **Branch C**<br>`deep/d9-color-eyedropper-presets-search` | **Frontend Dev 2** | `ARCH-039` + `ARCH-041` | **ZERO overlap with Branch A or Branch B!** *(Does NOT touch `shared/pipeline_golden_vectors.json` or `src/types/*`!)*<br>`src/store/{ViewportContext.tsx, storeTypes.ts}` *(`maskColorPickerActive`, `toggleMaskColorPicker`, `exitMaskColorPicker`)*<br>`src/components/MasksPanel.tsx` *(`btn-mask-color-picker` when a Color Range mask is active)*<br>`src/components/{DevelopView.tsx, DevelopStageOverlays.tsx}` *(click canvas → `5×5` patch sample → HSV `(colorHue, colorSatMin)` update + Ruby-Red flash + auto-exit)*<br>`src/components/PresetsSidebarPanel.tsx` *(new, `< 340 LOC` — quick-search, collapsible categories, star favorites via `storageGuard.ts` key `"dk_preset_favorites_v1"`)*<br>`src/components/HistorySnapshotsPanel.tsx` *(new, `< 300 LOC`)*<br>`src/components/DevelopLeftPanels.tsx` *(`561 → < 80 LOC` clean barrel)*<br>`src/styles/sprint19-presets-picker.css` *(new)*<br>`src/components/__tests__/presetsAndEyedropper.test.tsx` *(new)* |

### Post-Merge Integration Checklist (Tiny ~4-Line Step After Merging A + B + C)
1. Import `src/styles/sprint19-presets-picker.css` in `src/main.tsx`.
2. Mount the dev/test-only `window.__DK_WEBGL_PARITY__` hook lazily in `src/main.tsx` (strictly gated so zero UI chrome or production bundle overhead is added).
3. Confirm `package.json`, `src-tauri/Cargo.toml`, `Cargo.lock`, and `tauri.conf.json` all match `"0.19.0"`.
4. Run `npx tsc --noEmit`, `npm test` (0 stderr), `npm run bench`, `npm run build`, and full Playwright E2E suite (including `tests/e2e/webglParity.spec.ts` + all 100 Sprint 1–D8 tests + new D9 tests).

---

## 3. Exact Mathematical & Engineering Specifications

### 3.1 Optical Perspective / Upright Keystone Homography (`ARCH-040` — Branches A & B)

Applied in Geometry UV space (right alongside Straighten & Lens Distortion, before color stages) whenever `perspectiveVertical != 0 || perspectiveHorizontal != 0`:

Given normalized coordinates `(u, v) ∈ [0.0, 1.0]²` and slider values `perspectiveVertical, perspectiveHorizontal ∈ [-100, 100]`:
```
kv = (perspectiveVertical   / 100.0) * 0.45
kh = (perspectiveHorizontal / 100.0) * 0.45

// Exact closed-form auto-inscribed scale factor:
// Mathematically guarantees all 4 output corners stay strictly inside [0, 1]²
// with ZERO black wedges and ZERO wasted pixels!
s  = 1.0 / (1.0 + 0.5 * (abs(kv) + abs(kh)))

px = (u - 0.5) * s
py = (v - 0.5) * s
w  = 1.0 + kv * py + kh * px

srcU = clamp(px / w + 0.5, 0.0, 1.0)
srcV = clamp(py / w + 0.5, 0.0, 1.0)
```
- **Check exact corner safety**: At extreme `perspectiveVertical = -100` (`kv = -0.45, kh = 0`), `s = 1 / 1.225 = 0.816327`, worst corner `(u=1, v=1)` yields `py = 0.408163`, `w = 0.816327`, `srcV = 0.408163 / 0.816327 + 0.5 = 1.000000` — **exact boundary fit, zero black wedges!**
- At `(0, 0)`, `s = 1.0, w = 1.0`, exact identity.
- Uses bilinear sampling in Rust `imaging/geometry.rs` (both 8-bit `pipeline.rs` and 16-bit `pipeline_hdr16.rs`), TS `cropGeometry.ts`, and hardware `LINEAR` texture sampling in WebGL2 `colorPass.frag.ts`.

### 3.2 Real-Chrome Live WebGL2 GPU Parity Gate (`ARCH-038` — Branch B)
- `src/engine/webglParityHarness.ts` instantiates an offscreen `DevelopRenderer` on a `32×32` (or exact vector dimensions) `<canvas>`, renders each of the **74 canonical golden vectors** in `shared/pipeline_golden_vectors.json` directly through the real compiled GLSL shaders (`colorPass` + `spatialDisplayPass`), reads back pixels via `gl.readPixels`, and returns `{ passedCount, totalCount, maxDelta, failures }`!
- `tests/e2e/webglParity.spec.ts` executes the harness inside real Chromium WebGL2 via Playwright and asserts:
  1. `rendererMode === "webgl2"` (genuine WebGL2 GLSL shader execution, NOT Canvas2D fallback!)
  2. **`passedCount === 74`** (`totalCount >= 74`) with every vector's sampled RGB channels within **`<= 3/255`** of the canonical golden expected value!
  3. Total execution time **`< 8,000 ms`**.

### 3.3 On-Canvas Color Range Eyedropper (`ARCH-039` — Branch C)
- When a `colorRange` mask is active in `MasksPanel.tsx`, display **`Pick Color`** button (`data-testid="btn-mask-color-picker"`, `aria-pressed={maskColorPickerActive}`).
- Clicking `btn-mask-color-picker` sets `maskColorPickerActive = true` (`data-mask-color-picker="true"` on `develop-canvas`, crosshair cursor).
- Clicking anywhere `(u, v)` on `develop-canvas`:
  1. Samples a `5×5` grid (`±0.008` UV step) via `renderer.sampleRenderedPixelAtUv` and averages `(r, g, b)` to resist single-pixel noise.
  2. Converts averaged RGB to HSV `(H ∈ [0, 360), S ∈ [0, 1])`.
  3. Updates active Color Range mask `{ colorHue: Math.round(H), colorSatMin: clamp(round((S * 0.45) * 100) / 100, 0.05, 0.60) }` in **1 undoable History step** (`"Pick Color Range Hue H°"`).
  4. Triggers a brief `700 ms` auto-flash of the Ruby-Red Mask Overlay (`setIsMaskDragging(true)` → `false`) so the photographer sees their newly isolated color mask immediately, and exits picker mode cleanly (`exitMaskColorPicker()`).
  5. Pressing `Escape` cancels picker mode cleanly without modifying the mask.

### 3.4 Presets Quick-Search, Categories & Favorites (`ARCH-041` — Branch C)
- Decompose `DevelopLeftPanels.tsx` (`561 → < 80 LOC` barrel) into:
  - `src/components/PresetsSidebarPanel.tsx` (`< 340 LOC`):
    - Instant case-insensitive search input (`data-testid="input-preset-search"`, placeholder `"Search presets..."`, clear `×` button).
    - Star favorite toggle button on every preset row (`data-testid="btn-favorite-preset-{id}"`, `aria-pressed="true" | "false"`), persisted via `storageGuard.ts` under `"dk_preset_favorites_v1"` (strictly validated `string[]`).
    - Collapsible category sections: **`Favorites`** (shown at top whenever `>= 1` preset is starred), **`Color & Film`**, **`Monochrome`**, and **`User`** (preserving all existing `preset-item-{id}`, `btn-create-preset`, `btn-delete-preset-{id}`, live hover preview, and Preset Amount slider `0–200%`!).
  - `src/components/HistorySnapshotsPanel.tsx` (`< 300 LOC`): Houses Snapshots & History accordions cleanly preserving all existing `data-testid`s.

---

## 4. Required `data-testid` Hooks (D9 Additions)

*(All Sprint 1–10 & D1–D8 `data-testid`s MUST remain 100% intact.)*
- **Perspective / Upright Keystone (Branch B)**:
  - `slider-perspectiveVertical`, `slider-value-perspectiveVertical`, `slider-label-perspectiveVertical`
  - `slider-perspectiveHorizontal`, `slider-value-perspectiveHorizontal`, `slider-label-perspectiveHorizontal`
  - `btn-reset-perspective`
- **On-Canvas Color Range Eyedropper (Branch C)**:
  - `btn-mask-color-picker` (`aria-pressed="true" | "false"`)
  - `data-mask-color-picker="true" | "false"` attribute on `develop-canvas`
- **Presets Quick-Search & Favorites (Branch C)**:
  - `input-preset-search`
  - `btn-favorite-preset-{id}` (`aria-pressed="true" | "false"`)
  - `preset-category-favorites` (when >= 1 favorite pinned)

---

## 5. Acceptance Criteria (`AC-D9.1` through `AC-D9.8`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D9.1** | **A** | **Rust Perspective Keystone & 16-Bit Export Parity** | Rust integration tests verify legacy Sprint 1–D8 `EditSettings` JSON deserializes with `perspectiveVertical == 0.0` & `perspectiveHorizontal == 0.0`; applying `perspectiveVertical = -80` and `perspectiveHorizontal = +60` produces zero black corner pixels (auto-inscribed crop verified on a bright uniform test image!), works identically in 8-bit `pipeline.rs` and 16-bit `pipeline_hdr16.rs`, and `parity_tests.rs` passes all **74** golden vectors within `<= 2/255`. |
| **AC-D9.2** | **B** | **Real-Chrome Live WebGL2 GPU 74-Vector Parity (`ARCH-038`)** | `tests/e2e/webglParity.spec.ts` runs **all 74 canonical golden vectors** through the real compiled WebGL2 GLSL shaders (`rendererMode === "webgl2"`) in Chromium and passes **74/74** with max channel delta **`<= 3/255`** in **`< 8 s`**! |
| **AC-D9.3** | **B** | **Perspective Keystone UI & WebGL2 Canvas (`ARCH-040`)** | Inside `panel-lens-corrections`, `slider-perspectiveVertical` and `slider-perspectiveHorizontal` warp `develop-canvas` in real time with zero black corners, persist across photo switch & reload, and `btn-reset-perspective` resets both to `0` cleanly. |
| **AC-D9.4** | **C** | **On-Canvas Color Range Eyedropper (`ARCH-039`)** | Adding a Color Range mask displays `btn-mask-color-picker`. Clicking it sets `data-mask-color-picker="true"` on `develop-canvas`; clicking a colored area on the canvas samples its `5×5` average HSV, updates `slider-mask-colorHue` & `slider-mask-colorSatMin`, logs 1 undoable History step, exits picker mode cleanly, and persists across reload. |
| **AC-D9.5** | **C** | **Presets Quick-Search, Categories & Favorites (`ARCH-041`)** | Typing `"tri"` into `input-preset-search` narrows `panel-presets` instantaneously to `Tri-X Monochrome`; clearing restores all categories. Clicking `btn-favorite-preset-builtin-golden-hour` pins `Golden Hour` into `preset-category-favorites` and persists across `page.reload()`. |
| **AC-D9.6** | **C** | **`DevelopLeftPanels.tsx` Split & Unit Suite** | `PresetsSidebarPanel.tsx` (`< 340 LOC`) and `HistorySnapshotsPanel.tsx` (`< 300 LOC`) slim `DevelopLeftPanels.tsx` to **`< 80 LOC`**; `presetsAndEyedropper.test.tsx` passes 100% with 0 stderr warnings. |
| **AC-D9.7** | **All** | **Zero-650-LOC Hygiene & Version Sync (`0.19.0`)** | `package.json`, `Cargo.toml`, `Cargo.lock`, and `tauri.conf.json` all match `"0.19.0"`; repo maintains **ZERO non-fixture production files `> 650 LOC`** across `src/` and `src-tauri/src/`. |
| **AC-D9.8** | **All** | **Full Zero-Regression Gate (`v0.19.0`)** | `npx tsc --noEmit` (0 errors), 100% Vitest + 74-vector `parity.test.ts` + quality + resilience + stress suites green (**0 stderr**), Vite build green, `tests/e2e/webglParity.spec.ts` **74/74 GPU PASS**, and **100% pass across all 100+ Sprint 1–D9 Playwright E2E tests** with 0 console/page errors! |
