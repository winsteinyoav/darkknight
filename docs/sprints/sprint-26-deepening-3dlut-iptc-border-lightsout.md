# Deepening Sprint D16 Specification (`v0.26.0`) — True 3D LUT Engine (`.cube` & WebGL2 `TEXTURE_3D`), IPTC Metadata Batch Editor, Fine-Art Gallery Borders & `Lights Out` Mode (`ARCH-066`–`ARCH-069`)

**Sprint Type:** **Full-Time Cinema Color Science, Pro Metadata, Gallery Print Framing & Viewing Focus Sprint** *(Phase 2 Roadmap)*  
**Sprint Status:** Active — Launched Immediately After Quarter-Century Milestone `v0.25.0`  
**Architect Tasks Closed:** `ARCH-066` (True 3D LUT `.cube` 17³/33³ Import/Export + Native WebGL2 `TEXTURE_3D` + Lazy `#ifdef ENABLE_3D_LUT`, `100 → 104` Live GPU Parity), `ARCH-067` (IPTC/EXIF Title, Caption, Creator & Copyright Batch Editor + SQLite/XMP/Export Embedding), `ARCH-068` (Fine-Art Gallery Borders & EXIF Mat Frame Export in 8-Bit & 16-Bit), `ARCH-069` (Pro Darkroom `Lights Out` Dimming Mode `L` / `Shift+L`)  
**Execution Model:** **4 Parallel Git Branches (Zero Merge Conflicts: A Rust, B Engine/Parity, C UI, D QA E2E)** -> Merge Integration -> QA Gate  
**Hard Engineering Ceilings:** Every non-fixture production file **`< 595` non-blank SLOC** • **`0`** `useDarkKnight(` imports in `src/components/**` • Main entry `dist/assets/index-*.js` **`< 270 kB`** (`0` Vite warnings) • **`0`** Vitest stderr warnings • **`0`** bare `outline: none` • **`104 / 104`** Live Chromium WebGL2 GPU Parity (`<= 3/255`)

> **Principal Architect SLOC Protection Note (Pre-D17 Red-Zone Guard):**
> Three existing files sit near the `595` non-blank SLOC ceiling: `spatialDisplayPass.frag.ts` (`583`), `spatial.ts` (`586`), and `export.rs` (`576`).
> - **Branch B MUST** place the 3D LUT GLSL snippet in a dedicated `src/engine/shaders/lut3dSnippet.glsl.ts` module and delegate CPU 3D LUT sampling to `src/engine/lut3dEngine.ts` so `spatialDisplayPass.frag.ts` and `spatial.ts` each add `<= 4` lines and remain strictly **`< 594` non-blank SLOC**!
> - **Branch A MUST** keep all border math in `src-tauri/src/imaging/frame_border.rs` and metadata tag serialization in `src-tauri/src/imaging/metadata_inject.rs` so `src-tauri/src/imaging/export.rs` remains strictly **`< 592` non-blank SLOC**!

---

## 1. Sprint Goal & Photographer Value (`v0.26.0`)

Deepening Sprint D16 (`v0.26.0`) delivers four studio-finishing workflows demanded by cinema colorists, commercial assignment shooters, and fine-art printmakers:

1. **True 3D LUT Engine (`.cube` + Native WebGL2 `TEXTURE_3D`, `ARCH-066`)**: Load any industry-standard Adobe `.cube` (`17³` or `33³`) 3D LUT, apply 4 curated built-in filmic print LUTs (*Kodak 2383 Print*, *Fuji Eterna Warm*, *Cine Teal & Orange*, *Monochrome Silver Oxide*) with `0–100%` intensity, or **export your current DarkKnight Develop grade as a genuine `.cube` file** for DaVinci Resolve / Premiere / standard NLE & photo editors — rendered on GPU via native `gl.TEXTURE_3D` inside lazy `#ifdef ENABLE_3D_LUT` (`0 ms` startup penalty, **104/104** Live WebGL2 GPU parity!).
2. **IPTC / EXIF Copyright & Caption Batch Editor (`ARCH-067`)**: Edit `Title`, `Caption`, `Creator`, and `Copyright` on a single photo or batch-apply across all selected photos (`update_photo_iptc_batch`), persisted in SQLite (`v5`), synced into `.xmp` sidecars (`dc:title`, `dc:description`, `dc:creator`, `dc:rights`), and embedded cleanly into exported JPEG (`APP1` EXIF IFD0), PNG (`tEXt` chunks), and 16-bit TIFF (IFD0 Tags `270`, `315`, `33432`)!
3. **Fine-Art Gallery Border & EXIF Mat Frame Export (`ARCH-068`)**: Frame prints and portfolio shares with `Gallery White`, `Darkroom Black`, `Warm Rag`, or `EXIF Mat` (displaying camera, lens, focal length, aperture, shutter, and ISO below the image) with configurable `1%–15%` border width across both Rust (8-bit & 16-bit RGB) and Browser export.
4. **Pro Darkroom `Lights Out` Mode (`L` / `Shift+L`, `ARCH-069`)**: Press `L` to cycle `normal → dimmed (75% chrome dim) → black (pure blackout gallery view)` (or `Shift+L` backward; `Esc` exits cleanly) so the photograph commands 100% of the eye without losing arrow-key navigation or hover-to-scrub access!

