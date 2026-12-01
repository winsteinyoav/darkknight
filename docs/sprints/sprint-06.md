# Sprint 06 Specification — Pro Studio Organization & Finishing (Survey View, Keywords, Smart Collections, XMP Sidecars, Lens Corrections & Watermarking)

**Sprint Status:** Spec Ready — Pipelined 3-Branch Execution  
**Depends On:** Sprint 01–05 + Stabilization Sprint S4.5 (`v0.5.0`) on `main`  
**Execution Model:** **3 Parallel Git Branches (Zero Merge Conflicts)** -> Merge Integration -> QA Automation  
**QA Verification:** Rust unit/integration tests + Frontend Vitest/TSC + Playwright E2E against `AC-6.1` through `AC-6.10` *(plus full Sprint 1–5 & S4.5 regression suite)*

---

## 1. Sprint Goal & Photographer Value

Sprint 6 completes the **pro commercial studio lifecycle**—from narrowing down finalists across a 100-shot burst, to semantic tagging and rule-based dynamic albums, to industry-standard `.xmp` sidecar interoperability, optical lens corrections, and branded watermarked client delivery:

1. **Survey View (`N`)**: Lay 2–12 finalist photos cleanly side-by-side on a distraction-free `#1a1a1a` stage and click **`×`** (or press `X`) to dismiss runners-up one by one until the winning hero frame stands alone.
2. **Keywording & Tag Filtering**: Tag photos rapidly with autocomplete keyword pills (`portrait`, `golden-hour`, `client-a`), click any keyword in the sidebar or inspector to filter your library instantly, and store keywords relationally in SQLite.
3. **Smart Collections**: Create live rule-based dynamic albums (e.g., *"5-Star Picks"*, *"Edited Keepers"*, *"Unedited RAWs"*, or custom multi-rule queries matching Rating, Flag, Color Label, Format, Keyword, Camera, or Edited state) that update automatically as you cull and develop.
4. **Non-Destructive XMP Sidecar Interop**: Export and import standard `.xmp` sidecar XML files containing Rating, Color Label, Keywords (`dc:subject`), and Develop `EditSettings`—so photographers' work is never trapped in a proprietary database.
5. **Optical Lens Corrections**: Fix barrel/pincushion **Distortion**, radial **Chromatic Aberration**, purple/magenta **Defringe**, and optical pre-crop **Lens Vignette** in real time on WebGL2 and identically in Rust exports.
6. **Branded Export Watermarking**: Stamp customizable text watermarks (custom text, opacity `10–100%`, font size, and interactive **3×3 9-grid** anchor placement with live preview) onto single or batch exports—never touching original files.

---

## 2. Three-Branch Parallel Ownership Map (Zero Merge Conflicts)

| Branch | Owner | Strictly Owned Files (Zero Overlap Across A/B/C) |
| :--- | :--- | :--- |
| **Branch A**<br>`feat/s6-studio-rust` | **Rust Dev** | `src-tauri/src/models.rs` *(adds `PhotoRecord.keywords`, `KeywordRecord`, `SmartCollectionRule`, `SmartCollectionRecord`, `CreateSmartCollectionInput`, `XmpSidecarResult`, `ExportWatermark`, `WatermarkPosition`, and 4 Lens fields on `EditSettings`)*<br>`src-tauri/src/migrations.rs` *(`v3` migration: `keywords`, `photo_keywords`, `smart_collections` + 3 starter Smart Collections)*<br>`src-tauri/src/db.rs` *(Keyword CRUD, Smart Collection CRUD + dynamic rule evaluation, `ListPhotosFilter` keyword/smartCollectionId)*<br>`src-tauri/src/xmp.rs` *(new — pure-Rust `.xmp` sidecar serializer & parser)*<br>`src-tauri/src/imaging/watermark.rs` *(new — pure-Rust antialiased bitmap text watermark renderer)*<br>`src-tauri/src/imaging/{mod,geometry,pipeline,export}.rs` *(Lens Distortion/CA/Defringe/Lens Vignette + Watermark stamping)*<br>`src-tauri/src/commands.rs`, `src-tauri/src/lib.rs`<br>`src-tauri/tests/backend_integration_tests.rs` |
| **Branch B**<br>`feat/s6-survey-keywords-ui` | **Frontend Dev 1** | `src/types/darkknight.ts` *(adds all Sprint 6 types & 4 Lens fields on `EditSettings` verbatim per Section 3)*<br>`src/services/backend.ts` *(wires all 8 new commands in Tauri & Browser fallback, including pure-TS Smart Collection rule engine & XMP XML serializer/parser)*<br>`src/store/catalogStore.ts`, `src/store/uiStore.ts` *(keywords, smartCollections, surveyPhotoIds, dismissFromSurvey, XMP actions)*<br>`src/components/SurveyView.tsx` *(new)*<br>`src/components/KeywordPanel.tsx` *(new)*<br>`src/components/SmartCollectionModal.tsx` *(new)*<br>`src/components/LeftPanel.tsx`, `src/components/FilterBar.tsx`, `src/components/InspectorPanel.tsx`<br>`src/components/KeyboardShortcuts.ts`<br>`src/styles/surveyKeywords.css` *(new)* |
| **Branch C**<br>`feat/s6-lens-watermark-ui` | **Frontend Dev 2** | **100% new isolated files — zero edits to existing Sprint 1–5 files!**<br>`src/types/lensWatermark.ts` *(new — standalone types matching Section 3 verbatim)*<br>`src/engine/lensWatermarkMath.ts` *(new — pure TS Lens Distortion, CA, Defringe, Lens Vignette math + GLSL snippet + Canvas2D `drawWatermarkOverlay`)*<br>`src/components/LensCorrectionsPanel.tsx` *(new — collapsible Develop Lens Corrections panel)*<br>`src/components/ExportWatermarkControls.tsx` *(new — reusable Export Watermark section with 9-grid position picker & live preview)*<br>`src/styles/lensWatermark.css` *(new)*<br>`src/engine/__tests__/lensWatermarkMath.test.ts` *(new — Vitest unit tests)* |

