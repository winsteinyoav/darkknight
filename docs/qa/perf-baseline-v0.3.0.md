# DarkKnight `v0.3.0` — Automated Performance Baseline Report

**Date:** 2026-11-30  
**Git Tag / Base:** `v0.3.0` (branch `feat/s45-perf-benchmarks`)  
**Benchmark Suites:**
- CPU Micro-Benchmarks: `tests/perf/pipelineBench.test.ts` (`npm.cmd run test:perf:cpu`)
- Real-Chrome Browser Benchmarks: `tests/perf/browserPerf.spec.ts` (`npm.cmd run test:perf:browser`, Vite preview on port `1425`, Chrome + ANGLE SwiftShader WebGL2, `--enable-precise-memory-info`)

> **Purpose:** Establish reproducible, hard `v0.3.0` baseline numbers before the **v0.4.5 Stabilization & Performance Sprint** so every optimization can be verified quantitatively against real regressions budgets.

---

## 1. CPU Micro-Benchmarks (Vitest / Node)

Measured via `npm.cmd run test:perf:cpu` (`vitest run --config vitest.perf.config.ts`) with warmup iterations excluded:

| Benchmark | Runs | Median (ms) | P95 (ms) | Mean (ms) | Min (ms) | Max (ms) | CI Budget (ms) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Full S3 CPU Pipeline (`1MP 1000×1000`, Basic + Curve + 8-HSL + Clarity + Dehaze + Vignette) | 7 | **557.645** | **569.979** | 558.571 | 547.997 | 569.979 | 2,500 |
| `computeHistogramFromRgba` (`1200×800`, `stride=1`) | 15 | **9.045** | **22.366** | 10.605 | 7.884 | 22.366 | 250 |
| `computeHistogramFromRgba` (`1200×800`, `stride=4`) | 25 | **2.371** | **2.677** | 2.421 | 2.343 | 2.954 | 100 |
| `computeAutoTone` (256-bin histogram, ×1,000 calls) | 15 | **1.079** | **1.395** | 1.113 | 1.070 | 1.395 | 150 |
| `normalizeEditSettings` (×10,000 calls) | 15 | **5.846** | **7.111** | 5.980 | 5.701 | 7.111 | 500 |
| `clampEditSettings` (×10,000 calls) | 15 | **5.710** | **7.698** | 5.993 | 5.618 | 7.698 | 500 |
| `BrowserBackend.listPhotos` (500 photos, unfiltered sort + clone) | 20 | **0.323** | **0.368** | 0.370 | 0.307 | 1.189 | 150 |
| `BrowserBackend.listPhotos` (500 photos, combined flag + rating + color + search) | 20 | **0.015** | **0.027** | 0.017 | 0.012 | 0.029 | 100 |

---

## 2. Real-Chrome Browser Performance Benchmarks (Playwright + WebGL2)

Measured via `npm.cmd run test:perf:browser` (`playwright test --config playwright.perf.config.ts`) against `dist/` served by `vite preview` on `http://127.0.0.1:1425`:

| Metric | Measured Baseline (`v0.3.0`) | Notes |
| :--- | ---: | :--- |
| **Cold Startup -> Interactive Grid (6 loaded thumbs)** | **1,643 ms** | Includes page load + Demo Gallery procedural canvas seeding & thumbnail encoding |
| **Grid -> Develop + First WebGL2 Frame** | **1,047 ms** | `rendererMode = "webgl2"` (ANGLE SwiftShader) |
| **30-Frame Exposure Scrub — Avg Frame Time** | **228.09 ms** (**4.4 FPS**) | Full round-trip: React state -> WebGL2 render -> synchronous `gl.readPixels` histogram -> paint |
| **30-Frame Exposure Scrub — Median Frame Time** | **237.80 ms** | — |
| **30-Frame Exposure Scrub — P95 Frame Time** | **256.40 ms** | Max spike: `318.80 ms` |
| **30-Frame Exposure Scrub — Total Duration** | **6,843.4 ms** | — |
| **Leak Check (6 photos × 3 cycles = 18 switches) — DOM Nodes** | **394 -> 392** (`-2` delta) | **PASS — Zero DOM node leak** |
| **Leak Check (18 switches) — JS Heap (`performance.memory`)** | **13.05 MB -> 31.73 MB** (`+18.68 MB`) | Notable transient allocation pressure from repeated preview decoding + `readbackBuffer` allocations |
| **Photo Switch Latency (18 switches)** | **594.1 ms / switch** (`10,693 ms` total) | Repeated data-URL decode + 512px source histogram canvas + texture re-upload |
| **Console / Page Errors** | **0** | Clean |

---

## 3. Production Bundle Size (`dist/assets/`)

| Asset File | Raw Bytes | Raw KB | Gzip KB (Vite) |
| :--- | ---: | ---: | ---: |
| `index-DN8CHfFG.js` | 330,000 | 322.27 KB | 98.03 KB |
| `dist-js-CoEaNoas.js` | 291 | 0.28 KB | 0.18 KB |
| `core-DV6XEvTN.js` | 96 | 0.09 KB | 0.11 KB |
| **Total JS** | **330,387** | **322.64 KB** | **~98.32 KB** |
| `index-BnHzFiqd.css` | 38,779 | 37.87 KB | 7.20 KB |
| **Total CSS** | **38,779** | **37.87 KB** | **7.20 KB** |

