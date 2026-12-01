# Deepening Sprint D12 Specification (`v0.22.0`) — Spatial Dark Channel Prior Dehaze, Targeted Adjustment Tool (`TAT`), Smart Output Sharpening & Absolute Sub-595-SLOC Hygiene (`ARCH-050`–`ARCH-053`)

**Sprint Type:** **Full-Time Optical Physics, Direct-Manipulation Ergonomics & Export Acutance Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Spec Locked — Runs Immediately After Deepening Sprint D11 (`v0.21.0` — 112/112 E2E, 84/84 Live WebGL2 GPU Parity)  
**Architect Tasks Closed:** `ARCH-050` (Spatial Dark Channel Prior Atmospheric Dehaze + Lazy `#ifdef ENABLE_DCP_DEHAZE`, 88-Vector Live GPU/TS/Rust Parity), `ARCH-051` (Pro Darkroom Targeted Adjustment Tool `TAT` for HSL & Parametric Tone Curve), `ARCH-052` (Smart Post-Resize Output Sharpening: `Screen`/`Matte`/`Glossy` × `Low`/`Standard`/`High`), `ARCH-053` (Absolute ZERO Non-Fixture Files `>= 595` SLOC Repo-Wide + `Ctrl/Cmd+'` Virtual Copy Shortcut)  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Live GPU Parity & Full Regression Gate  
**Quality Gate:** Live Chromium WebGL2 **88/88** GPU Parity (`<= 3/255`) + Rust/TS **88/88** Parity (`<= 2/255`) + Post-Resize Acutance/Halo Tests + Zero-Stderr Vitest + Playwright E2E (`AC-D12.1` through `AC-D12.8`)

---

## 1. Sprint Goal & Photographer Value

Deepening Sprint D12 (`v0.22.0`) replaces per-pixel dehaze with true atmospheric scattering optics, brings an intuitive on-photo **Targeted Adjustment Tool (TAT)** to HSL and Tone Curve, finishes export delivery with **Smart Post-Resize Output Sharpening**, and locks our **0 files `>= 595` SLOC** codebase ceiling:

