# Sprint 09 Specification — Canon CR3 & EOS R50 Native RAW Pipeline (P0 User Request)

**Sprint Status:** Spec Ready — **P0 Top-Priority User Feature Request** (Runs Immediately After `v0.8.5`)  
**Depends On:** Sprint 01–08 + Stabilization S4.5, S6.5 & S8.5 (`v0.8.5`) on `main`  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Automation  
**QA Verification:** Rust integration tests (real-structure synthetic Canon EOS R50 `.CR3` fixture) + Frontend Vitest (`cr3Parser.test.ts`) + Playwright E2E against `AC-9.1` through `AC-9.10` *(plus full Sprint 1–8 regression suite)*

---

## 1. Sprint Goal & Photographer Value

Canon mirrorless photographers—specifically **Canon EOS R50** shooters—rely on Canon's modern ISOBMFF **`.CR3`** RAW format (both full 14-bit CRX RAW and compact C-RAW). Sprint 9 makes DarkKnight a **first-class Canon `.CR3` darkroom** on both native Desktop (Tauri/Rust) and Browser preview:

1. **Native Pure-Rust `.CR3` & EOS R50 Engine (`rawler`)**: Upgrade the Rust RAW engine from legacy `rawloader` to **`rawler`** (pure Rust, zero C/C++ FFI, native Canon CR3 + CRX + Canon EOS R50 + CR2/DNG/NEF/ARW/RAF/ORF/RW2).
2. **10× Faster Library Import via Embedded CR3 Previews**: Extract Canon's embedded `THMB`/`PRVW` JPEG previews during import & Library thumbnailing so an SD card full of 24MP `.CR3` files populates the Grid instantaneously, while Develop & Export decode full **14-bit sensor data** with Canon EOS R50 camera WB multipliers and Camera RGB → sRGB color matrices.
3. **Accurate Canon CR3 EXIF (`CMT1` / `CMT2`)**: Parse Canon's ISOBMFF metadata boxes so `Canon`, `Canon EOS R50`, `RF-S` / `RF` lens name, ISO, shutter speed, aperture, focal length, and `DateTimeOriginal` appear crisply in the Inspector.
4. **Real `.CR3` Drag-and-Drop in Browser Mode**: Include a zero-dependency pure-TypeScript ISOBMFF `.CR3` parser so photographers can drag-and-drop real Canon EOS R50 `.CR3` files straight into the browser (extracting embedded `PRVW` preview + `CMT1`/`CMT2` EXIF locally) OR import folders natively on Desktop!
5. **Canon-Style Camera Color Profiles & RAW Badges**: Display crisp `CR3` / `RAW` badges across Grid, Filmstrip, Inspector, Compare & Survey, upgrade one Demo Sample photo to a **Canon EOS R50 `.CR3`** (`DK_005_Atrium_R50.CR3`, keeping demo count = 6 for zero E2E regressions!), and add a **RAW & Camera Profile** selector (`Camera Standard`, `Camera Portrait`, `Camera Landscape`, `Camera Neutral`, `Monochrome`) with 1:1 WebGL2/Rust parity.

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- |
| **Branch A**<br>`feat/s9-cr3-rust-engine` | **Rust Dev** | `src-tauri/Cargo.toml` *(replace `rawloader` with `rawler = "0.7"`, version `0.9.0`)*<br>`src-tauri/tauri.conf.json` *(version `0.9.0`)*<br>`src-tauri/src/models.rs` *(add `CameraProfile` enum + `EditSettings.camera_profile`)*<br>`src-tauri/src/raw.rs` *(`rawler` full 14-bit CR3/EOS R50 decode + CR3 ISOBMFF `CMT1`/`CMT2` EXIF & `THMB`/`PRVW` embedded JPEG extraction + C-RAW fallback)*<br>`src-tauri/src/imaging/{mod.rs, exif.rs, cache.rs, color_math.rs, pipeline.rs}` *(`.cr3` support, fast embedded CR3 thumbs, `CameraProfile` color stage)*<br>`src-tauri/src/db/collections.rs` *(add `"cr3"` to Smart Collection `"raw"` matcher)*<br>`src-tauri/tests/backend_integration_tests.rs` *(real-structure synthetic Canon EOS R50 `.CR3` fixture tests)* |
| **Branch B**<br>`feat/s9-cr3-frontend-browser` | **Frontend Dev 1** | `package.json` *(version `0.9.0`)*<br>`src/types/{photo.ts, edits.ts, darkknight.ts}` *(`RAW_FORMATS` incl. `"cr3"`, `isRawFormat()`, `CameraProfile` + `EditSettings.cameraProfile`)*<br>`src/services/demoGallery.ts` *(upgrade `demo-05-atrium-geometry` to Canon EOS R50 `.CR3` `DK_005_Atrium_R50.CR3`, keeping total count = 6!)*<br>`src/services/backend/{types.ts, browserCatalog.ts, browserStudio.ts, tauriClient.ts, index.ts}` *(add `"cr3"` to `"raw"` Smart Collection matcher; add `importLocalFiles(files)` supporting `.cr3` + JPEG/PNG/WebP)*<br>`src/store/{CatalogContext.tsx, catalogLibraryActions.ts}` *(wire `importLocalFiles` for Browser drag-and-drop & file picker)*<br>`src/engine/shaders/colorPass.frag.ts`, `src/engine/webglRenderer.ts`, `src/engine/pipeline/{basic.ts, color.ts, index.ts}` *(wire `cameraProfile` GPU/CPU stage)*<br>`src/components/{LibraryGrid.tsx, Filmstrip.tsx, InspectorPanel.tsx, CompareView.tsx, SurveyView.tsx, TopBar.tsx}` *(`CR3`/`RAW` badges + Library Grid drag-and-drop dropzone + `browser-file-input`)*<br>`src/styles/sprint09-cr3.css` *(new)* |
| **Branch C**<br>`feat/s9-cr3-parser-rawpanel` | **Frontend Dev 2** | **100% new isolated files — zero edits to existing Sprint 1–8 files!**<br>`src/types/cr3Types.ts` *(new — standalone types matching Section 3 verbatim)*<br>`src/engine/cr3Parser.ts` *(new — zero-dep pure-TS Canon CR3 ISOBMFF parser for `ftyp`/`moov`/`uuid`/`CMT1`/`CMT2`/`THMB`/`PRVW` + `buildSyntheticCr3Buffer()` fixture builder)*<br>`src/components/RawInfoBanner.tsx` *(new — RAW & Camera Profile banner/selector panel for Develop)*<br>`src/styles/rawBanner.css` *(new)*<br>`src/engine/__tests__/cr3Parser.test.ts` *(new — Vitest tests with synthetic Canon EOS R50 `.CR3` ISOBMFF binary fixtures)* |

