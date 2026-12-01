# Deepening Sprint D3 Specification (`v0.13.0`) — Craft, Responsiveness & Stress Resilience (`ARCH-024` + `ARCH-019` Phase 2)

**Sprint Type:** **Full-Time Darkroom UX Craft, HiDPI Sharpness & Sub-Second Performance Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Spec Ready — Runs Immediately After Deepening Sprint D2 (`v0.12.0`)  
**Architect Tasks Closed:** `ARCH-024` *(HiDPI Crispness, `1024×680` Layout & Collapsible Panels, Precision Sliders, `DevelopPanel` Slice Hygiene, Global `:focus-visible`)* + `ARCH-019` Phase 2 *(`#ifdef ENABLE_MASKS`/`ENABLE_NIGHT_NR` shader specialization & `±1` Idle Prefetch)*  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Craft, Stress & Full Regression Gate  
**Quality Gate:** Automated 1,000-Photo Stress Benchmark (`tests/perf/catalog1000Stress.bench.test.ts`) + Precision Slider Unit Suite + Playwright `1024×680` / HiDPI / A11y / E2E (`AC-D3.1` through `AC-D3.8`) *(100% zero-regression across Sprint 1–10 & D1–D2)*

---

## 1. Sprint Goal & Craft Standard

Great darkroom software isn't judged only by its math—it's judged by **how sharp, immediate, and tactile it feels in the hand**. Deepening Sprint D3 (`v0.13.0`) eliminates every remaining rough edge identified in `docs/DEEPENING_BLUEPRINT.md` Section 3:

1. **Razor-Sharp HiDPI (`devicePixelRatio`) Rendering**: Scale `DevelopView`, `Histogram`, `LibraryLoupe`, and `DetailLoupePreview` backing stores by `dpr = Math.min(2, window.devicePixelRatio || 1)` so Retina and 4K displays render crisp 1:1 physical pixels without blurry CSS upscaling or extra histogram readback cost.
2. **Zero-Overflow `1024×680` Pro Layout + Darkroom Panel Toggles (`F7` / `F8` / `Tab`)**: Eliminate horizontal toolbar clipping at the `1024×680` minimum desktop window size via responsive icon+tooltip collapse, and add industry-standard `F7` (Left Panel), `F8` (Right Panel), `Tab` (both sidebars), and `Shift+Tab` (solo stage) shortcuts with persisted panel state.
3. **Precision Pro Sliders & Global Keyboard Accessibility**: Click any numeric slider readout to type exact values (`Enter` commits, `Escape` cancels), hold `Shift` while dragging or nudging arrows for `0.2×` fine precision, display subtle origin-fill accent tracks from neutral `0` to the thumb, add per-panel A/B bypass switches, and replace all 10 bare `outline: none` rules with consistent `:focus-visible` darkroom focus rings.
4. **Sub-Second Fluidity & 1,000-Photo Scale**: Migrate `DevelopPanel.tsx` completely off the monolithic `useDarkKnight()` facade onto granular slice hooks, add `ARCH-019` Phase 2 shader specialization (`< 250 ms` Develop startup) + cancellable `requestIdleCallback` `±1` adjacent photo prefetch (`<= 150 ms` warm photo switch), and prove bounded memory & virtualization under a **1,000-photo stress & soak benchmark**.

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d3-hidpi-prefetch-perf` | **Frontend Dev 1** | `ARCH-024` *(HiDPI + `DevelopPanel` Slice)* + `ARCH-019` *(Phase 2 + `±1` Prefetch)* | `src/engine/hidpi.ts` *(new — DPR cap `min(2, dpr)`, physical backing store & true 1:1 zoom helpers)*<br>`src/components/Histogram.tsx` *(HiDPI `ResizeObserver` + `ctx.scale(dpr, dpr)`)*<br>`src/components/DevelopView.tsx` *(HiDPI canvas & true 1:1 zoom + `requestIdleCallback` `±1` preview prefetch)*<br>`src/components/LibraryLoupe.tsx` *(HiDPI + `±1` idle prefetch)*<br>`src/components/DetailLoupePreview.tsx` *(HiDPI physical 1:1 crop rendering)*<br>`src/components/DevelopPanel.tsx` *(migrate off `useDarkKnight()` onto granular `useDevelop`, `useViewport`, `useUi` hooks; remove redundant `histogram` prop)*<br>`src/engine/shaders/spatialDisplayPass.frag.ts`, `src/engine/webglRenderer.ts` *(`#ifdef ENABLE_MASKS`, `#ifdef ENABLE_NIGHT_NR` lazy specialization + idle warm-up)* |
| **Branch B**<br>`deep/d3-panels-responsive-a11y` | **Frontend Dev 2** | `ARCH-024` *(Layout, `F7`/`F8`/`Tab`, Responsive `1024×680`, `:focus-visible`)* | `src/store/UiContext.tsx` *(`leftPanelCollapsed`, `rightPanelCollapsed`, `soloStageMode` persisted to `localStorage`)*<br>`src/components/KeyboardShortcuts.ts` *(`F7`, `F8`, `Tab`, `Shift+Tab`)*<br>`src/components/DevelopToolbar.tsx` *(responsive `@container` / breakpoint icon+tooltip collapse, zero overflow at `1024×680`)*<br>`src/components/TopBar.tsx` *(compact `1024 px` responsive layout)*<br>`src/App.tsx` *(collapsible sidebar layout + subtle edge chevrons `btn-toggle-left-panel`, `btn-toggle-right-panel`)*<br>`src/components/ShortcutsModal.tsx` *(document `F7`/`F8`/`Tab`/`Shift+Tab`/`Shift+Drag`/click-to-type)*<br>`src/styles/{tokens.css, layout.css, develop.css, controls.css, library.css, cropZoom.css, libraryStudio.css, denoiseExportPresets.css}` *(remove all 10 bare `outline: none`, add unified `:focus-visible` rings & responsive breakpoints)* |
| **Branch C**<br>`deep/d3-precision-sliders-stress` | **Frontend Dev 3** | `ARCH-024` *(Precision Sliders & Panel A/B)* + 1,000-Photo Stress Suite | **100% new isolated files — zero edits to existing Sprint 1–D2 files!**<br>`src/components/PrecisionSlider.tsx` *(new — click-to-type numeric entry, `Shift`-held `0.2×` fine precision, origin-fill accent track, double-click reset & `Alt`-drag clipping passthrough)*<br>`src/components/PanelBypassSwitch.tsx` *(new — per-panel A/B bypass toggle switch)*<br>`src/styles/precisionSliders.css` *(new)*<br>`src/components/__tests__/precisionSlider.test.tsx` *(new — Vitest unit suite)*<br>`tests/perf/catalog1000Stress.bench.test.ts` *(new — 1,000-photo virtualization, filter latency, `MediaCache` LRU & soak benchmark)* |