---

## 4. Top Observed Performance Bottlenecks (Targets for `v0.4.5` Stabilization Sprint)

Ranked by real-world photographer impact:

### Bottleneck #1 (HIGH — Causes `228 ms / frame` / `4.4 FPS` during slider scrubbing): Synchronous Full-Res `gl.readPixels` Histogram Readback + Monolithic Context Re-Render
- **Where:** `src/components/DevelopView.tsx:162-173` & `src/engine/webglRenderer.ts` (`computeHistogram()`).
- **Root Cause:** Every single slider `onChange` tick synchronously executes `gl.readPixels(0, 0, 1200, 800, ...)` (a **3.84 MB** synchronous GPU pipeline stall!), and then pushes the new `HistogramData` into the monolithic `DarkKnightContext`, triggering React re-renders across the entire workspace (`TopBar`, `Filmstrip`, `LeftPanel`, `DevelopPanel`, `DevelopView`) on every scrub frame.
- **Recommended Fix for `v0.4.5`:**
  1. Render histogram readback into a tiny **160×120 (or 128×128) offscreen WebGL2 FBO** — reduces GPU readback payload by **~50×** (`3.84 MB -> 76 KB`) and eliminates main-canvas stall.
  2. Schedule histogram updates asynchronously (throttled `requestAnimationFrame` / 50–80ms cadence while dragging, immediate on release).
  3. Split `Histogram` state out of `DarkKnightContext` (or push directly via ref/subscription to `Histogram.tsx`) so scrubbing never re-renders `Filmstrip` or `TopBar`.
- **Expected Impact:** **5×–10× faster slider scrub frame time** (`228 ms` -> `< 35 ms` even on software SwiftShader; locked 60 FPS on hardware GPU).

### Bottleneck #2 (HIGH — Causes `594 ms / photo switch` & `+18.68 MB` JS heap growth): Redundant Data-URL Image Decoding, Source Histogram Recomputation & `readbackBuffer` Reallocation
- **Where:** `src/components/DevelopView.tsx:120-131` & `src/engine/webglRenderer.ts:563-590`.
- **Root Cause:** Switching back to an already-viewed photo re-decodes `loadImageFromDataUrl(preview.dataUrl)`, creates a new 512px temporary `<canvas>` to recompute `sourceHistogram`, and allocates a fresh `new Uint8Array(targetW * targetH * 4)` (`3.84 MB`) every switch instead of caching decoded `ImageBitmap`/`HTMLImageElement` + `sourceHistogram` (LRU cache) and reusing the readback typed array.
- **Recommended Fix for `v0.4.5`:**
  1. Cache decoded preview `HTMLImageElement`/`ImageBitmap` + `sourceHistogram` in a small bounded LRU cache (e.g., max 8 photos) and reuse `readbackBuffer` when capacity suffices.
  2. Cache WebGL2 textures (or upload cached `ImageBitmap` directly) for instant Filmstrip flipping.
- **Expected Impact:** Photo switch time **`594 ms -> < 120 ms`**, heap delta **`+18.68 MB -> < 5 MB`**.

### Bottleneck #3 (MEDIUM — Causes `557.6 ms` 1MP CPU pipeline): Per-Pixel Transcendentals & Array Tuple Allocations in `colorPipeline.ts`
- **Where:** `src/engine/colorPipeline.ts` (`applyFullPipelineToRgba`, `applyToneCurveChannel`, `applyHslToRgb`, `applyDehazeToRgb`, `applyVignetteToRgb`).
- **Root Cause:** For 1,000,000 pixels, the CPU path executes millions of `Math.pow`/`Math.exp`/`Math.sin` calls and allocates 3–5 million short-lived `[r, g, b]` JS arrays per frame.
- **Recommended Fix for `v0.4.5`:**
  1. Precompute 256/1024-entry `Float32Array` lookup tables (LUTs) for `gamma 2.2` / `inv-gamma 1/2.2` and the 4-zone Parametric Tone Curve once per `applyFullPipelineToRgba` call.
  2. Inline scalar `r, g, b` mutations (zero per-pixel array allocations).
- **Expected Impact:** 1MP CPU pipeline **`557.6 ms -> < 120 ms`** (4×–6× speedup for Canvas2D fallback and CPU processing).

### Bottleneck #4 (MEDIUM — WebGL2 Clarity ALU Amplification): 5× Redundant `processColorStages()` in Fragment Shader When `clarity != 0`
- **Where:** `src/engine/webglRenderer.ts:306-318`.
- **Root Cause:** When `clarity != 0`, the single-pass fragment shader calls `processColorStages()` 5 times per pixel (center + 4 cross taps), executing Tone Curve + 8-band HSL + Dehaze 5× per fragment.
- **Recommended Fix for `v0.4.5`:** Use a lightweight 2-pass WebGL2 FBO pipeline (Pass 1: Stages A–E.1 into FBO; Pass 2: Clarity 4-tap sample on FBO + Vignette + Clipping) so `processColorStages()` runs strictly **1× per pixel**.