### Post-Merge Integration Wiring (Tiny ~14-Line Step After Merging A + B + C)
1. Import `src/styles/sprint09-cr3.css` and `src/styles/rawBanner.css` in `src/main.tsx`.
2. Connect Branch B's `browserCatalog.ts` `.cr3` file importer to Branch C's `parseCr3Buffer()` from `src/engine/cr3Parser.ts`.
3. Mount `<RawInfoBanner />` at the top of `src/components/DevelopPanel.tsx` (right below Histogram, above Basic panel).

---

## 3. Frozen Shared Data Contract & CR3 ISOBMFF Binary Spec

### 3.1 Extended `EditSettings` & RAW Format Helpers

```ts
export const RAW_FORMATS = [
  "cr3",
  "cr2",
  "dng",
  "nef",
  "arw",
  "raf",
  "orf",
  "rw2",
] as const;

export function isRawFormat(format?: string | null): boolean {
  if (!format) return false;
  return (RAW_FORMATS as readonly string[]).includes(format.toLowerCase());
}

export type CameraProfile =
  | "standard"
  | "portrait"
  | "landscape"
  | "neutral"
  | "monochrome";

// Added to EditSettings (Rust: #[serde(default)] pub camera_profile: CameraProfile):
export interface EditSettings {
  // ...all Sprint 1–8 fields unchanged...
  cameraProfile: CameraProfile; // default "standard"
}

export interface Cr3ParseResult {
  isCr3: boolean;
  width: number;
  height: number;
  exif: ExifData;
  capturedAt: string | null;
  previewJpeg: Uint8Array | null;   // Full/large embedded PRVW JPEG (preferred for Develop)
  thumbnailJpeg: Uint8Array | null; // Embedded THMB JPEG (fast Grid thumb)
}
```