### Post-Merge Integration Wiring (Tiny ~18-Line Step After Merging A + B + C)
1. Import `src/styles/precisionSliders.css` in `src/main.tsx`.
2. Wire `<PrecisionSlider />` into `src/components/DevelopPanel.tsx` (preserving all existing `slider-{key}`, `slider-value-{key}`, `slider-label-{key}` `data-testid`s and `Alt`-drag clipping handlers!) and mount `<PanelBypassSwitch />` on Develop accordion sections.
3. Sync release version to `0.13.0` across `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json`.

---

## 3. Detailed Engineering Specifications by Branch

### 3.1 Branch A — HiDPI Crispness, `ARCH-019` Phase 2 & `±1` Idle Prefetch

1. **HiDPI Helper (`src/engine/hidpi.ts`)**:
   - `getEffectiveDpr(): number`: `Math.min(2, Math.max(1, window.devicePixelRatio || 1))` (capped at `2` so 3×/4× fractional monitors never allocate excessive VRAM while looking razor-sharp!).
   - `computePhysicalCanvasSize(cssW, cssH, dpr)`: `{ width: Math.max(1, Math.round(cssW * dpr)), height: Math.max(1, Math.round(cssH * dpr)) }`.
   - `computeHiDpiUploadMaxDim(dpr)`: `Math.min(3200, Math.round(1600 * dpr))` (1600 px at 1×, 3200 px at 2× HiDPI!).
   - `computeTrue1to1CssSize(imgW, imgH, dpr)`: `{ cssWidth: imgW / dpr, cssHeight: imgH / dpr }` so `100% (1:1)` zoom maps **1 image pixel = 1 physical display pixel** on Retina/4K displays!
2. **HiDPI Canvases (`Histogram.tsx`, `DevelopView.tsx`, `LibraryLoupe.tsx`, `DetailLoupePreview.tsx`)**:
   - `Histogram.tsx`: Observe container CSS size with `ResizeObserver`; set backing `canvas.width = round(cssW * dpr)`, `canvas.height = round(cssH * dpr)`, apply `ctx.setTransform(dpr, 0, 0, dpr, 0, 0)` before drawing bars & half-pixel-aligned zone lines. **Important:** Histogram FBO readback stays strictly `160×120` (zero readback cost increase!). Expose `data-dpr={dpr}` on `develop-histogram` and `develop-canvas`.
   - `DetailLoupePreview.tsx`: Scale backing store by `dpr` so 1:1 grain inspection matches physical pixels cleanly.
