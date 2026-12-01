# Sprint 05 Specification — Local Adjustments & Selective Masking (Linear, Radial & Luminance Range Masks)

**Sprint Status:** Spec Ready — Pipelined 3-Branch Execution  
**Depends On:** Sprint 01–04 + Stabilization Sprint S4.5 (`v0.4.5`) on `main`  
**Architect Tasks Included:** `ARCH-010` *(Upgrade `CopySettingsModal` & `EditClipboard` for Sprint 3–5 schemas)*  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Automation  
**QA Verification:** Rust unit/integration tests + Frontend Vitest/TSC + Playwright E2E against `AC-5.1` through `AC-5.10` *(plus Sprint 1–4 & S4.5 regression suite)*

---

## 1. Sprint Goal & Photographer Value

Global sliders only take a photograph halfway—true darkroom mastery happens through **selective local dodging, burning, and color shaping**. Sprint 5 brings a studio-grade non-destructive Masking engine to DarkKnight:

1. **Graduated Linear Masks (`M`)**: Pull a graduated neutral-density sky filter across the frame—darken and warm a bright sky while leaving the foreground untouched—with draggable Start & End canvas pins.
2. **Radial Spotlight Masks (`Shift+M`)**: Sculpt portrait subject lighting or gentle off-center focus with draggable elliptical center/radius handles, adjustable Feather, and one-click **Invert** (darken background while keeping the subject luminous).
3. **Luminance Range Masks**: Target specific tonal zones (e.g., bright highlights `0.55–1.0` or deep shadows `0.0–0.35`) with smooth feathering—ideal for recovering glowing windows or lifting shadow detail selectively.
4. **Multi-Mask Layer Stack (Up to 8 Layers)**: Stack multiple independent named masks per photo, toggle individual layer visibility (eye icon), invert, duplicate, or delete layers, and inspect exact mask coverage via the **Ruby-Red Mask Overlay (`O`)**.
5. **Exact WebGL2 & Rust Export Parity**: Every local mask composites seamlessly in real time on the GPU AND renders identically into full-resolution Rust exports (`export_photo` / `export_batch`) without touching source files.

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- |
| **Branch A**<br>`feat/s5-mask-engine-rust` | **Rust Dev** | `src-tauri/src/models.rs` *(adds `MaskType`, `MaskAdjustments`, `MaskLayer`, `EditSettings.masks`)*<br>`src-tauri/src/masks.rs` *(new — pure-Rust mask alpha evaluation & local compositing)*<br>`src-tauri/src/imaging/pipeline.rs` *(wires `masks::apply_mask_layers` into export pipeline)*<br>`src-tauri/src/lib.rs` *(exposes `pub mod masks;`)*<br>`src-tauri/tests/backend_integration_tests.rs` |
| **Branch B**<br>`feat/s5-mask-renderer-canvas` | **Frontend Dev 1** | `src/types/darkknight.ts` *(adds `MaskType`, `MaskAdjustments`, `MaskLayer`, factories, clamping, `hasEdits`, + `ARCH-010` extended `EditClipboard` group keys)*<br>`src/engine/webglRenderer.ts`, `src/engine/shaders/*`, `src/engine/pipeline/*` *(8-mask GPU shader Pass 2 + Canvas2D fallback + Ruby-Red Overlay `O`)*<br>`src/store/developStore.ts`, `src/store/viewportStore.ts` *(mask CRUD, activeMaskId, maskMode, showMaskOverlay, History integration, + `ARCH-010` full-schema paste)*<br>`src/components/MaskCanvasOverlay.tsx` *(new — interactive draggable Linear/Radial canvas handles)*<br>`src/components/DevelopView.tsx`<br>`src/components/KeyboardShortcuts.ts`<br>`src/styles/maskCanvas.css` *(new)* |
| **Branch C**<br>`feat/s5-mask-panel-ui` | **Frontend Dev 2** | **Isolated new Masking files + `ARCH-010` CopySettingsModal upgrade (zero overlap with A/B!):**<br>`src/types/maskTypes.ts` *(new — standalone types matching Section 3 verbatim)*<br>`src/engine/maskMath.ts` *(new — pure TS `evaluateMaskAlpha`, `applyLocalMaskAdjustments`, `applyMaskLayersToPixel`, geometry clamping)*<br>`src/components/MasksPanel.tsx` *(new — collapsible Masking inspector panel)*<br>`src/components/CopySettingsModal.tsx` *(`ARCH-010` — extend modal to toggle Tone Curve, HSL, Effects, Color Grading, Detail/Grain, Crop & Transform, and Masks while preserving all Sprint 2 `copy-checkbox-*` `data-testid`s!)*<br>`src/styles/masks.css` *(new)*<br>`src/engine/__tests__/maskMath.test.ts` *(new — Vitest unit tests)* |

