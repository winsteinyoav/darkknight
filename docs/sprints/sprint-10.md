# Sprint 10 Specification — Blown-Out Alt-Drag, Auto Enhance, AI Super Resolution (2×/4×), Night Denoise & `ARCH-019`

**Sprint Status:** Spec Ready — **P0 User-Requested Darkroom Superpowers**  
**Depends On:** Sprint 01–09 + Stabilization S4.5, S6.5 & S8.5 (`v0.9.0`) on `main`  
**Architect Tasks Included:** `ARCH-019` *(`#define ENABLE_SPOTS` WebGL2 shader specialization dropping Develop first-frame compile from `3,116 ms` → `< 850 ms`!)*  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Automation  
**QA Verification:** Rust integration tests + Frontend Vitest (`superResEngine.test.ts`) + Playwright E2E against `AC-10.1` through `AC-10.10` *(plus full Sprint 1–9 regression suite & perf budget gate)*

---

## 1. Sprint Goal & Photographer Value

Sprint 10 delivers four high-impact, directly user-requested capabilities that elevate DarkKnight to parity with modern pro RAW darkrooms & AI enhancement suites—100% locally and non-destructively:

1. **Blown-Out Highlights & Crushed Blacks `Alt`-Drag Mask + Dedicated `Clipping (J)` Button**: Hold `Alt` while scrubbing `Exposure`, `Highlights`, `Whites`, `Shadows`, or `Blacks` to flip the canvas into a pure-black highlight threshold mask (lighting up ONLY blown channels in Red/Green/Blue/Yellow/White) or pure-white shadow mask (showing ONLY crushed blacks)—plus a prominent dedicated **`Clipping (J)`** toggle button right in the Develop toolbar.
2. **1-Click `Auto Enhance` (`Shift+A`)**: Effortlessly make any flat RAW/JPEG look polished in one click—combining trimmed Gray-World **Auto White Balance** + histogram-driven **Auto Tone** + tasteful **Auto Vibrance (`+18`), Clarity (`+12`), & Dehaze (`+6`)**, completely undoable in one step (`Ctrl+Z`).
3. **Modern "Scale Up" / Super Resolution (`2×` / `4×`)**: Dedicated **Enhance & Super Resolution Modal (`Ctrl/Cmd+Shift+I`)** with an interactive split-loupe preview comparing `1×` Original vs `2×`/`4×` Enhanced using high-order Catmull-Rom/Lanczos3 upsampling + **Iterative Back-Projection (IBP) & Sobel Edge-Guided Halo-Free Detail Synthesis** (plus an optional **Local `.onnx` Real-ESRGAN / SwinIR model** loader hook!), saving a brand-new high-resolution non-destructive catalog photo (`_Enhanced-SR2x.png` / `4x.png`).
4. **Heavy Night-Photo Denoise (`Night Denoise` + Multi-Scale NLM Pyramid)**: One-click **`Night Denoise`** mode engineered for high-ISO night shots (ISO 3200–12800+ on Canon EOS R50)—combining wide-radius multi-scale YCbCr chroma blotch removal (`Color Smoothness`) with edge-preserving NLM luminance denoising (`Detail Preservation`) so noisy night skies become silky smooth while stars and buildings stay razor-sharp.
5. **WebGL2 Fast-Compile (`ARCH-019`)**: Specialize `colorPass.frag.ts` with `#ifdef ENABLE_SPOTS` so photos without spot-removal pins skip the 32-spot shader loop compilation, snapping Develop first-frame compile back to **`< 850 ms`**.

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- |
| **Branch A**<br>`feat/s10-superres-night-rust` | **Rust Dev** | `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` *(version `0.10.0`)*<br>`src-tauri/src/models.rs` *(add `nr_detail`, `nr_smoothness` with `default_fifty`, `nr_night_mode` on `EditSettings` + `SuperResScale`, `SuperResolutionOptions`, `SuperResolutionResult`)*<br>`src-tauri/src/imaging/super_res.rs` *(new — `rayon`-parallel Lanczos3/Catmull-Rom `2×`/`4×` + 2-iter IBP + Sobel halo-free detail synthesis + ONNX header validator)*<br>`src-tauri/src/imaging/denoise.rs` *(multi-scale NLM Night Denoise + `nrDetail` & `nrSmoothness`)*<br>`src-tauri/src/imaging/{mod.rs, pipeline.rs}`<br>`src-tauri/src/commands.rs`, `src-tauri/src/lib.rs` *(register IPC command #34 `enhance_photo_super_res`)*<br>`src-tauri/tests/backend_integration_tests.rs` |
| **Branch B**<br>`feat/s10-altclip-auto-webgl` | **Frontend Dev 1** | `package.json` *(version `0.10.0`)*<br>`src/types/{edits.ts, ipc.ts, darkknight.ts}` *(adds `nrDetail`, `nrSmoothness`, `nrNightMode`, `ClippingThresholdMode`, `SuperResScale`, `SuperResolutionOptions`, `SuperResolutionResult`)*<br>`src/services/backend/{types.ts, browserCatalog.ts, tauriClient.ts, index.ts}` *(wires `enhancePhotoSuperRes` in Tauri & Browser fallback)*<br>`src/engine/shaders/{colorPass.frag.ts, spatialDisplayPass.frag.ts}`, `src/engine/webglRenderer.ts`, `src/engine/pipeline/{spatial.ts, index.ts}` *(`ARCH-019` `#ifdef ENABLE_SPOTS` specialization + `u_clippingThresholdMode` Alt-drag mask + Multi-Scale Night Denoise)*<br>`src/engine/autoTone.ts` *(add `computeAutoEnhance`)*<br>`src/store/{ViewportContext.tsx, DevelopContext.tsx, UiContext.tsx, developWorkflowActions.ts}`<br>`src/components/{DevelopPanel.tsx, DevelopView.tsx, DevelopToolbar.tsx, InspectorPanel.tsx, KeyboardShortcuts.ts}` *(`Alt`-drag threshold wiring, `btn-toggle-clipping`, `btn-auto-enhance` / `Shift+A`, `btn-open-enhance` / `Ctrl+Shift+I`, `alt-clipping-badge`)*<br>`src/styles/sprint10-enhance.css` *(new)* |
| **Branch C**<br>`feat/s10-superres-night-ui` | **Frontend Dev 2** | **100% new isolated files — zero edits to existing Sprint 1–9 files!**<br>`src/types/enhanceTypes.ts` *(new — standalone types matching Section 3 verbatim)*<br>`src/engine/superResEngine.ts` *(new — pure-TS Catmull-Rom `2×`/`4×` + 2-iter IBP + Sobel halo-free detail synthesis, ONNX `.onnx` validator, & pure-TS Multi-Scale Night NLM denoise helper)*<br>`src/components/SuperResolutionModal.tsx` *(new — Enhance & Super Resolution modal with live split `1×` vs `2×`/`4×` preview, scale toggle, Denoise/Detail sliders, local `.onnx` model selector, & Create Enhanced Photo action)*<br>`src/components/NightDenoiseControls.tsx` *(new — drop-in `Night Denoise` button, `Night Mode` toggle, `Detail Preservation` & `Color Smoothness` sliders)*<br>`src/styles/superResModal.css` *(new)*<br>`src/engine/__tests__/superResEngine.test.ts` *(new — comprehensive Vitest unit suite)* |

### Post-Merge Integration Wiring (Tiny ~18-Line Step After Merging A + B + C)
1. Import `src/styles/sprint10-enhance.css` and `src/styles/superResModal.css` in `src/main.tsx`.
2. Mount `<SuperResolutionModal />` in `src/App.tsx` (wrapped in `<ErrorBoundary>`) and wire Browser fallback `enhancePhotoSuperRes` to `runSuperResolution()` from `src/engine/superResEngine.ts`.
3. Mount `<NightDenoiseControls />` inside `src/components/NoiseReductionSection.tsx`.
4. Add `Shift+A` (Auto Enhance), `Ctrl/Cmd+Shift+I` (Super Resolution), and `Alt + Drag` (Clipping Threshold Mask) to `ShortcutsModal.tsx`.

---

## 3. Frozen Shared Data Model & IPC Contract (Sprint 10 Additions)

> **CRITICAL RUST NOTE:** `nr_detail` and `nr_smoothness` on `EditSettings` MUST use `#[serde(default = "default_fifty")]` (`fn default_fifty() -> f64 { 50.0 }`), NOT bare `#[serde(default)]` (`0.0`)! `nr_night_mode` uses `#[serde(default)]` (`false`).

### 3.1 Extended `EditSettings` & Super Resolution Types

```ts
// Added to EditSettings (Sprint 10 — Night Denoise):
export interface EditSettings {
  // ...all Sprint 1–9 fields unchanged...
  nrDetail: number;      // 0..100, default 50 (edge & star preservation)
  nrSmoothness: number;  // 0..100, default 50 (wide-radius night chroma smoothing)
  nrNightMode: boolean;  // default false (engages 2-pass multi-scale NLM pyramid)
}

export type ClippingThresholdMode = "off" | "highlights" | "shadows";

export type SuperResScale = 2 | 4;

export interface SuperResolutionOptions {
  scale: SuperResScale;          // 2 or 4
  denoiseStrength: number;       // 0..100, default 25 (pre-upscale clean)
  sharpenStrength: number;       // 0..100, default 55 (edge-guided detail synthesis)
  onnxModelPath?: string | null; // Optional local Real-ESRGAN / SwinIR .onnx path
}

export interface SuperResolutionResult {
  photo: PhotoRecord;            // Newly created high-res photo in catalog
  sourcePhotoId: string;
  scale: SuperResScale;
  engineUsed: "edge-ibp" | "onnx";
  durationMs: number;
}
```

### 3.2 New Tauri IPC Command (#34)

Register in `src-tauri/src/lib.rs`, offload via `spawn_blocking`, return `Result<SuperResolutionResult, String>`:

| # | Command Name | Rust Parameters | JS `invoke` Payload Keys | Return Type (`T`) | Behavior |
| :- | :--- | :--- | :--- | :--- | :--- |
| 34 | `enhance_photo_super_res` | `photo_id: String, options: SuperResolutionOptions` | `{ photoId: string, options: SuperResolutionOptions }` | `SuperResolutionResult` | Decodes full-res original image (incl. `.CR3`/RAW), runs optional pre-upscale denoise + `2×`/`4×` Catmull-Rom/Lanczos3 + 2-iter IBP & Sobel edge-directed detail synthesis (validating `onnxModelPath` if supplied and falling back cleanly to `edge-ibp`), writes `<stem>_Enhanced-SR{scale}x.png` atomically next to source (or enhanced folder, never overwriting source), inserts a new non-destructive `PhotoRecord` inheriting source EXIF/ratings/keywords/edits, and returns `SuperResolutionResult`. |

---

## 4. Shared Algorithmic Parity Specifications

### 4.1 `Alt`-Drag Threshold Clipping Preview (`u_clippingThresholdMode`: `0 | 1 | 2`)
- **Active Sliders**:
  - `exposure`, `highlights`, `whites` + `Alt` key held → `clippingThresholdMode = "highlights"` (`1`).
  - `shadows`, `blacks` + `Alt` key held → `clippingThresholdMode = "shadows"` (`2`).
- **Display-Only Shader Output (NEVER exported)**:
  - **Mode `1` (`highlights`)**:
    `rClip = step(254.0 / 255.0, r)`, `gClip = step(254.0 / 255.0, g)`, `bClip = step(254.0 / 255.0, b)`
    `displayRgb = vec3(rClip, gClip, bClip)` *(Pure black `#000000` where safe; Red/Green/Blue/Yellow/Cyan/Magenta/White showing exact blown channels!)*
  - **Mode `2` (`shadows`)**:
    `rSafe = step(1.5 / 255.0, r)`, `gSafe = step(1.5 / 255.0, g)`, `bSafe = step(1.5 / 255.0, b)`
    `displayRgb = vec3(rSafe, gSafe, bSafe)` *(Pure white `#ffffff` where safe; Black/Cyan/Magenta/Yellow showing exact crushed channels!)*

### 4.2 1-Click `Auto Enhance` (`computeAutoEnhance(sourceHistogram, currentEdits)`)
1. Compute trimmed channel means (`bins 12..244` of `sourceHistogram.r`, `.g`, `.b`, ignoring clipped shadows/highlights):
   - `temperature = clamp(Math.round(((meanB - meanR) / max(meanR + meanB, 1)) * 95), -35, 35)`
   - `rbAvg = 0.5 * (meanR + meanB)`
   - `tint = clamp(Math.round(((meanG - rbAvg) / max(meanG + rbAvg, 1)) * 95), -25, 25)`
2. Compute balanced `exposure`, `contrast`, `highlights`, `shadows`, `whites`, `blacks` via existing `computeAutoTone(sourceHistogram, ...)`.
3. Add tasteful darkroom presence polish: `vibrance = 18`, `clarity = 12`, `dehaze = 6` (deterministic & idempotent from unmodified `sourceHistogram`, single undoable `"Auto Enhance"` History step!).

### 4.3 Multi-Scale Night Denoise (`nrNightMode`, `nrDetail`, `nrSmoothness`)
When `nrNightMode === true` (and `nrLuminance > 0 || nrColor > 0`):
- **Multi-Scale Wide Chroma Pass**:
  - `r1 = max(1, round(0.0015 * max(w, h)))`, `r2 = max(2, round(r1 * (1.8 + nrSmoothness / 40.0)))`.
  - Compute luma-weighted average of `Cb` & `Cr` across both `r1` cross AND wide `r2` diagonal taps (weighting neighbors by `exp(-pow((Y_q - Y_p) / 0.14, 2.0))` so night sky chroma blotches smooth cleanly without bleeding into bright rooflines!).
  - Blend chroma by `blendC = clamp((nrColor / 100.0) * (0.85 + 0.14 * (nrSmoothness / 100.0)), 0.0, 0.99)`.
- **Edge-Preserving Multi-Scale NLM Luminance Pass**:
  - Detail-modulated range sigma: `sigmaR = (0.02 + (nrLuminance / 100.0) * 0.24) * (1.35 - (nrDetail / 100.0) * 0.85)`.
  - Evaluate 9-tap multi-scale neighborhood (`center` + `4` cardinal taps at `r1` + `4` diagonal taps at `2 * r1`) with luminance affinity weights `w_q = spatialWeight * exp(-pow((lumQ - lumP) / sigmaR, 2.0))`.
  - Blend by `blendL = clamp((nrLuminance / 100.0) * 0.94, 0.0, 0.95)`.
- **One-Click `Night Denoise` Preset Action**: Sets `{ nrNightMode: true, nrLuminance: 65, nrColor: 80, nrDetail: 60, nrSmoothness: 75 }` in one undoable History step!

### 4.4 Edge-Directed Super Resolution (`2×` / `4×`, Rust `super_res.rs` & TS `superResEngine.ts`)
1. If `denoiseStrength > 0`, apply gentle pre-upscale bilateral/chroma denoise scaled by `denoiseStrength`.
2. Upsample image to `outW = inW * scale`, `outH = inH * scale` using bicubic Catmull-Rom / Lanczos3 interpolation *(in Browser fallback, cap `max(outW, outH) <= 3200` if source is huge to keep Web/Playwright instant while still guaranteeing exact `2×`/`4×` on standard Demo/1200px images!)*.
3. Run **2 Iterative Back-Projection (IBP) iterations**: downsample estimate to `(inW, inH)`, compute residual `original - downsampled`, upsample residual, add `0.55 * residual` back into high-res buffer (clamped `[0, 1]`).
4. Run **Halo-Free Sobel Edge-Guided Detail Synthesis** (scaled by `sharpenStrength`):
   - Compute 3×3 Sobel gradient magnitude `grad` on luminance.
   - `edgeMask = smoothstep(0.03, 0.20, grad)` (keeps flat night skies completely noise-free!).
   - Unsharp detail `d = clamp(pixel - blur3x3, -0.16, 0.16)` (hard overshoot clamp prevents ringing halos!).
   - `out = clamp(pixel + d * (sharpenStrength / 100.0) * 1.45 * edgeMask, 0.0, 1.0)`.
5. **Local ONNX Hook**: If `onnxModelPath` (desktop) or uploaded `.onnx` file (browser) is provided, verify non-empty `.onnx` file / protobuf header (`engineUsed` reports `"edge-ibp"` with status notice `"ONNX validated — using built-in Edge-IBP runtime"` until native ORT runtime is linked, never crashing!).

### 4.5 `ARCH-019` WebGL2 `#ifdef ENABLE_SPOTS` Shader Specialization
- Wrap `applySpotRemoval` and its `u_spot*` uniforms inside `#ifdef ENABLE_SPOTS ... #endif` in `src/engine/shaders/colorPass.frag.ts`.
- In `DevelopRenderer`, compile ONLY the base program (`ENABLE_SPOTS` undefined) on initialization; lazily compile & cache the `ENABLE_SPOTS` program the first time `edits.spots.length > 0`!
- Target: Develop first-frame WebGL2 compile + render drops from `3,116 ms` → **`< 850 ms`**!

---

## 5. UI / UX Specification & Shortcuts

### 5.1 Keyboard Shortcuts (Sprint 10 Additions)
| Key | Scope | Action |
| :--- | :--- | :--- |
| `Alt + Drag` | Basic Panel (`Exposure`, `Highlights`, `Shadows`, `Whites`, `Blacks`) | Hold to display pure black/white **Clipping Threshold Mask** live while scrubbing |
| `Shift+A` | Develop Module (photo selected) | Run 1-click **Auto Enhance** (Auto WB + Auto Tone + Presence) |
| `Ctrl/Cmd+Shift+I` | Photo Selected (Library or Develop) | Open **Enhance & Super Resolution (`2×`/`4×`) Modal** |

### 5.2 Required `data-testid` Hooks (Sprint 10 Additions)
- **Clipping & Alt-Drag (Branch B)**:
  - `btn-toggle-clipping` (prominent dedicated `Clipping (J)` button in `DevelopToolbar.tsx`)
  - `alt-clipping-badge` (HUD pill when `clippingThresholdMode !== "off"`, with `data-clipping-threshold="off" | "highlights" | "shadows"` on `develop-canvas`)
- **Auto Enhance (Branch B)**:
  - `btn-auto-enhance` (placed beside `btn-auto-tone` in Basic panel)
- **Super Resolution Modal (Branch B + C)**:
  - `btn-open-enhance` (in Develop toolbar & Library Inspector)
  - `super-res-modal`, `super-res-scale-2x`, `super-res-scale-4x`, `super-res-preview-canvas`, `super-res-split-slider`, `super-res-dimensions-readout`, `slider-superres-denoise`, `slider-superres-sharpen`, `super-res-onnx-input`, `super-res-engine-badge`, `btn-confirm-super-res`, `btn-cancel-super-res`
- **Night Denoise Controls (Branch C)**:
  - `btn-night-denoise`, `toggle-nr-night-mode`, `slider-nrDetail`, `slider-value-nrDetail`, `slider-nrSmoothness`, `slider-value-nrSmoothness`

---

## 6. Acceptance Criteria (`AC-10.1` through `AC-10.10`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-10.1** | **A** | **Rust Super Resolution (`2×`/`4×`) & Non-Destructive Catalog** | Rust integration tests verify `enhance_photo_super_res`: (a) `scale: 2` creates a new catalog photo with exact `2W × 2H` dimensions (`_Enhanced-SR2x.png`) and `scale: 4` creates `4W × 4H`; (b) IBP + edge-directed detail synthesis produces higher edge gradient sharpness than plain bilinear without clipping halos; (c) original source photo's SHA-256 hash remains 100% immutable. |
| **AC-10.2** | **A** | **Rust Multi-Scale Night Denoise & Backward Compat** | Rust integration tests verify legacy Sprint 1–9 `EditSettings` JSON deserializes cleanly with `nrDetail == 50.0`, `nrSmoothness == 50.0`, `nrNightMode == false`; enabling `nrNightMode = true` with `nrLuminance = 65, nrColor = 80, nrDetail = 60, nrSmoothness = 75` cuts synthetic high-ISO blotchy chroma variance by `>= 55%` and flat sky luminance variance by `>= 45%` while keeping a sharp bright star/edge intact. |
| **AC-10.3** | **B** | **Dedicated `Clipping (J)` Button & `Alt`-Drag Threshold Mask** | `DevelopToolbar` renders `btn-toggle-clipping` toggling `data-clipping="true" / "false"` identically to `J`. Holding `Alt` while scrubbing `slider-whites` or `slider-exposure` (at `+3.5`) sets `data-clipping-threshold="highlights"`, renders `alt-clipping-badge`, and switches `develop-canvas` to a pure black backdrop with bright clipped-channel pixels (verified via canvas pixel sampling: safe pixels become `(0,0,0)`). Holding `Alt` on `slider-blacks` sets `"shadows"` with a pure white backdrop; releasing `Alt`/pointer restores normal view cleanly. |
| **AC-10.4** | **B** | **1-Click `Auto Enhance` (`Shift+A`)** | Clicking `btn-auto-enhance` (or pressing `Shift+A`) computes deterministic Auto WB + Auto Tone + Presence (`vibrance = +18`, `clarity = +12`, `dehaze = +6`) from the unmodified source histogram, visibly enhances `develop-canvas`, logs `"Auto Enhance"` in History (undoable with `Ctrl+Z`), and clicking a second time produces identical idempotent slider values. |
| **AC-10.5** | **B** | **`ARCH-019` WebGL2 `#ifdef ENABLE_SPOTS` Fast First-Frame** | `colorPass.frag.ts` gates the 32-spot loop behind `#ifdef ENABLE_SPOTS`, compiling the lightweight base program on initial Develop mount and lazily compiling the spot variant only when `spots.length > 0`. Benchmarked Develop first-frame render drops dramatically (`< 850 ms` budget / `>= 2.5×` faster than `3,116 ms` baseline) while Sprint 7 Spot Removal E2E stays 100% green. |
| **AC-10.6** | **C + B** | **Super Resolution Modal (`Ctrl+Shift+I`) & New Enhanced Photo** | Pressing `Ctrl+Shift+I` (or clicking `btn-open-enhance`) opens `super-res-modal` showing `super-res-preview-canvas` and `super-res-dimensions-readout` (e.g. `1200 × 800 → 2400 × 1600` for `2×`, updating to `4800 × 3200` on `super-res-scale-4x`). Dragging `super-res-split-slider` updates the live split preview. Clicking `btn-confirm-super-res` creates a new enhanced photo in the catalog (`photo-count` increments by 1), opens/selects it cleanly, and persists across `page.reload()`. |
| **AC-10.7** | **C** | **Local ONNX Model Hook & `superResEngine.test.ts`** | `super-res-modal` exposes `super-res-onnx-input` and `super-res-engine-badge`; `superResEngine.test.ts` passes 100% covering `2×`/`4×` upscaling dimensions, IBP edge sharpness vs bilinear without overshoot halos, ONNX magic-byte validation, Auto Enhance determinism, and Multi-Scale Night Denoise math. |
| **AC-10.8** | **C + B** | **One-Click `Night Denoise` & Multi-Scale Controls** | Expanding `panel-noise-reduction` renders `btn-night-denoise`, `toggle-nr-night-mode`, `slider-nrDetail`, and `slider-nrSmoothness`. Clicking `btn-night-denoise` activates `nrNightMode = true`, sets `nrLuminance = 65`, `nrColor = 80`, `nrDetail = 60`, `nrSmoothness = 75`, logs `"Night Denoise"` in History (undoable via `Ctrl+Z`), visibly smooths `develop-canvas`, and persists across reload. |
| **AC-10.9** | **All** | **Canon EOS R50 `.CR3` + Night Denoise + Super Res Workflow** | Selecting `DK_005_Atrium_R50.CR3` (`Canon EOS R50`), applying `Auto Enhance` + `Night Denoise`, and running `2×` Super Resolution creates a non-destructive enhanced high-res photo preserving `Canon EOS R50` EXIF and zero console errors. |
| **AC-10.10** | **All** | **End-to-End Integration & Zero Regressions** | After merging Branches A + B + C: `tsc --noEmit` (0 errors), 100% Vitest tests green, Vite production build green, `npm run bench` green, and full Playwright E2E suite across Sprint 1–10 + S4.5/S6.5/S8.5 passes with 0 console errors and 0 page errors. |