### Post-Merge Integration Wiring (Small ~25-Line Step After Merging A + B + C)
1. Mount `<SurveyView />` (`libraryView === "survey"`) and `<SmartCollectionModal />` in `src/App.tsx`; import `surveyKeywords.css` & `lensWatermark.css` in `src/main.tsx`.
2. Mount `<LensCorrectionsPanel />` inside `src/components/DevelopPanel.tsx` and wire the 4 Lens uniforms into `src/engine/shaders/*`, `src/engine/webglRenderer.ts`, and `src/engine/pipeline/*`.
3. Mount `<ExportWatermarkControls />` inside `src/components/BatchExportModal.tsx` and call `drawWatermarkOverlay` inside `renderEditedBlob` when `options.watermark?.enabled` is true.
4. Add `N` (Survey View) to `ShortcutsModal.tsx`.

---

## 3. Frozen Shared Data Model & IPC Contract (Sprint 6 Additions)

> **Contract Rule:** All Rust structs derive `#[derive(Debug, Clone, Serialize, Deserialize)]` with `#[serde(rename_all = "camelCase")]`. All new fields on `PhotoRecord`, `EditSettings`, `ExportOptions`, and `BatchExportOptions` MUST use `#[serde(default)]` for full backward compatibility.

### 3.1 Extended `PhotoRecord`, `EditSettings` & Export Watermark Types

```ts
// Added to PhotoRecord (default []):
export interface PhotoRecord {
  // ...all Sprint 1–4 fields unchanged...
  keywords: string[];              // Lowercase-normalized or display tags, default []
}

// Added to EditSettings (all #[serde(default)] = 0.0):
export interface EditSettings {
  // ...all Sprint 1–5 fields unchanged...
  lensDistortion: number;          // -100..100, default 0 (negative = barrel fix/pincushion, positive = barrel)
  lensChromaticAberration: number; // -100..100, default 0 (radial R/B channel alignment)
  lensDefringe: number;            // 0..100, default 0 (purple/magenta high-contrast edge suppression)
  lensVignette: number;            // -100..100, default 0 (pre-crop optical corner falloff compensation)
}

export type WatermarkPosition =
  | "top-left"
  | "top-center"
  | "top-right"
  | "middle-left"
  | "center"
  | "middle-right"
  | "bottom-left"
  | "bottom-center"
  | "bottom-right";

export interface ExportWatermark {
  enabled: boolean;            // default false
  text: string;                // e.g. "© DarkKnight Studio"
  opacity: number;             // 10..100, default 65
  position: WatermarkPosition; // default "bottom-right"
  fontSize: number;            // 12..96 (scaled relative to 1920px long edge), default 28
}

// Added as optional #[serde(default)] field on BOTH ExportOptions and BatchExportOptions:
// watermark?: ExportWatermark | null;

export type LibraryView = "grid" | "loupe" | "compare" | "survey";

// Extended ListPhotosFilter:
// keyword?: string | null;
// smartCollectionId?: string | null;
```