### Post-Merge Integration Wiring (Tiny ~12-Line Step After Merging A + B + C)
1. Import `src/styles/maskCanvas.css` and `src/styles/masks.css` in `src/main.tsx`.
2. Mount `<MasksPanel />` inside `src/components/DevelopPanel.tsx` connected to store mask state & actions.
3. Add `M`, `Shift+M`, and `O` to `ShortcutsModal.tsx`.

---

## 3. Frozen Shared Data Contract (`EditSettings.masks`)

> **CRITICAL RUST NOTE:** `type` is a reserved keyword in Rust. On `MaskLayer` in `src-tauri/src/models.rs`, declare `#[serde(rename = "type")] pub mask_type: MaskType` while keeping `#[serde(rename_all = "camelCase")]` on all structs so JSON strictly emits `"type": "linear" | "radial" | "luminance"`. On `EditSettings`, declare `#[serde(default)] pub masks: Vec<MaskLayer>` so legacy Sprint 1–4 SQLite JSON rows deserialize cleanly to an empty `Vec`.

### 3.1 Canonical TypeScript & Rust Schema

```ts
export type MaskType = "linear" | "radial" | "luminance";

export interface MaskAdjustments {
  exposure: number;    // -4.0..4.0, default 0.0 (step 0.05)
  contrast: number;    // -100..100, default 0
  highlights: number;  // -100..100, default 0
  shadows: number;     // -100..100, default 0
  temperature: number; // -100..100, default 0
  tint: number;        // -100..100, default 0
  saturation: number;  // -100..100, default 0
  clarity: number;     // -100..100, default 0
  sharpness: number;   // 0..100, default 0
}

export interface MaskLayer {
  id: string;            // UUID v4 string
  name: string;          // e.g., "Linear Gradient 1", "Radial Gradient 1", "Luminance Range 1"
  type: MaskType;        // "linear" | "radial" | "luminance" (Rust: #[serde(rename = "type")] mask_type)
  enabled: boolean;      // default true
  inverted: boolean;     // default false
  feather: number;       // 0..100 (Radial default 50; Luminance default 30; Linear unused/default 50)

  // Linear Gradient geometry (normalized post-crop UV 0.0..1.0):
  startX: number;        // default 0.50 (full strength = 1.0 side)
  startY: number;        // default 0.15
  endX: number;          // default 0.50 (faded = 0.0 side)
  endY: number;          // default 0.65

  // Radial Gradient geometry (normalized post-crop UV):
  centerX: number;       // default 0.50
  centerY: number;       // default 0.50
  radiusX: number;       // 0.02..1.5, default 0.30
  radiusY: number;       // 0.02..1.5, default 0.30

  // Luminance Range geometry (normalized Rec.709 luminance 0.0..1.0):
  lumaMin: number;       // 0.0..1.0, default 0.55
  lumaMax: number;       // 0.0..1.0, default 1.00

  adjustments: MaskAdjustments;
}

// Added to EditSettings (Sprint 5):
export interface EditSettings {
  // ...all Sprint 1, 3, and 4 fields unchanged...
  masks: MaskLayer[];    // default [], up to MAX_MASK_LAYERS = 8
}
```