1. **Spatial Dark Channel Prior (DCP) Atmospheric Dehaze (`ARCH-050`)**: For `processVersion >= 2` (leaving `processVersion <= 1` legacy vectors 100% untouched!), computes a 9-tap soft spatial dark channel transmission map `t(p)` and recovers Koschmieder scene radiance `(I - A) / t + A` for crisp mountain/coastal haze removal (plus creamy atmospheric mist for `dehaze < 0`), gated behind lazy **`#ifdef ENABLE_DCP_DEHAZE`** (0 ms startup cost!).
2. **Targeted Adjustment Tool (`TAT`) for HSL & Tone Curve (`ARCH-051`)**: Click **`TAT`** on HSL (`btn-tat-hsl`) or Tone Curve (`btn-tat-curve`), click directly on a sky, skin tone, or shadow on `develop-canvas`, and drag up/down to sculpt the exact bracketing hue bands or tonal zones live at 60fps (`Shift` = `0.25×` fine precision, live `tat-drag-hud` readout, 1 undoable History step on release, `Escape` cancel!).
3. **Smart Post-Resize Output Sharpening (`ARCH-052`)**: Downscaling a 24MP Canon EOS R50 image to 2048px for web or 300 DPI print slightly softens micro-edges. Our post-resize **Halo-Clamped Rec.709 Luminance Unsharp Mask** (`Screen` / `Matte` / `Glossy` × `Low` / `Standard` / `High`) restores **`>= 12%` edge acutance** with **`<= 2/255` overshoot** right after Lanczos-3 downscaling (and strictly before watermarking!).
4. **Zero Files `>= 595` SLOC & `Ctrl/Cmd+'` Virtual Copy (`ARCH-053`)**: Decompose `masteryMath.ts` (`→ spotHealMath.ts` + `dkPresetCodec.ts`) and `src-tauri/src/imaging/cr3.rs` (`→ src-tauri/src/imaging/cr3_boxes.rs`), and wire `Ctrl/Cmd+'` Virtual Copy directly in `shortcutActions.ts`!

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d12-rust-dcp-sharpen-cr3split` | **Rust Dev** | `ARCH-050` *(Rust)* + `ARCH-052` *(Rust)* + `ARCH-053` *(Rust)* | `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` *(version `0.22.0`)*<br>`src-tauri/src/models/catalog.rs` *(add `OutputSharpenTarget`, `OutputSharpenAmount`, `OutputSharpeningOptions` + `#[serde(default)]` on `ExportOptions`, `BatchExportOptions`, `ExportPresetRecord`)*<br>`src-tauri/src/imaging/{dehaze_dcp.rs, pipeline.rs, pipeline_hdr16.rs, export.rs, mod.rs}` *(Spatial DCP Dehaze for `process_version >= 2` in 8-bit & 16-bit HDR + halo-clamped Rec.709 luminance Post-Resize Output Sharpening before watermark)*<br>`src-tauri/src/imaging/cr3_boxes.rs` *(new, `< 320 LOC`)* + `src-tauri/src/imaging/cr3.rs` *(`< 420 LOC`)*<br>`src-tauri/tests/{backend_integration_tests.rs, parity_tests.rs}` *(Does NOT touch `shared/pipeline_golden_vectors.json`!)* |
| **Branch B**<br>`deep/d12-webgl-dcp-parity88-tat` | **Frontend Dev 1** | `ARCH-050` *(WebGL2/TS + 88 Vectors)* + `ARCH-051` *(TAT)* | `package.json` *(version `0.22.0`)*<br>`src/engine/shaders/{colorPass.frag.ts, spatialDisplayPass.frag.ts}`, `src/engine/{webglProgramCache.ts, webglRenderer.ts, webglUniformBinders.ts, webglParityHarness.ts}`, `src/engine/pipeline/{spatial.ts, color.ts, index.ts}` *(Spatial DCP Dehaze + lazy `#ifdef ENABLE_DCP_DEHAZE`)*<br>`src/engine/tatMath.ts` *(new, `< 180 LOC` — HSL 2-band hue weights & 4-zone Tone Curve TAT math)*<br>`shared/pipeline_golden_vectors.json` *(expand `84 → 88`: 4 Spatial DCP Dehaze/Mist vectors)*<br>`src/engine/__tests__/parity.test.ts` & `tests/e2e/webglParity.spec.ts` *(**88/88** TS & Live Chromium WebGL2 GPU Parity Gate + Spatial DCP GPU Check!)*<br>`src/store/{ViewportContext.tsx, storeTypes.ts}` *(`tatMode: "off" \| "hsl" \| "curve"`, `setTatMode`)*<br>`src/components/{HslColorPanel.tsx, ToneCurvePanel.tsx, DevelopView.tsx, DevelopStageOverlays.tsx}` *(`btn-tat-hsl`, `btn-tat-curve`, `tat-drag-hud`, `data-tat-mode`, `5×5` patch sample, `Shift` `0.25×` fine drag, `Escape` cancel)*<br>`src/styles/sprint22-tat.css` *(new)* |
| **Branch C**<br>`deep/d12-output-sharpen-modularity-vc` | **Frontend Dev 2** | `ARCH-052` *(FE)* + `ARCH-053` *(FE + `Ctrl+'`)* | **ZERO overlap with Branch A or Branch B!**<br>`src/types/ipc.ts` *(add `OutputSharpenTarget`, `OutputSharpenAmount`, `OutputSharpeningOptions`)*<br>`src/engine/outputSharpen.ts` *(new, `< 150 LOC` — exact halo-clamped Rec.709 luminance USM matching Rust verbatim)*<br>`src/services/backend/{browserExport.ts, tauriClient.ts}` *(apply `outputSharpen` post-resize before watermark in Browser export; pass `outputSharpening` over Tauri IPC)*<br>`src/components/BatchExportModal.tsx` *(`toggle-export-output-sharpening`, `select-export-sharpen-target`, `select-export-sharpen-amount`)*<br>`src/engine/spotHealMath.ts` *(new, `< 240 LOC`)* + `src/engine/dkPresetCodec.ts` *(new, `< 180 LOC`)* + `src/engine/masteryMath.ts` *(`< 360 LOC`, 100% re-exports preserved)*<br>`src/components/{shortcutActions.ts, KeyboardShortcuts.ts, ShortcutsModal.tsx}` *(`Ctrl/Cmd+'` Virtual Copy + TAT shortcut docs)*<br>`src/engine/__tests__/outputSharpenAndModularity.test.ts` *(new)* |

---

## 3. Exact Closed-Form Mathematical & Data Specifications