3. **`±1` Adjacent-Photo Idle Prefetch (`DevelopView.tsx` & `LibraryLoupe.tsx`)**:
   - Once `imageReady === true` for `filteredPhotos[idx]`, schedule a cancellable `requestIdleCallback` (fallback `setTimeout(..., 80)`) to prefetch `filteredPhotos[idx + 1]` and `filteredPhotos[idx - 1]` into `MediaCache` + `previewImageCache` (strictly respecting the existing 8-slot LRU cap and canceling immediately if the user navigates again before idle fires!).
   - Target warm next-photo switch latency: **`<= 150 ms`** in headless Playwright (and `< 35 ms` on desktop GPU!).
4. **`DevelopPanel.tsx` Granular Slice Migration**:
   - Replace `useDarkKnight()` in `DevelopPanel.tsx` with granular `useDevelop()`, `useViewport()`, and `useUi()` hooks; remove redundant `histogram` prop passed to `<Histogram />` (already subscribed to `histogramChannel.ts`).
   - Verify in `storePerformance.test.tsx` that unrelated catalog/filmstrip mutations cause **0 re-renders** in `DevelopPanel` and Develop slider drags cause **0 re-renders** in `TopBar`, `Filmstrip`, `LeftPanel`, `FilterBar`, and `LibraryGrid`.
5. **`ARCH-019` Phase 2 Shader Specialization (`spatialDisplayPass.frag.ts` + `webglRenderer.ts`)**:
   - Gate the 8-mask compositing loop behind `#ifdef ENABLE_MASKS` and multi-scale Night NR behind `#ifdef ENABLE_NIGHT_NR` (preserving exact shader output when enabled, compiling lean base Pass 2 program on mount!).
   - Lazily compile & cache specialized variants on demand (`maskCount > 0`, `nrNightMode && (nrLuminance > 0 || nrColor > 0)`), and release all cached variant programs cleanly on `dispose(true)` and `webglcontextrestored`.

---

### 3.2 Branch B — `1024×680` Responsive Layout, `F7`/`F8`/`Tab` Panels & Focus Accessibility

1. **Collapsible Sidebars (`UiContext.tsx`, `App.tsx`, `KeyboardShortcuts.ts`)**:
   - Persist `{ leftPanelCollapsed, rightPanelCollapsed }` to `localStorage` (`dk_ui_panels_v1`, validated safely via `storageGuard.ts`, default both `false` so all existing Sprint 1–12 tests see panels open by default!).
   - Shortcuts (suppressed inside `<input>`, `<textarea>`, `<select>`, and when any modal is open):
     - **`F7`**: Toggle Left Panel (`leftPanelCollapsed`).
     - **`F8`**: Toggle Right Panel (`rightPanelCollapsed`).
     - **`Tab`**: If either side panel is visible, collapse both; if both are collapsed, restore both!
     - **`Shift+Tab`**: Toggle Solo Stage (collapses Left Panel, Right Panel, AND Filmstrip for pure distraction-free photo review!).
   - Render subtle 14px darkroom edge-toggle chevrons (`data-testid="btn-toggle-left-panel"`, `data-testid="btn-toggle-right-panel"`, `aria-expanded="true" | "false"`) along the workspace edges so mouse users can also collapse/expand panels effortlessly.
2. **Zero-Overflow `1024×680` `DevelopToolbar.tsx` & `TopBar.tsx`**:
   - Add CSS container query (`container-type: inline-size` on `.develop-stage`) and/or responsive breakpoints on `.stage-bottom-toolbar`:
     - Above `900 px` stage width: full icon + label + shortcut hint.
     - Between `640 px` and `899 px` stage width: compact icon-only buttons with crisp `title` / `aria-label` tooltips (retaining `Zoom` select, `Reset`, `Export`, and primary tool icons cleanly visible!).
     - Below `760 px` stage width: hide non-essential filename/dimensions readout text so action buttons NEVER clip or overflow.
     - Enforce `min-width: 0; overflow: hidden;` cleanly with **zero horizontal scrollbar (`scrollWidth <= clientWidth`)** at `1024×680` (with BOTH sidebars open!).