### 3.2 Clamping & `hasEdits` Rules
- Enforce `MAX_MASK_LAYERS = 8` (ignore or cap beyond 8 in shader/export; UI disables `+ Add` buttons at 8 with clear `"Max 8 masks"` tooltip).
- Clamp `startX/Y`, `endX/Y`, `centerX/Y` to `[0.0, 1.0]`, `radiusX/Y` to `[0.02, 1.5]`, `feather` to `[0.0, 100.0]`, `lumaMin` to `[0.0, 1.0]`, `lumaMax` to `[lumaMin, 1.0]`.
- Clamp `MaskAdjustments`: `exposure` `[-4.0, 4.0]`, `sharpness` `[0.0, 100.0]`, all other 7 fields `[-100.0, 100.0]`.
- `hasEdits(edits)` returns `true` if `edits.masks.length > 0` (or any global edit is non-zero).
- **Zero new IPC commands needed**: existing `update_photo_edits`, `reset_photo_edits` (which clears `masks = []`), `export_photo`, `export_batch`, `create_preset`, and `create_snapshot` automatically persist and carry `masks`!

---

## 4. Shared Mask Math & Compositing Parity (WebGL2, TypeScript & Rust)

All masks evaluate in **post-crop normalized UV `(u, v) ∈ [0.0, 1.0]²`** right after global color stages (Basic -> Tone Curve -> HSL -> Dehaze/Clarity -> Vignette -> Split Toning/Grain) and before display-only overlays.

### 4.1 Mask Alpha Evaluation (`evaluateMaskAlpha(mask, u, v, rgb) -> [0.0, 1.0]`)
1. If `!mask.enabled`, return `0.0`.
2. Compute `rawAlpha`:
   - **Linear (`"linear"`)**:
     ```
     dx = endX - startX
     dy = endY - startY
     lenSq = max(dx*dx + dy*dy, 1e-6)
     t = clamp(((u - startX) * dx + (v - startY) * dy) / lenSq, 0.0, 1.0)
     rawAlpha = 1.0 - smoothstep(0.0, 1.0, t)
     ```
     *(Full effect `1.0` at/behind `(startX, startY)`, smooth fade to `0.0` at/past `(endX, endY)`.)*
   - **Radial (`"radial"`)**:
     ```
     nx = (u - centerX) / max(radiusX, 0.02)
     ny = (v - centerY) / max(radiusY, 0.02)
     dist = sqrt(nx*nx + ny*ny)
     inner = clamp(1.0 - feather / 100.0, 0.0, 0.999)
     rawAlpha = 1.0 - smoothstep(inner, 1.0, dist)
     ```
     *(Full effect `1.0` inside core ellipse, fades smoothly to `0.0` at `dist = 1.0`.)*
   - **Luminance Range (`"luminance"`)**:
     ```
     lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
     f = max(0.01, (feather / 100.0) * 0.35)
     lowRamp  = (lumaMin <= 0.001) ? 1.0 : smoothstep(lumaMin - f, lumaMin + f * 0.25, lum)
     highRamp = (lumaMax >= 0.999) ? 1.0 : (1.0 - smoothstep(lumaMax - f * 0.25, lumaMax + f, lum))
     rawAlpha = clamp(lowRamp * highRamp, 0.0, 1.0)
     ```
3. Apply inversion: `alpha = mask.inverted ? (1.0 - rawAlpha) : rawAlpha`.

### 4.2 Per-Mask Local Adjustments & Blending
For each enabled mask `i = 0 .. min(masks.len(), 8) - 1`:
1. Compute `alpha = evaluateMaskAlpha(mask, u, v, rgb)`. If `alpha <= 0.001`, continue.
2. Compute `adj = rgb` through the exact same Sprint 1/3/4 formulas using `mask.adjustments`:
   - White Balance (`temperature`, `tint`)
   - Exposure (`pow(max(c,0), 2.2) * pow(2, exposure)` -> `pow(..., 1/2.2)`)
   - Contrast (`(c - 0.5) * (1 + contrast/200) + 0.5`)
   - Highlights & Shadows (`shadowMask = (1-lum)^2 * 0.45`, `highlightMask = lum^2 * 0.45`)
   - Saturation (`mix(lum, adj, 1 + saturation/100)`)
   - Local Clarity & Sharpness (when non-zero: neighborhood high-pass tap blended by `clarity` midtone mask and `sharpness` unsharp factor)
   - Clamp `adj` to `[0.0, 1.0]`.