### 3.1 Spatial Dark Channel Prior (DCP) Atmospheric Dehaze (`ARCH-050` — 88/88 3-Way Parity)
Active ONLY when `processVersion >= 2 && dehaze != 0` (`processVersion <= 1` keeps legacy per-pixel Dehaze unchanged!). Runs in Spatial Pass 2 (lazy `#ifdef ENABLE_DCP_DEHAZE`; skipped in Pass 1 `colorPass.frag.ts` when `u_processVersion >= 2` so Dehaze is NOT applied twice!):
- Resolution-normalized radius: `rad = clamp(round(0.004 * max(w, h)), 2, 10)`.
- 9-tap spatial stencil `O_9 = { (0,0), (±rad, 0), (0, ±rad), (±rad, ±rad) }`:
  - For each tap `q ∈ O_9`, `m(q) = min(q.r, min(q.g, q.b))`.
  - Soft dark channel (eliminates blocky dark-channel halos):
    `J_dark = mix(min_{q ∈ O_9} m(q), mean_{q ∈ O_9} m(q), 0.35)`
- Let `dh = dehaze / 100.0`, `A = 0.96`, `omega = 0.78`:
  - **Dehaze (`dh > 0`)**:
    - `t = clamp(1.0 - omega * dh * (J_dark / A), 0.22, 1.0)`
    - `rec = clamp((rgb - A) / t + A, 0.0, 1.0)`
    - `lum = dot(rec, Rec709)`
    - `rgb = clamp(mix(vec3(lum), rec, 1.0 + dh * 0.16), 0.0, 1.0)`
  - **Soft Atmospheric Mist (`dh < 0`)**:
    - `mistAmt = clamp(-dh * 0.65 * (0.45 + 0.55 * (1.0 - J_dark)), 0.0, 0.72)`
    - `rgb = clamp(mix(rgb, vec3(0.94), mistAmt), 0.0, 1.0)`

### 3.2 Targeted Adjustment Tool (`TAT` — `ARCH-051`)
- **`tatMode === "hsl"` (`btn-tat-hsl`)**:
  - `pointerdown` at `(u, v)` samples a `5×5` patch (`±0.008` UV) via `sampleRenderedPixelAtUv` → HSV hue `H ∈ [0, 360)`.
  - Bracketing HSL bands from `[0:red, 30:orange, 60:yellow, 120:green, 180:aqua, 240:blue, 275:purple, 315:magenta, 360:red]` receive exact linear weights `(1 - t, t)`.
  - Vertical drag `delta = (startY - curY) * (shiftKey ? 0.125 : 0.5)` updates active channel (`h`/`s`/`l`; `s` when on `All` tab) across both bands live at 60fps; displays `tat-drag-hud`; `pointerup` commits **1** History step; `Escape` restores pre-drag snapshot cleanly!
- **`tatMode === "curve"` (`btn-tat-curve`)**:
  - `pointerdown` samples `5×5` Rec.709 luminance `Y ∈ [0, 1]`, evaluates normalized 4-zone parametric weights `(wShadows, wDarks, wLights, wHighlights)`, drags proportional deltas live across the 4 parametric sliders with `tat-drag-hud`, commits 1 History step on release, and cancels cleanly on `Escape`.

### 3.3 Smart Post-Resize Output Sharpening (`ARCH-052`)
```ts
export type OutputSharpenTarget = "screen" | "matte" | "glossy";
export type OutputSharpenAmount = "low" | "standard" | "high";

export interface OutputSharpeningOptions {
  enabled: boolean;            // default false
  target: OutputSharpenTarget; // default "screen"
  amount: OutputSharpenAmount; // default "standard"
}
```
Applied strictly **after** Lanczos-3 downscale resize and **before** watermark stamping:
- Gains: `screen` (`0.45 / 0.75 / 1.10`), `glossy` (`0.65 / 1.05 / 1.45`), `matte` (`0.80 / 1.25 / 1.70`).
- Blur `blurY`: 3×3 Gaussian `[1,2,1;2,4,2;1,2,1]/16` on Rec.709 luminance `Y` (1 pass for `screen`/`glossy`, 2 passes for wider-dot-gain `matte`).
- Halo-clamped update: `minY`, `maxY` over 3×3 neighborhood → `sharpY = clamp(Y + (Y - blurY) * gain, minY - 0.008, maxY + 0.008)` (`<= 2/255` overshoot guaranteed!), `rgb' = clamp(rgb + vec3(sharpY - Y), 0.0, 1.0)`.

---

## 4. Required `data-testid` Hooks (D12 Additions)