### 3.2 Keywords, Smart Collections & XMP Types

```ts
export interface KeywordRecord {
  id: string;
  name: string;
  photoCount: number;
}

export type SmartRuleField =
  | "rating"
  | "flag"
  | "colorLabel"
  | "format"
  | "hasEdits"
  | "keyword"
  | "cameraModel"
  | "fileName";

export type SmartRuleOp = "eq" | "neq" | "gte" | "lte" | "contains";

export interface SmartCollectionRule {
  field: SmartRuleField;
  op: SmartRuleOp;
  value: string; // String-encoded value (e.g. "4", "pick", "true", "dng", "portrait")
}

export interface SmartCollectionRecord {
  id: string;
  name: string;
  matchMode: "all" | "any";
  rules: SmartCollectionRule[];
  isBuiltin: boolean;
  photoCount: number;
  createdAt: string;
}

export interface CreateSmartCollectionInput {
  name: string;
  matchMode: "all" | "any";
  rules: SmartCollectionRule[];
}

export interface XmpSidecarResult {
  photoId: string;
  xmpPath: string; // "<source_stem>.xmp" on desktop, or "<fileName>.xmp" in browser
  xml: string;     // Standards-aligned XMP XML packet
}
```

### 3.3 Starter Built-In Smart Collections (Seeded Idempotently in Both Rust v3 Migration & Browser Fallback)
1. `smart-5-star-picks` — **5-Star Picks** (`matchMode: "all"`, rules: `[{ field: "rating", op: "gte", value: "5" }, { field: "flag", op: "eq", value: "pick" }]`)
2. `smart-edited-keepers` — **Edited Keepers** (`matchMode: "all"`, rules: `[{ field: "hasEdits", op: "eq", value: "true" }, { field: "flag", op: "neq", value: "reject" }]`)
3. `smart-unedited-raws` — **Unedited RAWs** (`matchMode: "all"`, rules: `[{ field: "hasEdits", op: "eq", value: "false" }, { field: "format", op: "contains", value: "dng" }]` — or match any RAW format when `op: "eq", value: "raw"` checks `.dng/.cr2/.nef/.arw/.raf/.orf/.rw2`! Specifically: support `field: "format", op: "eq", value: "raw"` matching any RAW extension so the rule works across Canon/Nikon/Sony/DNG!)

### 3.4 New Tauri IPC Commands (Commands #23 – #30)

All 8 new commands MUST be registered in `src-tauri/src/lib.rs`, use `spawn_blocking`, and return `Result<T, String>`.

| # | Command Name | Rust Parameters | JS `invoke` Payload Keys | Return Type (`T`) | Behavior |
| :- | :--- | :--- | :--- | :--- | :--- |
| 23 | `list_keywords` | *(none)* | `{}` | `KeywordRecord[]` | Lists all catalog keywords with `photoCount`, ordered by `photoCount DESC, name ASC`. |
| 24 | `add_keywords` | `photo_id: String, keywords: Vec<String>` | `{ photoId: string, keywords: string[] }` | `PhotoRecord` | Trims/normalizes non-empty tags, upserts into `keywords`, links in `photo_keywords` (`INSERT OR IGNORE`), returns updated `PhotoRecord`. |
| 25 | `remove_keyword` | `photo_id: String, keyword: String` | `{ photoId: string, keyword: string }` | `PhotoRecord` | Detaches `keyword` from `photo_id` (case-insensitive), prunes orphaned keyword row if unused, returns updated `PhotoRecord`. |
| 26 | `list_smart_collections` | *(none)* | `{}` | `SmartCollectionRecord[]` | Returns all Smart Collections with freshly computed `photoCount`. |
| 27 | `create_smart_collection` | `input: CreateSmartCollectionInput` | `{ input: CreateSmartCollectionInput }` | `SmartCollectionRecord` | Validates non-empty `name` and `rules.len() >= 1`, inserts `is_builtin = 0`, returns `SmartCollectionRecord` with live `photoCount`. |
| 28 | `delete_smart_collection` | `smart_collection_id: String` | `{ smartCollectionId: string }` | `bool` | Rejects built-in deletion (`Err("Cannot delete built-in smart collection")`); deletes user smart collection and returns `true`. |
| 29 | `export_xmp_sidecar` | `photo_id: String` | `{ photoId: string }` | `XmpSidecarResult` | Generates valid RDF/XMP XML (`xmp:Rating`, `xmp:Label`, `dc:subject` keyword bag, `crs:*` Basic tags + `dk:EditSettingsJson` full lossless DarkKnight JSON block), writes atomically to `<stem>.xmp` on disk (in Browser mode triggers/returns XML string), returns `XmpSidecarResult`. |
| 30 | `import_xmp_sidecar` | `photo_id: String, xmp_xml: Option<String>` | `{ photoId: string, xmpXml?: string \| null }` | `PhotoRecord` | Reads `<stem>.xmp` from disk (or uses `xmpXml` if provided), parses Rating, Color Label, Keywords, and EditSettings (`dk:EditSettingsJson` with fallback to `crs:*`), persists non-destructively into SQLite, returns updated `PhotoRecord`. |