3. Alpha-composite: `rgb = mix(rgb, adj, alpha)`.

### 4.3 Display-Only Ruby-Red Mask Overlay (`O` Key — Preview ONLY, Never Exported)
When `showMaskOverlay === true` and `activeMaskId` resolves to an existing mask layer:
- Evaluate `overlayAlpha = evaluateMaskAlpha(activeMask, u, v, rgb)` (respecting `inverted`; evaluates even if user wants to preview geometry when enabled).
- Blend vivid ruby red: `displayRgb = mix(rgb, vec3(0.90, 0.18, 0.18), 0.55 * overlayAlpha)`.

---

## 5. UI / UX Specification by Branch

### 5.1 Branch B — Interactive Canvas Overlay (`MaskCanvasOverlay.tsx`) & Develop Toolbar
- **Develop Bottom Toolbar**:
  - **`Masks (M)`** toggle button (`data-testid="btn-mask-mode"`): enters/exits interactive Mask Pin mode.
  - **`Overlay (O)`** toggle button (`data-testid="btn-mask-overlay"`, enabled when a mask is active): toggles Ruby-Red Mask Overlay on `develop-canvas` (also sets `data-mask-overlay="true" | "false"` and `data-active-mask-id` on `develop-canvas`).
- **On-Canvas Interactive Handles (`data-testid="mask-canvas-overlay"`, visible when `maskMode === true` and an active Linear or Radial mask exists)**:
  - **Linear Gradient**:
    - Draggable **Start pin** (`data-testid="mask-handle-start"`, solid white ring with `#4c8bf5` center) and **End pin** (`data-testid="mask-handle-end"`, hollow ring), joined by a crisp dashed axis line and perpendicular start/end gradient lines.
    - Dragging either pin updates `startX/Y` or `endX/Y` live at 60fps and commits a History step on pointer release!
  - **Radial Gradient**:
    - Elliptical dashed outline showing exact `(centerX, centerY, radiusX, radiusY)`, draggable **Center pin** (`data-testid="mask-handle-center"`), draggable **East radius handle** (`data-testid="mask-handle-radius-x"`), and draggable **South radius handle** (`data-testid="mask-handle-radius-y"`).
  - **Luminance Range**: Shows subtle HUD pill `"Luminance Range Mask (Range: 55%–100%)"` with hint to press `O` to inspect coverage.

### 5.2 Branch C — Masking Inspector Panel (`MasksPanel.tsx`, `data-testid="panel-masks"`)
Collapsible `Masking` section mounted at the top of Develop's Right Panel (above or right below Basic, with mask count badge e.g. `Masking (2)`):
- **Add Mask Creation Row**:
  - **`+ Linear`** (`data-testid="btn-add-mask-linear"`)
  - **`+ Radial`** (`data-testid="btn-add-mask-radial"`)
  - **`+ Luminance`** (`data-testid="btn-add-mask-luminance"`)
  - Adding a mask automatically activates `maskMode = true`, selects the newly created mask as `activeMaskId`, and appends a History step (e.g., `"Add Linear Gradient"`).
- **Mask Layer List**:
  - Empty state: `"Add a Linear, Radial, or Luminance mask to apply selective local edits."`
  - Each layer row (`data-testid="mask-layer-{id}"`, `data-active="true" | "false"`):
    - Click row to select as active mask.
    - Type icon + layer name (e.g., `Linear Gradient 1`).
    - Compact action icons:
      - **Visibility Toggle (Eye)** (`data-testid="btn-mask-toggle-{id}"`)
      - **Invert Mask** (`data-testid="btn-mask-invert-{id}"`, highlighted when `inverted === true`)
      - **Duplicate Mask** (`data-testid="btn-mask-duplicate-{id}"`)
      - **Delete Mask** (`data-testid="btn-mask-delete-{id}"`)