### 3.2 Canonical Canon CR3 ISOBMFF Container Layout (Rust `raw.rs` & TS `cr3Parser.ts`)
Both parsers MUST handle standard Big-Endian ISO Base Media File Format boxes (including 64-bit `size == 1` extended sizes):
1. **`ftyp` box**: Verify major brand is `"crx "` (or compatible brands include `"crx "`).
2. **`moov` → Canon Metadata `uuid` box (`85c0b687-820f-11e0-8111-f4ce462b6a48`)**:
   - Child **`CMT1`** (TIFF IFD0, Little-Endian `II*\0` or Big-Endian `MM\0*`):
     - `0x010F` (`Make`, e.g. `"Canon"`)
     - `0x0110` (`Model`, e.g. `"Canon EOS R50"`)
     - `0x0132` (`DateTime`)
   - Child **`CMT2`** (TIFF ExifIFD):
     - `0x829A` (`ExposureTime` rational → formatted `"1/500"` or `"2s"`)
     - `0x829D` (`FNumber` rational → `aperture`, e.g. `5.6`)
     - `0x8827` (`ISOSpeedRatings` short → `iso`, e.g. `200`)
     - `0x9003` (`DateTimeOriginal` ASCII `"YYYY:MM:DD HH:MM:SS"` → ISO-8601)
     - `0x920A` (`FocalLength` rational → `focalLength`, e.g. `35.0`)
     - `0xA434` (`LensModel` ASCII → `lens`, e.g. `"RF-S18-45mm F4.5-6.3 IS STM"`)
     - `0xA002` / `0xA003` (`PixelXDimension` / `PixelYDimension` for natural RAW width/height)
   - Child **`THMB`**: Embedded JPEG thumbnail (defensively locate JPEG SOI `0xFF 0xD8` through EOI `0xFF 0xD9` inside box payload so all Canon firmware revisions work cleanly).
3. **Top-level Canon Preview `uuid` box (`eaf42b5e-1c98-4b88-b9fb-b7dc406e4d16`)**:
   - Child **`PRVW`**: Embedded large preview JPEG (defensively locate `0xFF 0xD8` .. `0xFF 0xD9` inside payload and parse JPEG SOF0/SOF2 dimensions if `CMT2` lacks `PixelX/YDimension`).

---

## 4. Shared Camera Profile & Rust CR3 Pipeline Math

### 4.1 Rust `rawler` Full-Resolution CR3 Decode (`src-tauri/src/raw.rs`)
1. **Fast Thumbnail Path (`get_photo_thumbnail`)**: Extract `PRVW` or `THMB` embedded JPEG via `extract_cr3_embedded_jpeg(path)` → resize to `<= 400px` → cache on disk (10× faster than full 24MP CRX demosaic during SD card import!).
2. **Full Develop Preview & Export Path (`get_photo_preview`, `export_photo`, `export_batch`)**:
   - Decode full 14-bit sensor buffer via `rawler::decode_file(path)`.
   - Subtract per-channel `blacklevel`, normalize by `whitelevel - blacklevel`, apply camera WB multipliers (`wb_coeffs`, normalized to Green = `1.0`).
   - Perform bilinear/smooth Bayer demosaicing (`cfa` pattern) into linear Camera RGB.
   - Apply Canon camera-to-XYZ/linear-sRGB 3×3 color matrix (`rawimage.xyz_to_cam` inverted / `cam_to_srgb` row-normalized to D65 white) so Canon EOS R50 colors look rich and true-to-camera (not dull raw sensor green!).
   - Encode linear sRGB → sRGB gamma (`c <= 0.0031308 ? 12.92*c : 1.055*c^(1/2.4) - 0.055`).
   - **C-RAW / Future-Firmware Resilience**: If `rawler` returns an unsupported compression error on an exotic C-RAW variant, log a clean warning and seamlessly fall back to the embedded full-res `PRVW` JPEG so the photographer is NEVER locked out of their shot!

### 4.2 Camera Color Profiles (WebGL2 Pass 1, TypeScript & Rust Parity)
Applied right before Stage B Basic adjustments (so user Basic sliders refine cleanly on top of the selected Camera Profile!). **`"standard"` is an exact mathematical identity** (preserving 100% of all 54 existing golden vectors!):