---

## 2. Four-Branch Zero-Conflict Ownership Matrix

| Branch | Owner | Architect Tasks | Strictly Owned Files (Zero Overlap Across A/B/C/D) |
| :--- | :--- | :--- | :--- |
| **Branch A**<br>`deep/d16-rust-3dlut-iptc-border` | **Rust Dev** | `ARCH-066`, `ARCH-067`, `ARCH-068` *(Rust)* + `0.26.0` | `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` *(version `"0.26.0"`)*<br>`src-tauri/src/models/{edits.rs, catalog.rs}` *(add `Lut3dSettings`, `IptcMetadata`, `ExportBorderStyle`, `ExportBorderOptions` — all `#[serde(default)]`)*<br>`src-tauri/src/migrations.rs` *(`v5`: add `iptc_json` column)*<br>`src-tauri/src/db/photos.rs` *(`update_photo_iptc_batch` atomic tx + `iptc_json` hydration)*<br>`src-tauri/src/commands/{mod.rs, catalog.rs}` + `src-tauri/src/lib.rs` *(register IPC Command **#40 `update_photo_iptc_batch`**)*<br>`src-tauri/src/xmp.rs` *(`dc:title`, `dc:description`, `dc:creator`, `dc:rights`)*<br>`src-tauri/src/imaging/lut3d.rs` *(new, `< 300` SLOC — `.cube` 17³/33³ parser/serializer + 4 deterministic `17³` built-ins + trilinear sampler)*<br>`src-tauri/src/imaging/frame_border.rs` *(new, `< 260` SLOC — 8-bit & 16-bit RGB gallery borders + EXIF Mat)*<br>`src-tauri/src/imaging/{mod.rs, pipeline.rs, pipeline_hdr16.rs, metadata_inject.rs, export.rs}`<br>`src-tauri/tests/{backend_integration_tests.rs, parity_tests.rs}` *(CRITICAL: does NOT touch `shared/pipeline_golden_vectors.json`!)* |
| **Branch B**<br>`deep/d16-webgl-3dlut-parity104-border` | **Frontend Dev 1** | `ARCH-066` *(WebGL2/TS + `100→104`)* + `ARCH-067`/`ARCH-068` *(Engine/Backend)* | `package.json` *(version `"0.26.0"`)*<br>`src/types/{edits.ts, editSchema.ts, editsPrimitives.ts, photo.ts, ipc.ts}` *(`Lut3dSettings`, `IptcMetadata`, `ExportBorderOptions`, `LightsOutMode`)*<br>`src/engine/lut3dEngine.ts` *(new, `< 320` SLOC — `.cube` parser/serializer + 4 identical `17³` built-ins + exact trilinear sampler + Develop-grade-to-`.cube` exporter)*<br>`src/engine/frameBorder.ts` *(new, `< 200` SLOC — Canvas2D Gallery White/Darkroom Black/Warm Rag/EXIF Mat)*<br>`src/engine/shaders/lut3dSnippet.glsl.ts` *(new, `< 40` SLOC)*, `src/engine/shaders/spatialDisplayPass.frag.ts`, `src/engine/{webglProgramCache.ts, webglUniformBinders.ts, webglRenderer.ts}` *(6th lazy `#ifdef ENABLE_3D_LUT` bit + native `gl.TEXTURE_3D`)*<br>`src/engine/pipeline/{spatial.ts, index.ts}`<br>`src/services/backend/{types.ts, browserCatalog.ts, browserXmp.ts, browserExport.ts, tauriClient.ts}` *(`updatePhotoIptcBatch`, XMP `dc:*`, Browser border export)*<br>`shared/pipeline_golden_vectors.json` *(expand **`100 → 104`** canonical vectors adding 4 3D LUT vectors!)*<br>`src/engine/__tests__/parity.test.ts` & `tests/e2e/webglParity.spec.ts` *(**104/104** TS & Live Chromium WebGL2 GPU Parity Gate!)*<br>`src/engine/__tests__/lut3dAndBorder.test.ts` *(new)* |
| **Branch C**<br>`deep/d16-ui-lut-iptc-border-lightsout` | **Frontend Dev 2** | `ARCH-066`/`ARCH-067`/`ARCH-068` *(UI)* + `ARCH-069` *(`Lights Out`)* | **ZERO overlap with A, B, or D!** *(Strict `0` `useDarkKnight(` usage — granular slice hooks only!)*<br>`src/components/Lut3dPanel.tsx` *(new, `< 260` SLOC)* + `src/components/DevelopPanel.tsx` *(mounts `<Lut3dPanel />`)*<br>`src/components/IptcMetadataEditor.tsx` *(new, `< 220` SLOC)* + `src/components/InspectorPanel.tsx` *(mounts `<IptcMetadataEditor />`)*<br>`src/components/ExportBorderSection.tsx` *(new, `< 200` SLOC)* + `src/components/BatchExportModal.tsx` *(mounts `<ExportBorderSection />`)*<br>`src/store/UiContext.tsx` *(`lightsOutMode`, `cycleLightsOut`, `resetLightsOut`)* + `src/store/CatalogContext.tsx` *(`updatePhotoIptcBatch` action)*<br>`src/App.tsx`, `src/components/{TopBar.tsx, KeyboardShortcuts.ts, shortcutActions.ts, ShortcutsModal.tsx}` *(`data-lights-out`, `btn-lights-out`, `L`/`Shift+L`/`Esc`)*<br>`src/styles/sprint26-lut-lightsout.css` *(new — zero bare `outline: none`!)* + `src/styles/darkroom.css`<br>`src/components/__tests__/sprint26StudioUi.test.tsx` *(new)* |
| **Branch D**<br>`test/d16-e2e` | **QA Automation** | D16 E2E Verification + `AC-7` flake hardening | `tests/e2e/deepeningD16.spec.ts` *(new — Playwright E2E verifying `AC-D16.1`–`AC-D16.6` against locked `data-testid`s!)*<br>`tests/e2e/sprint01.spec.ts` *(harden `AC-7` back-to-back exposure histogram read with `expect.poll`)* |

---

## 3. Frozen Data Contracts & Exact Mathematical Parity

### 3.1 3D LUT Contract & Deterministic `17³` Built-Ins (`ARCH-066`)

```ts
export interface Lut3dSettings {
  id: string | null;    // null = disabled (exact identity!), built-in slug, or "custom:<name>"
  name: string | null;  // display label
  intensity: number;    // 0..100, default 100
  size?: number;        // 17 or 33 (custom .cube only)
  cubeData?: number[];  // flat RGB float[size³ * 3] Red-fastest (custom .cube only; omitted for built-ins!)
}
// Added to EditSettings (Rust: #[serde(default)]):
// lut3d: Lut3dSettings; // default { id: null, name: null, intensity: 100 }
```

**4 Canonical Built-In `17³` Lattice Generators (`r, g, b ∈ {0/16, 1/16, ..., 16/16}` — Identical in Rust `lut3d.rs` & TS `lut3dEngine.ts`):**
1. **`lut-kodak-2383` (*Kodak 2383 Print*)**:
   - `Y = 0.2126*r + 0.7152*g + 0.0722*b`, `sc(c) = clamp(c + 0.14 * c * (1 - c) * (2*c - 1), 0, 1)`
   - `r' = clamp(sc(r) + 0.045 * Y * (1 - Y) * (2*Y - 0.6) - 0.03 * (1 - Y)^2, 0, 1)`
   - `g' = clamp(sc(g) + 0.015 * Y * (1 - Y), 0, 1)`
   - `b' = clamp(sc(b) - 0.045 * Y * Y + 0.04 * (1 - Y)^2, 0, 1)`
2. **`lut-fuji-eterna` (*Fuji Eterna Warm*)**:
   - `Y = 0.2126*r + 0.7152*g + 0.0722*b`, `lift(c) = 0.04 + 0.92 * c`
   - `r0 = lift(r) + 0.03*r*(1-r)`, `g0 = lift(g) + 0.015*g*(1-g)`, `b0 = lift(b) - 0.025*b*(1-b)`
   - Soften 15% toward `lift(Y)`: `rgb' = clamp(mix(vec3(r0, g0, b0), vec3(lift(Y)), 0.15), 0, 1)`
3. **`lut-cine-teal-orange` (*Cine Teal & Orange*)**:
   - `warm = r - b`
   - `r' = clamp(r + 0.06 * max(0, warm) - 0.05 * max(0, -warm), 0, 1)`
   - `g' = clamp(g + 0.025 * max(0, -warm) - 0.01 * max(0, warm), 0, 1)`
   - `b' = clamp(b + 0.055 * max(0, -warm) - 0.06 * max(0, warm), 0, 1)`
4. **`lut-silver-oxide` (*Monochrome Silver Oxide*)**:
   - `Y = clamp(0.28*r + 0.60*g + 0.12*b, 0, 1)`
   - `Yc = clamp(Y + 0.22 * Y * (1 - Y) * (2*Y - 1), 0, 1)`
   - `r' = clamp(Yc * 0.97, 0, 1)`, `g' = clamp(Yc * 0.99, 0, 1)`, `b' = clamp(Yc * 1.03 + 0.015 * (1 - Yc), 0, 1)`

**WebGL2 `TEXTURE_3D` Exact Texel-Center Sampling (Lazy 6th Pass-2 Bit `#ifdef ENABLE_3D_LUT`):**
```glsl
float lutScale  = (u_lutSize - 1.0) / u_lutSize;
float lutOffset = 0.5 / u_lutSize;
vec3 lutCoord   = clamp(rgb, 0.0, 1.0) * lutScale + lutOffset;
vec3 lutSample  = texture(u_lut3dTex, lutCoord).rgb;
rgb = mix(rgb, lutSample, clamp(u_lutIntensity, 0.0, 1.0));
```
*(Rust & TS CPU execute exact matching 8-corner trilinear interpolation on the same `N³` lattice!)*

### 3.2 IPTC Metadata & IPC Command #40 (`ARCH-067`)
```ts
export interface IptcMetadata {
  title: string | null;
  caption: string | null;
  creator: string | null;
  copyright: string | null;
}
```
- **IPC Command #40**: `update_photo_iptc_batch(photo_ids: Vec<String>, iptc: IptcMetadata)` → JS `{ photoIds: string[], iptc: IptcMetadata }` → `PhotoRecord[]` (single atomic SQLite tx updating `iptc_json`).
- **XMP**: `dc:title`, `dc:description`, `dc:creator`, `dc:rights`.
- **Export Embedding (`include_exif == true`)**: JPEG `APP1` IFD0 (`0x010E`, `0x013B`, `0x8298`), PNG `tEXt` (`Title`, `Description`, `Author`, `Copyright`), TIFF16 IFD0 (`270`, `315`, `33432`).

### 3.3 Fine-Art Gallery Border & EXIF Mat (`ARCH-068`)
```ts
export type ExportBorderStyle = "none" | "galleryWhite" | "darkroomBlack" | "warmRag" | "exifMat";

export interface ExportBorderOptions {
  style: ExportBorderStyle; // default "none"
  widthPct: number;         // 1..15, default 5
}
```
- Border pixel thickness `pad = max(4, round(min(w, h) * (widthPct / 100.0)))`.
- Colors: `galleryWhite` `#f8f8f6`, `darkroomBlack` `#141414`, `warmRag` `#efeae0` (+ `1px` `#d4cec2` inner frame), `exifMat` `#f6f5f2` with weighted bottom margin `max(round(pad * 1.9), 44)` printing centered `#2b2b2b` EXIF caption strip.

### 3.4 `Lights Out` Mode (`ARCH-069`)
- `lightsOutMode: "normal" | "dimmed" | "black"` exposed as `data-lights-out` on `.app-shell`.
- `L` cycles `normal → dimmed → black → normal`; `Shift+L` cycles backward; `Escape` returns to `normal` when no modal/tool overlay is open.

---

## 4. Required `data-testid` Hooks (D16 Additions)

*(All Sprint 1–10 & D1–D15 `data-testid`s MUST remain 100% intact.)*
- **3D LUT Panel (Branch C)**: `panel-lut3d`, `select-lut3d-builtin`, `slider-lut3d-intensity`, `slider-value-lut3d-intensity`, `input-import-cube-lut`, `btn-export-cube-lut`, `btn-reset-lut3d`
- **IPTC Metadata Editor (Branch C)**: `panel-iptc-metadata`, `input-iptc-title`, `input-iptc-caption`, `input-iptc-creator`, `input-iptc-copyright`, `btn-save-iptc`, `btn-apply-iptc-batch`
- **Export Border Section (Branch C)**: `export-border-section`, `select-export-border-style`, `slider-export-border-width`, `slider-value-export-border-width`
- **Lights Out Mode (Branch C)**: `btn-lights-out`, plus `data-lights-out="normal" | "dimmed" | "black"` attribute on `.app-shell` (`data-testid="app-shell"`)

---

## 5. Acceptance Criteria (`AC-D16.1` through `AC-D16.6`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-D16.1** | **A + B + C** | **True 3D LUT Engine & `104/104` Live WebGL2 GPU Parity (`ARCH-066`)** | Selecting `"lut-kodak-2383"` or `"lut-silver-oxide"` in `select-lut3d-builtin` visibly transforms `develop-canvas` via native `gl.TEXTURE_3D` inside lazy `#ifdef ENABLE_3D_LUT`, respects `slider-lut3d-intensity` (`0%` = exact identity), supports importing a real `.cube` file via `input-import-cube-lut` and exporting a valid `LUT_3D_SIZE 17` `.cube` file via `btn-export-cube-lut`, and passes **`104 / 104`** golden parity across Rust (`<= 2/255`), TS (`<= 2/255`), and **Live Chromium WebGL2 GPU** (`tests/e2e/webglParity.spec.ts`, `<= 3/255`)! |
| **AC-D16.2** | **A + B + C** | **IPTC Batch Editor, XMP & Export Embedding (`ARCH-067`)** | Entering Title, Caption, Creator, and Copyright in `panel-iptc-metadata` and clicking `btn-save-iptc` (or `btn-apply-iptc-batch` across multi-selected photos) persists across `page.reload()`, round-trips cleanly through `.xmp` sidecars (`dc:title`/`description`/`creator`/`rights`), and Rust integration tests confirm embedded metadata tags inside exported JPEG (`APP1`), PNG (`tEXt`), and TIFF16 (IFD0 `270`/`315`/`33432`)! |
| **AC-D16.3** | **A + B + C** | **Fine-Art Gallery Border & EXIF Mat Export (`ARCH-068`)** | Inside `export-modal`, choosing `"galleryWhite"`, `"warmRag"`, or `"exifMat"` in `select-export-border-style` with `slider-export-border-width = 8` exports cleanly with `export-toast`; both Rust (`frame_border.rs` 8-bit & 16-bit) and TS (`lut3dAndBorder.test.ts`) verify output dimensions expand strictly by `2 * pad` (and weighted bottom margin on `exifMat`), corner pixels match the mat color, and source files remain 100% immutable! |
| **AC-D16.4** | **C + D** | **Pro Darkroom `Lights Out` Mode (`L` / `Shift+L`, `ARCH-069`)** | Pressing `L` (or clicking `btn-lights-out`) cycles `app-shell` `data-lights-out` through `"normal" → "dimmed" → "black" → "normal"`, `Shift+L` cycles backward, `Escape` returns cleanly to `"normal"`, Develop slider scrubbing and `ArrowRight`/`ArrowLeft` navigation remain fully functional while dimmed, and zero bare `outline: none` rules exist! |
| **AC-D16.5** | **All** | **Strict Architecture & Bundle Ceilings (`0.26.0`)** | All 4 manifests (`package.json`, `Cargo.toml`, `Cargo.lock`, `tauri.conf.json`) synced to `"0.26.0"`; **EVERY non-fixture production file `< 595` non-blank SLOC**; **`0`** `useDarkKnight(` imports in `src/components/**`; `dist/assets/index-*.js < 270 kB` (`0` Vite warnings); `npm test` prints **0 stderr warnings**! |
| **AC-D16.6** | **D + All** | **Full Zero-Regression Gate (`v0.26.0`)** | `npx tsc --noEmit` (0 errors), 100% Vitest + quality + stress + resilience suites green, **`104 / 104` Live Chromium WebGL2 GPU Parity**, and **100% pass across all Sprint 1–D15 + new `tests/e2e/deepeningD16.spec.ts` Playwright E2E tests** with 0 console/page errors! |