- **Active Mask Controls** (shown whenever a mask is selected):
  - **Show Red Overlay (`O`)** checkbox/toggle (`data-testid="mask-overlay-toggle"`).
  - **Geometry Controls** (contextual by type):
    - *Radial*: `Feather` slider (`data-testid="slider-mask-feather"`, `0–100`).
    - *Luminance*: `Range Min` (`data-testid="slider-mask-lumaMin"`, `0–100%`), `Range Max` (`data-testid="slider-mask-lumaMax"`, `0–100%`), and `Feather` (`data-testid="slider-mask-feather"`, `0–100`).
  - **Local Adjustment Sliders** (all 9 fields: `exposure`, `contrast`, `highlights`, `shadows`, `temperature`, `tint`, `saturation`, `clarity`, `sharpness`):
    - Each slider uses `data-testid="slider-mask-{key}"`, `data-testid="slider-value-mask-{key}"`, `data-testid="slider-label-mask-{key}"` (double-click resets single local slider to `0`).
    - Compact `Reset Mask Edits` button (`data-testid="btn-reset-mask-adjustments"`).

---

## 6. Keyboard Shortcuts (Sprint 5 Additions)

| Key | Scope | Action |
| :--- | :--- | :--- |
| `M` | Develop Module (photo selected) | Toggle **Masking Mode** (if photo has no masks yet, stays ready in Masking panel; if masks exist, shows pins) |
| `Shift+M` | Develop Module (photo selected) | Quick-add a **Radial Gradient** mask & open Masking Mode |
| `O` | Develop Module (active mask selected) | Toggle **Ruby-Red Mask Overlay** preview |
| `Escape` | Masking Mode Active (no modal open) | Exit **Masking Mode** (hides canvas pins) |

---

## 7. Required `data-testid` Hooks (Sprint 5 Additions)

- **Canvas & Toolbar (Branch B)**:
  - `btn-mask-mode`, `btn-mask-overlay`, `mask-canvas-overlay`, `mask-handle-start`, `mask-handle-end`, `mask-handle-center`, `mask-handle-radius-x`, `mask-handle-radius-y`
  - Attributes on `develop-canvas`: `data-mask-overlay="true" | "false"`, `data-active-mask-id`
- **Masking Panel (Branch C)**:
  - `panel-masks`, `btn-add-mask-linear`, `btn-add-mask-radial`, `btn-add-mask-luminance`, `mask-overlay-toggle`, `btn-reset-mask-adjustments`
  - Per-layer rows: `mask-layer-{id}`, `btn-mask-toggle-{id}`, `btn-mask-invert-{id}`, `btn-mask-duplicate-{id}`, `btn-mask-delete-{id}`
  - Geometry sliders: `slider-mask-feather`, `slider-mask-lumaMin`, `slider-mask-lumaMax`
  - Local adjustment sliders (for `key` ∈ `{exposure, contrast, highlights, shadows, temperature, tint, saturation, clarity, sharpness}`):
    - `slider-mask-${key}`, `slider-value-mask-${key}`, `slider-label-mask-${key}`

- **Copy Settings Upgrade (`ARCH-010`, Branch C)**:
  - Preserves all Sprint 2 `copy-checkbox-{basicKey}` `data-testid`s, and adds group checkboxes: `copy-checkbox-toneCurve`, `copy-checkbox-hsl`, `copy-checkbox-effects`, `copy-checkbox-colorGrading`, `copy-checkbox-detail`, `copy-checkbox-cropTransform`, `copy-checkbox-masks`!

---

