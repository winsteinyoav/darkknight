# DarkKnight — Principal Architecture Audit

> **Historical Archive (`v0.8.5`):** Point-in-time engineering audit from `2026-11-30`. See [README.md](../README.md) and [PRODUCT_VISION.md](PRODUCT_VISION.md) for DarkKnight `v0.72.0+`.

**Last Updated:** 2026-11-30 (Post-Stabilization S8.5 Final Verification Audit — Ready for P0 Sprint 9)  
**Audited Baseline:** `main` @ `56546c0` (Sprints 1–8 + Stabilization S4.5, S6.5 & S8.5 `v0.8.5` merged; `220/220` Vitest, `54/54` golden parity vectors, `0` TS errors, `0` Vite warnings; **P0 Sprint 9 Canon `.CR3` & EOS R50 RAW Pipeline** next)  
**Auditor:** Principal Software Architect  
**Scope:** Full codebase (`src/**`, `src-tauri/**`, `shared/**`, `tests/**`, `docs/sprints/sprint-09.md`, build config)

---

## 1. Executive Summary — **18 / 18 Architectural Debt Closed (`v0.8.5`)**

With Stabilization Sprint S8.5 (`v0.8.5`) merged onto `main @ 56546c0`, **100% of tracked architectural tasks (`ARCH-001` through `ARCH-018`) are VERIFIED CLOSED**.

DarkKnight's codebase is now in its cleanest structural state since Sprint 1 — **not a single production TypeScript or Rust module exceeds 940 LOC**, and every former monolith has been cleanly modularized behind thin backward-compatible barrels:

| Former Monolith | Peak LOC | S8.5 LOC (`56546c0`) | Verified Modular Architecture |
| :--- | :---: | :---: | :--- |
| `src/services/backend.ts` | 2,453 | **27** | 8 domain modules in `src/services/backend/*` (all `< 440 LOC`) |
| `src/store/useDarkKnightStore.tsx` | 2,304 | **145** | 4 isolated contexts (`Ui`, `Viewport`, `Catalog`, `Develop`) + action modules + `histogramChannel.ts` |
| `src/styles/darkroom.css` | 2,288 | **10** | 6 modular stylesheets (`tokens`, `controls`, `layout`, `library`, `develop`, `modals` — all `< 490 LOC`) |
| `src/engine/colorPipeline.ts` | 2,068 | **103** | 8 modules in `src/engine/pipeline/*` (all `< 465 LOC`) |
| `src/types/darkknight.ts` | 2,012 | **7** | 9 canonical modules in `src/types/*` (all `< 440 LOC`) + deduplicated sprint shims |
| `src-tauri/src/db.rs` | 1,768 | **Modular (5 files)** | `db/{mod,photos,collections,presets,studio}.rs` (all `< 440 LOC`) + `include_str!` `shared/builtin_presets.json` |
| `src/engine/webglRenderer.ts` | 1,754 | **824** | Extracted `previewImageCache.ts`, `blobExporter.ts`, `webglUniformBinders.ts` |
| `src-tauri/src/models.rs` | 1,210 | **Modular (3 files)** | `models/{mod,edits,catalog}.rs` (all `<= 420 LOC`) |
| `src-tauri/src/imaging.rs` | 1,131 | **Modular (12 files)** | `imaging/{mod,exif,geometry,lens,color_math,mastery,denoise,masks,watermark,pipeline,cache,export}.rs` (all `<= 380 LOC`) |
| `src/components/DevelopView.tsx` | 1,125 | **548** | Extracted `ReferencePane.tsx` & `DevelopToolbar.tsx`; 100% granular slice hooks + `dispose(true)` |

### Verified Engineering Invariants on `main @ 56546c0`
- **Cross-Engine Parity:** **54 canonical golden vectors** (`shared/pipeline_golden_vectors.json`, `1,241 LOC`) verified identically across WebGL2, TypeScript CPU (`parity.test.ts`), and Rust (`parity_tests.rs`) within `<= 2/255`, including unified **5-tap cross Rec.709** Bilateral Luminance NR + BT.601 YCbCr Color NR (`denoise.rs` single scratch buffer ping-pong).
- **Zero-Base64 Desktop Media Streaming:** `src-tauri/src/imaging/cache.rs:405-448` omits Base64 `data_url` encoding whenever `cache_path` is populated on disk (`include_data_url = false`), streaming cached files natively over Tauri's `asset://` protocol with automatic Base64 fallback on write error.
- **Full Resilience & Security:** Scoped `<ErrorBoundary>` across every `App.tsx` view and modal, WebGL2 `webglcontextlost`/`restored` auto-recovery (including `u_pointCurveLut` reload) + `dispose(true)` on Develop & Reference unmount, strict Tauri v2 CSP, lock-free `CloseRequested` edit-flush handshake, `PRAGMA user_version` migrations with `.bak` backups, and all 3 manifests synchronized at **`0.8.5`**.
- **Feature Completeness:** `CopySettingsModal.tsx` (420 LOC) covers **all Sprint 1–8** adjustment groups.