---

## 4. Shared Optical Math & Watermark Parity (WebGL2, TypeScript & Rust)

### 4.1 Optical Lens Corrections (Applied in Pre-Crop Geometry/Color Pass 1)
1. **Radial Lens Distortion (`lensDistortion ∈ [-100, 100]`, skip if `0`)**:
   - In normalized centered lens coordinates `p = (uv - 0.5) * 2.0`, `r2 = dot(p, p)`:
   - `k = (lensDistortion / 100.0) * 0.25`
   - Auto-scale compensation so corners never reveal black border when `k < 0`: `scale = k < 0 ? 1.0 / (1.0 + k * 2.0) : 1.0`
   - `pWarped = p * (1.0 + k * r2) * scale` -> `uvWarped = pWarped * 0.5 + 0.5` (clamped `[0, 1]`).
2. **Radial Chromatic Aberration (`lensChromaticAberration ∈ [-100, 100]`, skip if `0`)**:
   - `ca = (lensChromaticAberration / 100.0) * 0.006`
   - Sample Red at `uvR = (uvWarped - 0.5) * (1.0 + ca) + 0.5`, Green at `uvWarped`, Blue at `uvB = (uvWarped - 0.5) * (1.0 - ca) + 0.5`.
3. **Optical Lens Vignette (`lensVignette ∈ [-100, 100]`, skip if `0`)**:
   - Computed in **pre-crop** lens radius `r2 = dot((uv - 0.5) * 2.0, (uv - 0.5) * 2.0)`:
   - `gain = max(0.1, 1.0 + (lensVignette / 100.0) * 0.65 * clamp(r2 * 0.5, 0.0, 1.0))`
   - `rgb = clamp(rgb * gain, 0.0, 1.0)` *(positive values brighten dark lens corners; negative values darken them)*.
4. **Purple/Magenta Defringe (`lensDefringe ∈ [0, 100]`, skip if `0`)**:
   - Detect magenta/purple fringing where both Red & Blue exceed Green (`fringe = clamp(min(r, b) - g, 0.0, 1.0)`).
   - Pull saturated magenta/purple fringe pixels gently toward luminance:
     `lum = 0.2126*r + 0.7152*g + 0.0722*b`
     `desatAmt = clamp(fringe * 3.5 * (lensDefringe / 100.0), 0.0, 1.0)`
     `rgb = mix(rgb, vec3(lum), desatAmt)`.

### 4.2 Export Watermark Stamping (`imaging/watermark.rs` & `lensWatermarkMath.ts`)
- Applied as the final post-crop/post-resize step ONLY during export (`export_photo` / `export_batch`) when `watermark.enabled === true && watermark.text.trim().length > 0`.
- Margin inset: `margin = max(12, round(min(width, height) * 0.035))`.
- Effective font size scaled proportionally to output resolution: `scaledFontPx = max(10, round(watermark.fontSize * (max(width, height) / 1920.0)))`.
- Anchor aligns cleanly to the 9-grid (`left`/`center`/`right` × `top`/`middle`/`bottom`), drawn in `#ffffff` with subtle 1px dark drop shadow (`rgba(0,0,0,0.45)`) multiplied by `watermark.opacity / 100.0` so the watermark stays legible over both bright skies and dark shadows!

---

## 5. UI / UX Specification by Branch

### 5.1 Branch B — Survey View (`N`), Keywording & Smart Collections
- **Survey View (`SurveyView.tsx`, `N` key or `btn-view-survey` in FilterBar)**:
  - Displays selected candidates (or up to 6 visible photos if <= 1 selected) in an automatic responsive borderless grid on `#1a1a1a` (`data-testid="library-survey"`).
  - Each tile (`data-testid="survey-card-{id}"`) shows crisp edited preview, filename, star rating, Pick/Reject indicator, and a top-right **`×` Dismiss** button (`data-testid="btn-survey-dismiss-{id}"`) that removes the photo from the Survey candidate set without deleting or rejecting it from the catalog!
  - Top bar shows `"Survey: N finalists"` (`data-testid="survey-count"`) + `"Open Winner in Develop"` button when narrowed down to 1 photo.