| Profile | Temp Shift | Tint Shift | Contrast | Highlights | Shadows | Vibrance | Saturation |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`standard`** | `0` | `0` | `0` | `0` | `0` | `0` | `0` |
| **`portrait`** | `+5` | `+3` | `-8` | `-6` | `+8` | `+4` | `-6` |
| **`landscape`** | `0` | `0` | `+12` | `-8` | `+6` | `+18` | `+8` |
| **`neutral`** | `0` | `0` | `-18` | `-10` | `+10` | `-4` | `-12` |
| **`monochrome`** | `0` | `0` | `+18` | `0` | `0` | `0` | `-100` |

---

## 5. UI / UX Specification by Branch

### 5.1 Branch B — RAW/CR3 Badges, Demo EOS R50 Sample & Browser File Dropzone
- **CR3 / RAW Badges**: Any photo where `isRawFormat(photo.format)` is `true` renders a crisp amber-neutral darkroom badge (`data-testid="raw-badge-{id}"`, text `"CR3"` / `"DNG"` / etc., subtle `#383226` background + `#d9a441` text so it stands out subtly without biasing color perception!) on Grid cards, Filmstrip tiles, Inspector header, Compare panes, and Survey cards.
- **Canon EOS R50 Demo Photo**: `demo-05-atrium-geometry` upgraded to:
  - `fileName: "DK_005_Atrium_R50.CR3"`, `format: "cr3"`, `width: 1000`, `height: 1000` (or `1200×800`), `fileSize: 28_420_000`
  - `exif`: `{ cameraMake: "Canon", cameraModel: "Canon EOS R50", lens: "RF-S18-45mm F4.5-6.3 IS STM", iso: 200, shutterSpeed: "1/500", aperture: 5.6, focalLength: 35 }`
  - Total Demo Sample Gallery stays at **6 photos** (preserving 100% of Sprint 1–8 count tests) while immediately populating *Unedited RAWs* Smart Collection with `1` real Canon EOS R50 `.CR3` entry!
- **Browser Mode Local `.CR3` & Image Import**:
  - Hidden `<input type="file" multiple accept=".cr3,.CR3,.dng,.cr2,.nef,.arw,.jpg,.jpeg,.png,.webp" data-testid="browser-file-input">` triggered by `btn-import-folder` in Browser mode (in addition to Desktop folder picker when in Tauri!).
  - Dragging files over `library-grid` reveals a clean darkroom drop overlay (`data-testid="dropzone-overlay"`, `"Drop .CR3 / RAW / JPEG / PNG files to import into DarkKnight"`).
  - Dropping or selecting a real `.CR3` file invokes `parseCr3Buffer`, creates the `PhotoRecord` with extracted Canon EXIF & embedded preview JPEG, updates Grid + Filmstrip + Smart Collections, and shows confirmation toast!

### 5.2 Branch C — RAW & Camera Profile Panel (`RawInfoBanner.tsx`)
- Mounted in Develop Right Panel (`data-testid="panel-raw-profile"`):
  - Displays compact source metadata strip: Format pill (`CR3 · RAW` or `JPEG`), Camera Model (`Canon EOS R50`), and Lens (`RF-S18-45mm F4.5-6.3 IS STM`).
  - **Camera Profile** dropdown (`data-testid="select-camera-profile"`):
    - `Camera Standard` (`standard`)
    - `Camera Portrait` (`portrait`)
    - `Camera Landscape` (`landscape`)
    - `Camera Neutral` (`neutral`)
    - `Camera Monochrome` (`monochrome`)
  - Changing the profile updates WebGL2 immediately at 60fps, commits a History entry (`"Profile: Camera Monochrome"`), and resets to `"standard"` on `Reset All`.

---

## 6. Required `data-testid` Hooks (Sprint 9 Additions)

- **Badges & Browser CR3 Import (Branch B)**:
  - `raw-badge-{id}` (on Grid cards / Inspector for RAW photos including `.cr3`)
  - `browser-file-input` (`<input type="file">`)
  - `dropzone-overlay` (shown on drag-over in Library Grid)
- **RAW & Camera Profile Panel (Branch C)**:
  - `panel-raw-profile`, `raw-camera-readout`, `select-camera-profile`

---