---

## 2. Largest Production Files Health Snapshot (`main @ 56546c0`)

| File | LOC | KB | Status |
| :--- | :---: | :---: | :--- |
| `src/services/demoGallery.ts` | 940 | 27.4 | Lazy-loaded dynamically (`demoGallery-*.js`, 14.4 KB chunk) |
| `src/engine/webglRenderer.ts` | 824 | 26.5 | Clean 2-pass WebGL2 FBO + 160×120 Histogram FBO orchestrator |
| `src/components/MasksPanel.tsx` | 799 | 30.7 | Acceptable; split if brush/color-range masks added in S10+ |
| `src/components/BatchExportModal.tsx` | 791 | 28.3 | Acceptable |
| `src-tauri/src/commands.rs` | 765 | 25.7 | Thin Tauri command handlers (`spawn_blocking`); consider `commands/` split if > 900 LOC |
| `src/components/ColorGradingPanel.tsx` | 741 | 27.7 | Acceptable |
| `src/engine/masteryMath.ts` | 686 | 20.2 | Canonical Sprint 7 Fritsch–Carlson spline, Calibration & Spot math |
| `src/store/ViewportContext.tsx` | 681 | 21.6 | Acceptable |
| `src/components/DevelopView.tsx` | 548 | 21.5 | Clean — granular slice hooks (`useDevelop`/`useViewport`/`useCatalog`/`usePhotoPreview`) |
| `src-tauri/src/raw.rs` | **466** | 15.3 | **Sprint 9 Hot Target** — modularize into `src-tauri/src/raw/*` before adding `.CR3` & `rawler`! |

---

## 3. Architectural Guardrails for P0 Sprint 9 — Canon `.CR3` & EOS R50 Native RAW Pipeline

Sprint 9 (`docs/sprints/sprint-09.md`) upgrades DarkKnight's RAW engine to **`rawler`** (pure Rust, Canon `.CR3` + CRX + EOS R50), adds fast embedded `THMB`/`PRVW` extraction, zero-dependency Browser `.CR3` drag-and-drop parsing (`cr3Parser.ts`), and 5 Canon-style **Camera Color Profiles**. Enforce these **6 mandatory guardrails** across Branches A, B, and C so Sprint 9 ships blazingly fast with zero regressions:

```mermaid
flowchart TB
    subgraph RustCR3["Rust Branch A: Modular src-tauri/src/raw/ (All Files < 350 LOC)"]
        CR3Box["raw/cr3.rs — Streaming BufReader + Seek ISOBMFF Walker\n- Skips 25-65 MB mdat in O(1) (reads ~50 KB for EXIF/THMB/PRVW!)\n- Parses CMT1/CMT2 TIFF IFDs (LE & BE) + SOI..EOI JPEG extraction"]
        Demosaic["raw/demosaic.rs — Rayon-Parallel 14-Bit Pipeline\n- par_chunks_mut black/white norm + WB + 3x3 Bayer demosaic\n- Row-normalized cam_to_srgb 3x3 matrix + 4096-entry sRGB LUT"]
        RawMod["raw/mod.rs — rawler Orchestration & C-RAW Resilience\n- catch_unwind around rawler::decode_file()\n- Seamless fallback to embedded PRVW JPEG on exotic C-RAW errors"]
    end

    subgraph BrowserCR3["Frontend Branch B + C: Safe Browser CR3 Import & Profiles"]
        TSParser["src/engine/cr3Parser.ts — Bounds-Checked DataView Parser\n- Strict box size validation (size >= 8, depth <= 8, no 0-size loops)"]
        MediaStore["Media Persistence Guard\n- NEVER write 2-4 MB Base64 PRVW JPEGs into 5 MB localStorage!\n- Keep PhotoRecord JSON in localStorage; store imported blobs in\n  in-memory Map / IndexedDB (or downscaled < 120 KB preview fallback)"]
        Profile["CameraProfile Stage (Pass 1 Pre-Basic)\n- standard == exact identity (fast-skip, 54 existing vectors untouched!)\n- Add 4+ CameraProfile golden vectors -> 58+ total in TS & Rust"]
    end

    CR3Box --> RawMod
    Demosaic --> RawMod
    TSParser --> MediaStore
    MediaStore --> Profile
```