## 8. Acceptance Criteria (AC-5.1 through AC-5.10)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-5.1** | **A** | **Rust Mask Schema & Backward Compatibility** | Rust integration tests verify legacy Sprint 1–4 `EditSettings` JSON (without `masks`) deserializes cleanly to `masks: []`, while a populated `MaskLayer` serializes with `"type": "linear" \| "radial" \| "luminance"` and all camelCase fields, clamping out-of-range coordinates and adjustments. |
| **AC-5.2** | **A** | **Rust Full-Res Local Mask Export Parity** | Rust integration tests verify `export_photo` with: (a) a Linear Gradient (`startY = 0.15, endY = 0.65, exposure = -2.5`) darkens the top quarter of the exported image by `> 30` luminance while leaving the bottom quarter unchanged (`< 2` diff); (b) an Inverted Radial Gradient (`center = 0.5, radius = 0.25, exposure = -2.5`) darkens corners while keeping center unchanged; (c) a Luminance Range mask (`0.7–1.0, exposure = -2.0`) darkens bright pixels while leaving dark pixels unchanged; source image bytes remain untouched. |
| **AC-5.3** | **B** | **Linear Gradient Real-Time WebGL2 & Draggable Pins** | Adding a Linear Gradient (`btn-add-mask-linear`) displays `mask-canvas-overlay` with `mask-handle-start` and `mask-handle-end`. Setting `slider-mask-exposure` to `-3.0` visibly darkens the top half of `develop-canvas` significantly more than the bottom half (verified by pixel sampling). Dragging `mask-handle-start` or `mask-handle-end` dynamically shifts the gradient boundary on canvas. |
| **AC-5.4** | **B** | **Radial Gradient, Invert & Feather** | Adding a Radial Gradient (`btn-add-mask-radial` or `Shift+M`) displays `mask-handle-center`, `mask-handle-radius-x`, and `mask-handle-radius-y`. Setting `slider-mask-exposure` to `+2.5` brightens the center of `develop-canvas` relative to the corners. Clicking `btn-mask-invert-{id}` flips the effect so the corners brighten while the center returns to baseline. |
| **AC-5.5** | **B** | **Ruby-Red Mask Overlay (`O` Key)** | With an active Linear or Radial mask, pressing `O` (or toggling `btn-mask-overlay` / `mask-overlay-toggle`) sets `data-mask-overlay="true"` on `develop-canvas` and visibly tints the masked area ruby-red (canvas sampling confirms `meanR - meanG` rises by `> 25` inside the masked region while staying neutral outside). Pressing `O` again sets `data-mask-overlay="false"` and removes the red tint cleanly. |
| **AC-5.6** | **C** | **Luminance Range Mask Selectivity** | Adding a Luminance Range mask (`btn-add-mask-luminance`), setting `slider-mask-lumaMin` to `0.60`, `slider-mask-lumaMax` to `1.00`, and `slider-mask-exposure` to `-2.5` measurably darkens bright image zones while leaving deep shadow pixels largely unaffected (verified in both `maskMath.test.ts` Vitest tests and Playwright E2E canvas sampling). |
| **AC-5.7** | **C** | **Multi-Mask Layer Management (Visibility, Duplicate, Delete)** | Users can stack >= 2 independent masks (e.g., Linear Gradient + Radial Gradient), toggle a layer's eye button (`btn-mask-toggle-{id}`) to immediately bypass/restore only that layer's pixels on canvas, duplicate a layer (`btn-mask-duplicate-{id}`), and delete a layer (`btn-mask-delete-{id}`). |
| **AC-5.8** | **C + B** | **Full-Schema Copy/Paste Settings (`ARCH-010`)** | Opening `copy-settings-modal` (`Ctrl+Shift+C`) exposes toggleable groups for Tone Curve, HSL, Effects, Color Grading, Detail, Crop/Transform, and Masks alongside all 10 Sprint 1 Basic sliders. Clicking `copy-check-modified` accurately selects modified HSL/Curve/Mask groups; copying from Photo A and pasting (`Ctrl+Shift+V`) onto Photo B transfers those exact groups (deep-cloning mask IDs) in one undoable History step while Sprint 2 `AC-2.7` stays 100% green. |
| **AC-5.9** | **All** | **Persistence, Undo/Redo & Reset** | Mask layers and their local adjustments persist across Filmstrip photo switching and full `page.reload()`, integrate with Develop Undo/Redo (`Ctrl+Z` / `Ctrl+Shift+Z`), and clicking `Reset All` (`btn-reset-edits`) clears all mask layers back to empty `[]`. |
| **AC-5.10** | **All** | **End-to-End Integration & Zero Regressions** | After merging Branches A + B + C: `tsc --noEmit` (0 errors), all Vitest tests (including `maskMath.test.ts`), Vite production build, and Playwright E2E tests across Sprint 1–5 + S4.5 all pass with 0 console errors and 0 page errors. |