## 7. Acceptance Criteria (`AC-9.1` through `AC-9.10`)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-9.1** | **A** | **Rust `rawler` Upgrade & `.CR3` Extension Registration** | `src-tauri/Cargo.toml` uses `rawler` (replacing `rawloader`) at version `0.9.0`; `.cr3` is accepted by `is_supported_extension`, mapped to `format: "cr3"` by `raw_format_for_path`, and matched by the Smart Collection `"raw"` rule in `db/collections.rs`. |
| **AC-9.2** | **A** | **Rust CR3 ISOBMFF EXIF & Fast Embedded Preview** | Rust integration test with a real-structure synthetic Canon EOS R50 `.CR3` ISOBMFF binary fixture (`ftyp crx `, `moov` → `uuid` → `CMT1` + `CMT2` + `THMB`, top-level `uuid` → `PRVW` JPEG) verifies `import_folder` extracts `Canon`, `Canon EOS R50`, `RF-S18-45mm F4.5-6.3 IS STM`, `ISO 200`, `1/500`, `f/5.6`, `35mm`, and `get_photo_thumbnail` extracts the embedded JPEG without crashing. |
| **AC-9.3** | **A** | **Rust CR3 Non-Destructive Edit, `CameraProfile` & Export** | Rust integration tests verify legacy Sprint 1–8 `EditSettings` JSON deserializes with `cameraProfile == "standard"`, `cameraProfile == "monochrome"` exports grayscale (`R == G == B`), and exporting an edited `.CR3` writes a valid full-resolution JPEG/PNG while the original `.CR3` file's SHA-256 hash remains 100% immutable. |
| **AC-9.4** | **B** | **Canon EOS R50 `.CR3` Demo Photo & Smart Collection** | On launch, Demo Sample Gallery retains 6 photos including `DK_005_Atrium_R50.CR3` (`format: "cr3"`, `Canon EOS R50`, `RF-S18-45mm F4.5-6.3 IS STM`), displays `raw-badge-demo-05-atrium-geometry` (`CR3`), and automatically appears inside the built-in **Unedited RAWs** Smart Collection (`count >= 1`). |
| **AC-9.5** | **B + C** | **Browser Real `.CR3` File Import via `browser-file-input`** | Uploading a real-structure synthetic Canon EOS R50 `.CR3` binary file via `browser-file-input` parses the ISOBMFF container cleanly in Browser mode, imports the new `.CR3` card into Library Grid with `CR3` badge, populates exact Canon EOS R50 EXIF in Inspector, renders its embedded preview in Develop WebGL2 canvas, and persists across `page.reload()`. |
| **AC-9.6** | **B** | **Library Drag-and-Drop Overlay** | Dragging files over `library-grid` displays `dropzone-overlay`; dropping a valid `.CR3` or JPEG/PNG file imports it cleanly into the catalog and dismisses the overlay. |
| **AC-9.7** | **C** | **Pure-TS CR3 ISOBMFF Parser Unit Suite** | `src/engine/__tests__/cr3Parser.test.ts` passes 100%, verifying `parseCr3Buffer` on both Little-Endian (`II`) and Big-Endian (`MM`) Canon EOS R50 `.CR3` fixtures: extracts `Make`, `Model`, `LensModel`, `ISO`, `ExposureTime`, `FNumber`, `FocalLength`, `DateTimeOriginal`, `PRVW` JPEG, and `THMB` JPEG, and rejects non-CR3/corrupt buffers cleanly without throwing. |
| **AC-9.8** | **C + B** | **RAW & Camera Profile Panel (`select-camera-profile`)** | In Develop, `panel-raw-profile` displays `raw-camera-readout` (`Canon EOS R50`) and `select-camera-profile`. Switching from `standard` to `monochrome` immediately renders grayscale on `develop-canvas` (`maxChannelDiff <= 2`), logs a History step (undoable via `Ctrl+Z`), switching to `landscape` visibly increases saturation/contrast, and `Reset All` restores `standard`. |
| **AC-9.9** | **All** | **CR3 Develop, XMP & Export End-to-End** | Selecting the Canon EOS R50 `.CR3` photo in Develop, applying `Camera Portrait` + Basic/Mask edits, exporting XMP sidecar, and exporting JPEG/PNG completes cleanly with zero console errors while keeping the source record non-destructive. |
| **AC-9.10** | **All** | **End-to-End Integration & Zero Regressions** | After merging Branches A + B + C: `tsc --noEmit` (0 errors), 100% Vitest tests green (including `cr3Parser.test.ts` & 54-vector `parity.test.ts`), Vite production build green, and full Playwright E2E suite across Sprint 1–9 + S4.5/S6.5/S8.5 passes with 0 console errors and 0 page errors. |