3. **Global `:focus-visible` Accessibility & Zero Bare `outline: none`**:
   - Audit and remove all **10 bare `outline: none`** declarations across `controls.css`, `cropZoom.css`, `develop.css`, `library.css`, `libraryStudio.css`, and `denoiseExportPresets.css`.
   - Define unified darkroom keyboard focus ring in `src/styles/tokens.css` / `controls.css`:
     ```css
     :is(button, input, select, textarea, [tabindex]):focus-visible {
       outline: 2px solid var(--accent);
       outline-offset: 2px;
     }
     ```
     *(Uses `:focus-visible` so mouse clicks stay distraction-free while Tab/keyboard navigation is 100% crisp and accessible!)*

---

### 3.3 Branch C — Precision Pro Sliders, Panel A/B Switches & 1,000-Photo Stress Suite

1. **`PrecisionSlider.tsx` Ergonomics**:
   - **Click-to-Type Numeric Entry**:
     - Clicking `.slider-value` (`data-testid="slider-value-{key}"`) switches it into a compact inline numeric input (`data-testid="slider-input-{key}"`, auto-focused & text-selected).
     - Pressing **`Enter`** (or blurring) parses the number, clamps strictly to `[min, max]`, calls `onChange(clamped)` + `onCommit(label)` (single History step!), and exits edit mode.
     - Pressing **`Escape`** (or entering non-numeric garbage) cancels cleanly and restores the prior value without mutating History!
     - Double-clicking `.slider-label` (`slider-label-{key}`) or the range input continues to reset to `defaultValue` (`0`) identically to Sprint 1!
   - **`Shift`-Held Fine Precision (`0.2×` Step)**:
     - Holding `Shift` while pressing `ArrowLeft` / `ArrowRight` on a focused slider OR while pointer-dragging steps at **`fineStep = step * 0.2`** (e.g., Exposure `0.05 → 0.01 EV`, `-100..100` sliders `1 → 0.2`, formatted cleanly without floating-point noise!).
   - **Origin-Fill Accent Track**:
     - Computes CSS custom properties `--fill-start` and `--fill-end` (from neutral `0` to thumb for bipolar sliders, from `min` to thumb for unipolar sliders) rendering a crisp subtle `2px` `--accent` highlight along the active range!
   - Preserves `Alt`-drag threshold clipping callbacks (`onAltScrubStart` / `onAltScrubEnd`) seamlessly.
2. **`PanelBypassSwitch.tsx` (Per-Panel A/B Toggle)**:
   - Compact darkroom power/eye icon (`data-testid="btn-panel-bypass-{section}"`, `aria-pressed="true" | "false"`, `title="Toggle {Section} On/Off"`) allowing instant visual A/B comparison of any single Develop panel (Tone Curve, HSL, Effects, Color Grading, Detail/NR, Lens Corrections, Camera Calibration) without losing slider positions.
3. **1,000-Photo Catalog Stress & Soak Benchmark (`tests/perf/catalog1000Stress.bench.test.ts`)**:
   - Generates **1,000 synthetic `PhotoRecord` items** (diverse cameras incl. Canon EOS R50 `.CR3`, keywords, ratings, flags, edits).
   - Verifies under Vitest:
     1. Virtualized `computeGridVirtualWindow` & `computeFilmstripVirtualWindow` mount strictly **`<= 80` cards** across 50 simulated scroll offsets from top (`0 px`) to bottom.
     2. Filtering & filename/keyword search over 1,000 records executes in **`<= 25 ms`**.
     3. `MediaCache` LRU across 500 rapid sequential thumbnail/preview accesses strictly enforces **`<= 250` cached thumbnails**, **`<= 8` cached previews**, and peak concurrency **`<= 6`**, evicting cleanly on delete with zero unbounded map growth.

---

## 4. Required `data-testid` Hooks (D3 Additions)

*(All Sprint 1–10 & D1–D2 `data-testid`s MUST remain 100% intact.)*
- **HiDPI & Prefetch (Branch A)**:
  - Attributes on `develop-canvas` & `develop-histogram`: `data-dpr`
  - Attribute on `develop-stage-viewport`: `data-prefetch-ready` (or `data-prefetch-count`)
- **Collapsible Panels (Branch B)**:
  - `btn-toggle-left-panel`, `btn-toggle-right-panel` (`aria-expanded="true" | "false"`)
  - Attributes on app shell (`data-testid="app-shell"`): `data-left-collapsed="true" | "false"`, `data-right-collapsed="true" | "false"`