*(All Sprint 1–10 & D1–D11 `data-testid`s MUST remain 100% intact.)*
- **Targeted Adjustment Tool (Branch B)**:
  - `btn-tat-hsl`, `btn-tat-curve` (`aria-pressed="true" | "false"`)
  - `tat-drag-hud` (live HUD pill while dragging on canvas)
  - `data-tat-mode="off" | "hsl" | "curve"` attribute on `develop-canvas`
- **Smart Output Sharpening (Branch C)**:
  - `toggle-export-output-sharpening`, `select-export-sharpen-target`, `select-export-sharpen-amount`

---

## 5. Acceptance Criteria (`AC-D12.1` through `AC-D12.8`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D12.1** | **A** | **Rust Spatial DCP Dehaze & `cr3.rs` Split** | Rust tests verify: (a) `process_version == 2` with `dehaze = +80` lifts contrast & clears a simulated hazy low-contrast patch (`J_dark ≈ 0.55`) more strongly than crisp dark shadows while `dehaze = -60` adds smooth atmospheric mist; (b) `process_version == 1` preserves legacy vectors bit-for-bit; (c) `cr3_boxes.rs` (`< 320 LOC`) slims `cr3.rs` `< 420 LOC`. |
| **AC-D12.2** | **A + C** | **Smart Post-Resize Output Sharpening Acutance & Zero Halos** | Both Rust (`export.rs`) and TS (`outputSharpenAndModularity.test.ts`) verify on a 2× Lanczos-3 downscaled step edge: enabling `OutputSharpeningOptions { enabled: true, target: "screen", amount: "standard" }` recovers **`>= 12%` perpendicular edge acutance** while bounding overshoot strictly to **`<= 2/255`** (zero halos!) and keeping watermark text crisp! |
| **AC-D12.3** | **B** | **88/88 Live Chromium WebGL2 GPU & TS/Rust Parity** | `shared/pipeline_golden_vectors.json` expands `84 → 88` canonical vectors (4 Spatial DCP Dehaze/Mist vectors); `parity.test.ts` (TS `<= 2/255`), `parity_tests.rs` (Rust `<= 2/255`), and `tests/e2e/webglParity.spec.ts` (Live Chromium WebGL2 GLSL `<= 3/255`) all pass **88/88** in `< 8 s` with zero startup compile regression (lazy `#ifdef ENABLE_DCP_DEHAZE`)! |
| **AC-D12.4** | **B** | **Targeted Adjustment Tool (`TAT`) — HSL** | Clicking `btn-tat-hsl` sets `data-tat-mode="hsl"` on `develop-canvas`. Dragging vertically on a colored region displays `tat-drag-hud`, updates the bracketing HSL band sliders live on `develop-canvas`, logs **1** undoable History step on pointer release, and pressing `Escape` cancels cleanly! |
| **AC-D12.5** | **B** | **Targeted Adjustment Tool (`TAT`) — Tone Curve** | Clicking `btn-tat-curve` sets `data-tat-mode="curve"`. Dragging vertically on a bright/mid/dark region displays `tat-drag-hud`, updates the corresponding Parametric Tone Curve sliders & SVG curve live, supports `Shift` `0.25×` fine precision, and logs 1 undoable History step on release! |
| **AC-D12.6** | **C** | **Export Output Sharpening UI (`BatchExportModal`)** | Inside `export-modal`, checking `toggle-export-output-sharpening` reveals `select-export-sharpen-target` (`Screen`/`Matte`/`Glossy`) and `select-export-sharpen-amount` (`Low`/`Standard`/`High`), exports cleanly in JPEG/PNG/WebP/TIFF16 with `export-toast`, and persists cleanly inside saved Export Presets! |
| **AC-D12.7** | **C** | **`Ctrl/Cmd+'` Virtual Copy & Absolute Sub-595-SLOC Hygiene** | Pressing `Ctrl+'` in Library/Develop creates a Virtual Copy cleanly (matching `btn-create-virtual-copy`!). `spotHealMath.ts` (`< 240 LOC`) + `dkPresetCodec.ts` (`< 180 LOC`) slim `masteryMath.ts` `< 360 LOC`, achieving **ZERO non-fixture production files `>= 595` SLOC across the ENTIRE repo!** |
| **AC-D12.8** | **All** | **Full Zero-Regression Gate (`v0.22.0`)** | Manifests synced to `"0.22.0"`; `tsc --noEmit` (0 errors), 100% Vitest (0 stderr), **88/88 Live WebGL2 GPU Parity**, Vite build, `npm run bench`, and **100% pass across all Sprint 1–D12 Playwright E2E tests** with 0 console/page errors! |