- **Keywording Panel (`KeywordPanel.tsx`, `data-testid="panel-keywords"`)** inside Library Inspector:
  - Displays current photo's keyword pills (`data-testid="keyword-pill-{tag}"`) with click-to-filter and `×` remove (`data-testid="btn-remove-keyword-{tag}"`).
  - Input box (`data-testid="keyword-input"`, placeholder `"Add keywords (comma or Enter)..."`) with live autocomplete dropdown (`data-testid="keyword-suggestion-{tag}"`).
  - Compact XMP Interop row below keywords: **`Export XMP`** (`data-testid="btn-export-xmp"`) and **`Import XMP`** (`data-testid="btn-import-xmp"`, triggers file picker or paste/re-import in Browser mode, showing toast confirmation).
- **Smart Collections & Keywords Sidebar (`LeftPanel.tsx`)**:
  - **Smart Collections** section (`data-testid="panel-smart-collections"`): lists the 3 built-ins + user smart collections (`data-testid="smart-collection-item-{id}"`) with live counts, `+` button (`data-testid="btn-create-smart-collection"`) opening `smart-collection-modal`, and delete icon on user smart collections (`data-testid="btn-delete-smart-collection-{id}"`).
  - **Keywords** tag section (`data-testid="panel-sidebar-keywords"`): clickable keyword chips with counts to filter Library immediately.

### 5.2 Branch C — Lens Corrections Panel & Export Watermark Controls
- **Lens Corrections Panel (`LensCorrectionsPanel.tsx`, `data-testid="panel-lens-corrections"`)**:
  - Collapsible Develop accordion with 4 sliders: `Distortion` (`lensDistortion`), `Chromatic Aberration` (`lensChromaticAberration`), `Defringe` (`lensDefringe`), `Lens Vignette` (`lensVignette`) + double-click reset + `Reset Lens` (`btn-reset-lens`).
- **Export Watermark Controls (`ExportWatermarkControls.tsx`, `data-testid="export-watermark-section"`)**:
  - Checkbox `Include Text Watermark` (`data-testid="export-watermark-toggle"`).
  - When enabled: Text input (`data-testid="export-watermark-text"`), Opacity slider (`data-testid="export-watermark-opacity"`, `10–100%`), Font Size slider (`data-testid="export-watermark-fontsize"`, `12–96px`), interactive **3×3 9-Grid Position Picker** (`data-testid="watermark-pos-{position}"`), and a compact darkroom **Live Watermark Preview Box** (`data-testid="watermark-preview-box"`) showing exact position & opacity.

---

## 6. Keyboard Shortcuts (Sprint 6 Additions)

| Key | Scope | Action |
| :--- | :--- | :--- |
| `N` | Global (Library / Develop) | Switch to **Library -> Survey View** |

---

## 7. Required `data-testid` Hooks (Sprint 6 Additions)

- **Survey, Keywords, Smart Collections & XMP (Branch B)**:
  - `btn-view-survey`, `library-survey`, `survey-count`, `survey-card-{id}`, `btn-survey-dismiss-{id}`
  - `panel-keywords`, `keyword-input`, `keyword-pill-{tag}`, `btn-remove-keyword-{tag}`, `keyword-suggestion-{tag}`, `panel-sidebar-keywords`, `sidebar-keyword-{tag}`
  - `panel-smart-collections`, `btn-create-smart-collection`, `smart-collection-item-{id}`, `btn-delete-smart-collection-{id}`, `smart-collection-modal`, `smart-name-input`, `smart-match-mode`, `smart-rule-field-0`, `smart-rule-op-0`, `smart-rule-value-0`, `btn-add-smart-rule`, `btn-save-smart-collection`
  - `btn-export-xmp`, `btn-import-xmp`
- **Lens Corrections & Export Watermark (Branch C)**:
  - `panel-lens-corrections`, `btn-reset-lens`
  - For `key` ∈ `{lensDistortion, lensChromaticAberration, lensDefringe, lensVignette}`: `slider-${key}`, `slider-value-${key}`, `slider-label-${key}`
  - `export-watermark-section`, `export-watermark-toggle`, `export-watermark-text`, `export-watermark-opacity`, `export-watermark-fontsize`, `watermark-pos-{position}`, `watermark-preview-box`