- **Precision Sliders & Panel Bypass (Branch C)**:
  - `slider-input-{key}` (inline numeric entry input when clicking `slider-value-{key}`)
  - `btn-panel-bypass-{section}` (`aria-pressed="true" | "false"`)

---

## 5. Acceptance Criteria (`AC-D3.1` through `AC-D3.8`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D3.1** | **A** | **HiDPI (`devicePixelRatio = 2`) Backing-Store Crispness** | Under Playwright emulated `deviceScaleFactor: 2`, `develop-histogram`, `develop-canvas`, and `detail-loupe-canvas` report `data-dpr="2"` and allocate physical backing stores `>= 1.9×` their CSS dimensions (zero blurry 1× scaling) while Histogram FBO readback stays `160×120` (`<= 2 ms`). True `1:1` zoom adjusts CSS dimensions by `1 / dpr`. |
| **AC-D3.2** | **A** | **Granular `DevelopPanel` Slice Hygiene & Fast Startup/Switch** | `DevelopPanel.tsx` has **0** imports of monolithic `useDarkKnight()`. `storePerformance.test.tsx` proves unrelated catalog mutations trigger 0 `DevelopPanel` re-renders and slider drags trigger 0 `TopBar`/`Filmstrip`/`LeftPanel`/`FilterBar` re-renders. With `#ifdef ENABLE_MASKS`/`ENABLE_NIGHT_NR` + `±1` idle prefetch active, warm Next-Photo switch (`ArrowRight`) completes in **`<= 150 ms`** in Playwright! |
| **AC-D3.3** | **B** | **`1024×680` Zero-Overflow Responsive Layout** | At Playwright viewport **`1024×680`** with BOTH Left and Right panels expanded in Develop AND Library: `document.documentElement.scrollWidth <= window.innerWidth` (**0 px horizontal overflow**), `.stage-bottom-toolbar` has `scrollWidth <= clientWidth`, and key toolbar actions (`btn-before-after`, `btn-toggle-clipping`, `btn-open-export`) are 100% within the viewport bounding box and clickable! |
| **AC-D3.4** | **B** | **Pro Darkroom `F7` / `F8` / `Tab` Collapsible Panels** | Pressing `F7` toggles `data-left-collapsed="true"` and hides the Left Panel (expanding stage width); pressing `F8` toggles `data-right-collapsed="true"` and hides the Right Panel; pressing `Tab` collapses both / restores both cleanly; panel collapse state persists across `page.reload()` and can also be toggled via `btn-toggle-left-panel` / `btn-toggle-right-panel`. |
| **AC-D3.5** | **B** | **Global `:focus-visible` Rings & Zero Bare `outline: none`** | Static CSS audit confirms **0 bare `outline: none`** rules without `:focus-visible` replacement across `src/styles/*.css`. Tabbing onto interactive controls (`nav-develop`, `btn-open-export`, `slider-exposure`) in Playwright produces a computed non-`none` visible outline (`outlineStyle !== "none"`). |
| **AC-D3.6** | **C** | **Precision Slider Click-to-Type & `Shift` `0.2×` Fine Step** | Clicking `slider-value-exposure` opens `slider-input-exposure`; typing `"1.37"` + `Enter` commits `exposure = 1.37` (updating `develop-canvas` & logging 1 History step); typing `"999"` + `Enter` clamps cleanly to `+5.00`; pressing `Escape` cancels without changing value. Holding `Shift` + `ArrowRight` on `slider-exposure` increments by `0.01 EV` (`0.2×` of `0.05` step); double-click label still resets to `0.00`. |
| **AC-D3.7** | **C** | **1,000-Photo Stress & Soak Benchmark** | `tests/perf/catalog1000Stress.bench.test.ts` passes 100%: 1,000-photo synthetic catalog keeps virtualized Grid & Filmstrip mounted cards **`<= 80`**, executes search/filter in **`<= 25 ms`**, caps `MediaCache` LRU strictly at `<= 250` thumbs / `<= 8` previews with `<= 6` concurrent fetches across 50 scroll/selection sweeps, and leaks zero entries on deletion. |
| **AC-D3.8** | **All** | **End-to-End Integration & Zero Regressions** | After merging Branches A + B + C: `tsc --noEmit` (0 errors), 100% Vitest unit + parity + quality + stress tests green, Vite production build green, `npm run bench` green, and **100% zero-regression pass across all Sprint 1–10 + D1 + D2 + D3 Playwright E2E tests** with 0 console errors and 0 page errors, closing **`ARCH-024`** and **`ARCH-019` Phase 2**. |