### Guardrail 1 — Streaming `Seek` ISOBMFF Reading in Rust (`raw/cr3.rs`)
- Real Canon EOS R50 `.CR3` files are **25–35 MB** each (EOS R5 up to **65 MB**). Calling `fs::read(path)` during `import_folder` on a 500-photo SD card would read **15+ GB** of compressed `mdat` sensor data just to parse EXIF and thumbnails!
- **Rule:** Walk top-level ISOBMFF boxes (`ftyp`, `moov`, `uuid`, `mdat`) using `BufReader<File>` + `seek(SeekFrom::Current(...))` (handling 64-bit `size == 1` extended headers), **skipping `mdat` in `O(1)`** without allocating or reading it. Only read small `moov` and `uuid` (`eaf42b5e-...`) payloads.

### Guardrail 2 — Parallelize `demosaic_bayer_bilinear` with `rayon` + 4096-Entry sRGB LUT (`raw/demosaic.rs`)
- Existing `src-tauri/src/raw.rs:98-160` runs **100% single-threaded** with per-pixel `put_pixel` and per-channel `powf(1.0 / 2.4)`. On a 24MP Canon EOS R50 `.CR3`, that would stall Develop preview / Export for **1.5–3+ seconds per photo**.
- **Rule:** Parallelize normalization + 3×3 Bayer demosaic + 3×3 row-normalized `cam_to_srgb` matrix + sRGB encoding via **`rayon::par_chunks_mut`** directly into a flat `Vec<u8>`, replacing `powf(1.0 / 2.4)` with a `static` / precomputed **4096-entry `LINEAR_TO_SRGB_LUT`** (`< 0.1/255` error, **8×–15× faster**).

### Guardrail 3 — Modularize `src-tauri/src/raw.rs` (Already 466 LOC) + Post-S8.5 Path Alignment
- Split `src-tauri/src/raw.rs` into **`src-tauri/src/raw/{mod.rs, cr3.rs, demosaic.rs}`** (each `< 350 LOC`) so Sprint 9 doesn't create a new 1,000-LOC Rust monolith.
- **Post-S8.5 Path Note for Branch A:** `docs/sprints/sprint-09.md:26` references `src-tauri/src/models.rs`, which S8.5 modularized into **`src-tauri/src/models/{mod.rs, edits.rs, catalog.rs}`** — add `CameraProfile` and `EditSettings.camera_profile` (`#[serde(default)]`) inside **`src-tauri/src/models/edits.rs`** and re-export from `models/mod.rs`.

### Guardrail 4 — Panic Containment & C-RAW `PRVW` Fallback (`raw/mod.rs`)
- Wrap `rawler::decode_file(path)` inside `std::panic::catch_unwind(AssertUnwindSafe(...))` so malformed files or upstream decoder edge cases can never crash Tauri's blocking worker pool.
- If `rawler` returns an unsupported compression error (e.g., an exotic C-RAW variant or future Canon body), log a clean warning and **fall back seamlessly to `extract_cr3_embedded_jpeg(path)` (`PRVW`)** so the photographer can always view, edit, and export their shot.

### Guardrail 5 — Browser `.CR3` Import Must Respect `localStorage`'s 5 MB Quota
- A real Canon EOS R50 `.CR3` `PRVW` JPEG is **1.5–4 MB**. Persisting raw Base64 previews of imported local files into `localStorage` will trip `QuotaExceededError` on the 2nd dropped file!
- **Rule:** Keep `localStorage` strictly for lightweight `PhotoRecord` JSON metadata. Store imported local file thumbnails/previews in an in-memory map / **IndexedDB** (`darkknight_media_v1`) for reload persistence (falling back to a compact `<= 800px` q75 thumbnail `< 100 KB` only if IndexedDB is unavailable in headless environments).
- In `src/engine/cr3Parser.ts`, strictly validate every ISOBMFF box (`boxSize >= 8`, `offset + boxSize <= buffer.byteLength`, max recursion depth `<= 8`, guard `size == 0` EOF boxes) so corrupt binaries return `{ isCr3: false, ... }` cleanly without throwing or hanging.

### Guardrail 6 — `CameraProfile` Strict Identity & 58+ Golden Parity Vectors
- `"standard"` MUST fast-skip (`u_cameraProfile == 0` in `colorPass.frag.ts`, `CameraProfile::Standard` no-op in `imaging/color_math.rs` and `engine/pipeline/basic.ts`) so **all 54 existing golden parity vectors stay 100% unchanged**.
- Append **4+ `CameraProfile` golden vectors** (`portrait`, `landscape`, `neutral`, `monochrome` verifying exact grayscale `R == G == B`) to `shared/pipeline_golden_vectors.json` verified identically in both `parity.test.ts` and `parity_tests.rs` (**58+ vectors total**).
- Also add `"cameraProfile"` to `CopySettingsModal.tsx` (or Basic group) so photographers can copy/paste Canon profiles across bursts.