---

## 8. Acceptance Criteria (AC-6.1 through AC-6.10)

| ID | Branch | Category | Acceptance Criterion |
| :--- | :---: | :--- | :--- |
| **AC-6.1** | **A** | **Rust Keywords & Smart Collections SQLite (`v3`)** | Rust integration tests verify `migrations.rs` upgrades `v2 -> v3` cleanly, supports `add_keywords` / `list_keywords` / `remove_keyword` / `list_photos(keyword)`, seeds the 3 built-in Smart Collections, evaluates custom multi-rule `all`/`any` Smart Collections accurately, and rejects deleting built-in Smart Collections. |
| **AC-6.2** | **A** | **Rust XMP Sidecar Round-Trip** | Rust integration tests verify `export_xmp_sidecar` writes a valid `.xmp` sidecar containing Rating, Label, Keywords, and EditSettings without modifying the source image, and `import_xmp_sidecar` restores those exact values onto a reset photo cleanly. |
| **AC-6.3** | **A** | **Rust Lens Corrections & Watermark Export** | Rust integration tests verify `export_photo`: (a) `lensVignette = +100` brightens corner pixels relative to baseline; (b) `lensDefringe = 100` reduces magenta `(220, 40, 220)` fringe saturation; (c) enabling `ExportWatermark` stamps visible bright pixels into the selected corner (`bottom-right` vs `top-left`) while leaving the opposite corner unchanged and source file immutable. |
| **AC-6.4** | **B** | **Survey View (`N`) & Finalist Elimination** | Selecting 3 photos and pressing `N` (or clicking `btn-view-survey`) opens `library-survey` showing 3 `survey-card-*` tiles (`survey-count` = 3). Clicking `btn-survey-dismiss-{id}` on 2 cards narrows Survey down to the 1 winning photo without deleting dismissed photos from the catalog. |
| **AC-6.5** | **B** | **Keywording, Autocomplete & Tag Filtering** | Typing `"portrait, studio"` + Enter into `keyword-input` attaches `keyword-pill-portrait` and `keyword-pill-studio`, persists across `page.reload()`, shows autocomplete suggestions on a second photo, filters Library Grid to tagged photos when clicking `sidebar-keyword-portrait`, and removes cleanly via `btn-remove-keyword-studio`. |
| **AC-6.6** | **B** | **Smart Collections Builder & Dynamic Filtering** | `panel-smart-collections` lists the 3 starter Smart Collections with accurate live counts. Creating a custom Smart Collection (e.g., `"4+ Star Blue"` matching `rating >= 4` AND `colorLabel == blue`) via `smart-collection-modal` persists across reload and dynamically updates its count and Grid filter as photos are rated/labeled. |
| **AC-6.7** | **B** | **XMP Sidecar UI Export / Import** | Clicking `btn-export-xmp` generates a valid XMP sidecar for an edited/rated/tagged photo (confirming via toast); after resetting edits & clearing rating, importing that XMP XML restores the photo's edits, rating, and keywords cleanly. |
| **AC-6.8** | **C** | **Optical Lens Corrections Panel (WebGL2)** | Expanding `panel-lens-corrections` renders all 4 sliders (`lensDistortion`, `lensChromaticAberration`, `lensDefringe`, `lensVignette`). Adjusting `slider-lensVignette` (`+100`) brightens corners of `develop-canvas`; adjusting `slider-lensDistortion` (`+80`) and `slider-lensDefringe` (`100`) measurably alters canvas pixels (also verified in `lensWatermarkMath.test.ts`); `btn-reset-lens` zeroes all 4 sliders. |
| **AC-6.9** | **C** | **Export Watermark Controls & 9-Grid Placement** | Inside `export-modal`, enabling `export-watermark-toggle`, entering `"© Studio Test"`, adjusting `export-watermark-opacity`, and clicking `watermark-pos-top-left` updates `watermark-preview-box` and completes export cleanly with `export-toast` (and unit tests verify pixel stamping at all 9 anchor positions). |
| **AC-6.10** | **All** | **End-to-End Integration & Zero Regressions** | After merging Branches A + B + C: `tsc --noEmit` (0 errors), all Vitest tests (including `lensWatermarkMath.test.ts`), Vite production build, and Playwright E2E tests across Sprint 1–6 + S4.5 all pass with 0 console errors and 0 page errors. |
