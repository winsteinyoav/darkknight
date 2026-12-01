# DarkKnight Headless Rust Photo & Catalog SDK (`darkknight_lib::sdk`)

Automate RAW ingestion, technical quality culling, perceptual burst deduplication, non-destructive Develop grading, and wide-gamut archival export directly from Rust — with **zero GUI, WebView2, or Tauri dependencies**.

Because `darkknight_lib::sdk` reads and writes the exact same SQLite catalog, `EditSettings` schema, and `rayon`-parallel imaging engine used by the DarkKnight desktop application, anything your script picks, rejects, rates, stacks, or edits appears immediately the moment you open DarkKnight Desktop.

---

## 1. Adding DarkKnight as a Headless Dependency

Add `darkknight` to your `Cargo.toml` with **`default-features = false`**:

```toml
[dependencies]
darkknight = { git = "https://github.com/winsteinyoav/darkknight", default-features = false }
```

> **Crate name note:** The Cargo package is `darkknight` and the Rust library target is `darkknight_lib`, so import items via `use darkknight_lib::sdk::*;`.

### What `default-features = false` Compiles (and What It Excludes)

DarkKnight gates its desktop GUI stack behind `default = ["desktop"]` (`desktop = ["dep:tauri", "dep:tauri-plugin-dialog"]`):

| Included with `default-features = false` | Excluded (Zero Overhead) |
| --- | --- |
| Native RAW decoding (`.CR3`, `.CR2`, `.DNG`, `.NEF`, `.ARW`, `.RAF`, `.ORF`, `.RW2`, JPEG, PNG, WebP, 16-bit TIFF) | Tauri v2 runtime & IPC macros |
| Full 8-bit & 16-bit HDR non-destructive Develop pipeline (`rayon`-parallel) | WebView2 / WebKitGTK / WKWebView |
| Image quality & verdict metrics (`FocusVerdict`, `ExposureVerdict`, native-patch micro-focus, bokeh/motion blur, clipping, noise, scene class, histograms) | `tauri-plugin-dialog` & OS windowing crates |
| Bounded-Diameter Complete-Linkage perceptual duplicate & burst clustering (`64-bit dHash` + spatial `(Cb, Cr)` chroma veto + low-entropy guard) | Frontend bundler / Node.js toolchain |
| Embedded SQLite catalog (`rusqlite` bundled), XMP sidecar export, parallel batch export, ICC v2.1 & EXIF/IPTC codecs | Any network or telemetry runtime |

### Desktop Catalog Interoperability

- **Same SQLite database:** `Catalog::open_default()` targets DarkKnight's standard desktop catalog and preview cache directory.
- **Same non-destructive edits:** All mutations stay staged in memory on the `Catalog` handle until you explicitly call `catalog.commit()`, which persists picks, rejects, ratings, color labels, keywords, stacks, and Develop settings atomically to SQLite.
- **Zero-friction handoff:** Run your Rust culling script right after copying an SD card, then launch DarkKnight Desktop to review only the surviving picks with your baseline lens profile, auto-tone, and high-ISO denoise already applied.

---

## 2. Quick Mental Model

```text
Catalog::open_default() / open(db, cache) / from_folder(dir)
   └─▶ precompute_metrics()           // single-decode parallel RAW/preview metrics + PerceptualFingerprint
   └─▶ photos_mut() / picked_mut()    // inspect metrics, verdicts & EXIF, cull, rate, edit non-destructively
   └─▶ similar_photo_iteration(cfg)   // zero-redecode cached clustering, pick best_overall(), keep_only_safe()
   └─▶ cull_summary() / dry_run_summary() // inspect CullSummary & DryRunReport before writing anything
   └─▶ commit()                       // atomic SQLite write (instantly visible in DarkKnight Desktop)
   └─▶ export_xmp_sidecars() / export_picked() / export_photos() / photo.export(ExportConfig)
```

> **Real-Photo Calibration & Benchmarking:** Measure real-world culling Precision, Catastrophic False-Cull Rate (`CFCR`), burst accuracy, and Auto Mode quality on your own photo library with our [Real-Photo SDK Evaluation & Calibration Guide](./SDK_EVAL_BENCHMARK.md).

---

## 3. Complete API Reference (`v0.31.0`–`v0.43.0`)

All primary SDK types and Lensfun helpers are re-exported from `darkknight_lib::sdk`:

```rust
use darkknight_lib::sdk::{
    detect_auto_straighten_angle, fuse_exposure_bracket, lensfun_profile_count, parse_lensfun_xml,
    total_builtin_lens_profile_count, AutoStraightenResult, AutoStyle, BatchExportConfig,
    BracketConfig, BracketFrame, Catalog, ColorLabel, CullSummary, ExportConfig, ExportFormat,
    ExposureBracketGroup, ExposureFusionConfig, ExposureVerdict, FocusVerdict,
    PerceptualFingerprint, Photo, RankedPhoto, ResolvedLensCorrection, SceneClass,
    SimilarGroupKind, SimilarPhotoGroup, SimilarityConfig,
};
```

### 3.1 `Catalog`

| Method | Signature / Notes | Description |
| --- | --- | --- |
| `Catalog::open` | `open(db_path, cache_dir) -> Result<Catalog, String>` | Open (or initialize) a specific SQLite catalog file and disk cache directory. |
| `Catalog::open_default` | `open_default() -> Result<Catalog, String>` | Open the default DarkKnight desktop SQLite catalog and cache directory. |
| `Catalog::from_folder` | `from_folder(path) -> Result<Catalog, String>` | Open or create a folder-scoped catalog under `<folder>/.darkknight/` and immediately import all supported photos from `path`. |
| `import_folder` | `import_folder(&mut self, path) -> Result<ImportFolderResult, String>` | Recursively scan and ingest RAW/raster photos from `path` into the catalog (skipping already-imported paths). |
| `precompute_metrics` | `precompute_metrics(&mut self) -> usize` | Single-decode parallel warming (`rayon`) of focus/exposure verdicts, sharpness, clipping, noise, scene class, histogram, and full `PerceptualFingerprint` across all active photos. |
| `cull_summary` | `cull_summary(&self) -> CullSummary` | Snapshot of current `total`, `active`, `picked`, `rejected`, `unflagged`, `edited`, `removed`, and `rated_counts: [usize; 6]` (0–5★) with `Display` formatting. |
| `photos` / `photos_mut` | `photos(&self) -> &[Photo]` / `photos_mut(&mut self) -> &mut [Photo]` | Iterate or mutate every active photo in the catalog. |
| `picked` / `picked_mut` | `picked(&self)` / `picked_mut(&mut self)` | Iterator over active photos currently flagged `Pick`. |
| `rejected` | `rejected(&self)` | Iterator over active photos currently flagged `Reject`. |
| `unflagged_mut` | `unflagged_mut(&mut self)` | Mutable iterator over active photos with flag `None` (ideal for multi-pass culling). |
| `by_id` / `by_id_mut` | `by_id(&self, id: &str) -> Option<&Photo>` / `by_id_mut(&mut self, id: &str) -> Option<&mut Photo>` | Look up a single photo by its catalog UUID. |
| `filter_by_lens` | `filter_by_lens(&self, query: &str) -> Vec<&Photo>` | Case-insensitive substring filter over active photos' EXIF `lens_model()`. |
| `filter_by_camera` | `filter_by_camera(&self, query: &str) -> Vec<&Photo>` | Case-insensitive substring filter over active photos' EXIF `camera_make()` / `camera_model()`. |
| `filter_by_iso_range` | `filter_by_iso_range(&self, min_iso: u32, max_iso: u32) -> Vec<&Photo>` | Inclusive EXIF ISO sensitivity range filter across active photos (`min_iso..=max_iso`). |
| `apply_auto_lens_profiles` | `apply_auto_lens_profiles(&mut self) -> usize` | Batch-match and apply curated + worldwide Lensfun optical profiles (`1,493` total profiles) across all active photos, returning the matched count. |
| `similar_photo_iteration` | `similar_photo_iteration(&mut self, cfg: SimilarityConfig) -> Result<Vec<SimilarPhotoGroup<'_>>, String>` | Reuses cached `PerceptualFingerprint`s with zero re-decode (or computes & caches them via `rayon`) and clusters duplicates/bursts via Bounded-Diameter Complete-Linkage Clustering (`64-bit dHash` + spatial `4×4` `(Cb, Cr)` chroma veto + time bounds). |
| `best_photos` | `best_photos(&mut self, limit: usize) -> Result<Vec<RankedPhoto>, String>` | Single-decode composite keeper ranking (`0..=100` `quality_score` blending noise-compensated sharpness, `FocusVerdict`, verdict-aware `ExposureVerdict` health, and low noise). Excludes `Flag::Reject` frames, deduplicates burst clusters (keeping the highest-ranked keeper per group plus all singletons), sorts descending with deterministic `photo_id` tie-breaking, and truncates to `limit`. |
| `detect_exposure_brackets` | `detect_exposure_brackets(&mut self, config: BracketConfig) -> Result<Vec<ExposureBracketGroup>, String>` | Detects Auto-Exposure-Bracketing (AEB) sequences (`2`-, `3`-, `5`-, `7`-shot) via exposure-invariant `dHash` clustering (without chroma veto) + temporal adjacency + linear-light `min_ev_spread` gating (`>= 1.2` stops by default) so identical-exposure bursts are cleanly excluded. Reuses the single-decode metrics/fingerprint cache and excludes removed & `Flag::Reject` photos. |
| `merge_hdr_bracket` | `merge_hdr_bracket(&mut self, photo_ids: &[&str], output_path: &Path, config: ExposureFusionConfig) -> Result<Photo, String>` | Loads 2+ bracketed frames at full quality, optionally aligns handheld camera shake via Ward's (2003) exposure-invariant MTB algorithm (`align_frames: true`), fuses them into a lossless 16-bit RGB HDR composite using Mertens' multi-scale Laplacian pyramid exposure fusion, writes `output_path` (16-bit `.tif`/`.tiff` or `.png`, high-quality 8-bit `.jpg`/`.jpeg`, lossless `.webp`, or `.bmp`), imports the merged file into SQLite, and returns the cataloged `Photo`. |
| `stack_group` | `stack_group(&mut self, photo_ids: &[&str])` | Stage a collapsible DarkKnight Desktop photo stack (first ID becomes the stack cover on `commit()`). |
| `dry_run_summary` | `dry_run_summary(&self) -> DryRunReport` | Compute a complete read-only diff report of staged picks, rejects, ratings, edits, stacks, and removals without touching SQLite. |
| `commit` | `commit(&mut self) -> Result<CommitSummary, String>` | Atomically persist all staged metadata, culling flags, stacks, removals, and non-destructive edits to SQLite. |
| `export_xmp_sidecars` | `export_xmp_sidecars(&self) -> Result<usize, String>` | Write `.xmp` sidecar files alongside source photos in parallel (`rayon`) for cross-tool archival portability. |
| `export_picked` | `export_picked(&self, output_dir, BatchExportConfig) -> Result<BatchExportResult, String>` | Export every `Pick`-flagged active photo to `output_dir` in parallel (`rayon`) using DarkKnight's full non-destructive pipeline + Lanczos3 `max_edge` resize. |
| `export_photos` | `export_photos(&self, ids: &[&str], output_dir, BatchExportConfig) -> Result<BatchExportResult, String>` | Export an arbitrary list of photo IDs in parallel (`rayon`) with deduplicated filename templates (`BatchExportConfig::with_max_edge`, `with_naming_template`, `with_quality`, `with_color_space`). |

### 3.2 `Photo` — Inspection, Quality Metrics & Semantic Verdicts

Metrics are lazily computed on first access and cached on the `Photo` handle (or warmed across all CPU cores upfront via `catalog.precompute_metrics()`).

| Method | Return / Range | Description |
| --- | --- | --- |
| `sharpness()` / `subject_sharpness()` | `Result<f64, String>` (`0.0..=100.0`) | Bokeh-aware, noise-compensated focus acuity score (8×8 tiled Sobel + Laplacian). `subject_sharpness()` isolates the sharpest salient subject tiles. |
| `native_patch_sharpness()` | `Result<f64, String>` (`0.0..=100.0`) | Native-resolution micro-focus patch sharpness sampled around the peak subject tile to catch subtle missed focus invisible in downscaled previews. |
| `focus_confidence()` | `Result<f64, String>` (`0.0..=1.0`) | Reliability score of focus analysis based on evaluable textured tile coverage (`is_blurry()` gates on `focus_confidence >= 0.30` to prevent false culls on clear sky or minimalist scenes). |
| `focus_verdict()` | `Result<FocusVerdict, String>` | Semantic focus classification (`FocusVerdict`: `Sharp`, `Acceptable`, `Soft`, `Blurry`, `MotionBlurred`, `Unscoreable`). |
| `back_focus_suspect()` | `Result<bool, String>` | Flags probable back-focus when peripheral background tiles are significantly sharper than the center subject region. |
| `blurriness()` / `is_blurry(thresh)` | `Result<f64, String>` / `Result<bool, String>` | Inverse focus score (`100.0 - sharpness()`) and confidence-gated blur helper (`focus_confidence >= 0.30 && blurriness >= thresh`). |
| `motion_blur()` / `has_shallow_dof()` | `Result<f64, String>` / `Result<bool, String>` | 4-axis directional gradient anisotropy motion-blur score and shallow depth-of-field (bokeh) detector. |
| `focus_analysis()` / `exposure_analysis()` | `Result<FocusAnalysis, String>` / `Result<ExposureAnalysis, String>` | Complete structured focus diagnostics (native patch, confidence, verdict, peak tile, bokeh fraction, back-focus, motion blur) and linear-light exposure diagnostics. |
| `exposure_verdict()` | `Result<ExposureVerdict, String>` | High-level semantic exposure classification (`ExposureVerdict`: `WellExposed`, `IntentionalHighKey`, `IntentionalLowKey`, `Silhouette`, `BlownBackgroundOnly`, `UnderexposedSubject`, `Overexposed`, `Underexposed`). |
| `subject_exposure_ev()` | `Result<f64, String>` | Linear-light subject exposure offset in stops (EV) relative to 18% middle gray (isolates backlit/underexposed subjects from bright skies). |
| `subject_blown_highlights()` | `Result<f64, String>` (`0.0..=100.0`) | Contiguous blown-highlight percentage strictly within salient subject tiles (separates blown subject highlights from harmless bright skies). |
| `saturated_channel_clip()` | `Result<f64, String>` (`0.0..=100.0`) | Single-channel saturation clipping percentage (catches clipped neon lights or vivid red/blue petals without falsely flagging neutral highlights). |
| `overexposed()` / `blown_highlights()` | `Result<f64, String>` (`0.0..=100.0`) | Highlight clipping percentage and contiguous blown-highlight percentage (excluding isolated specular glints). |
| `is_overexposed(threshold_pct)` | `Result<bool, String>` | Returns `true` when `overexposed() >= threshold_pct`. |
| `underexposed()` / `crushed_shadows()` | `Result<f64, String>` (`0.0..=100.0`) | Deep crushed-shadow percentage (`luma <= 5 && max <= 8`). |
| `is_underexposed(threshold_pct)` | `Result<bool, String>` | Verdict-aware underexposure check: returns `true` for `ExposureVerdict::Underexposed` or `underexposed() >= threshold_pct`, while protecting `IntentionalLowKey` and `Silhouette` frames. |
| `dynamic_range_stops()` | `Result<f64, String>` | Estimated usable dynamic range span in photographic stops. |
| `brightness()` | `Result<f64, String>` | Mean Rec.709 perceived luminance of the frame. |
| `contrast_score()` | `Result<f64, String>` | Tonal spread / dynamic contrast metric across the frame. |
| `noise_level()` | `Result<f64, String>` | High-frequency flat-patch sensor noise estimate (useful alongside EXIF ISO). |
| `scene_class()` | `Result<SceneClass, String>` | Deterministic scene classifier: `Monochrome`, `Night`, `Sunset`, `Backlit`, `Flat`, `WellExposed`, or `General`. |
| `histogram()` | `Result<PhotoHistogram, String>` | 256-bin R, G, B, and Rec.709 luminance distributions. |
| `fingerprint()` | `Result<PerceptualFingerprint, String>` | Cached multi-axis perceptual fingerprint (`h_hash`, `v_hash`, activity masks, luminance entropy, `4×4` spatial `(Cb, Cr)` chroma grid, aspect ratio). Populated alongside `metrics()` in a single decode. |
| `dhash()` / `dhash_hex()` | `Result<u64, String>` / `Result<String, String>` | Bit-exact `9×8` Rec.709 luminance `64-bit dHash` (`fingerprint()?.h_hash`) and 16-character lowercase hex string. |
| `similarity_to(&mut other)` | `Result<u8, String>` (`0..=100`) | Perceptual similarity percentage derived from `fingerprint_hamming_distance` with spatial `(Cb, Cr)` chroma veto (`> 0.22` returns `0`). |
| `exif()` | `&ExifData` | Full parsed EXIF struct (camera, lens, exposure triangle, capture timestamp, and Canon `.CR3` as-shot Kelvin). |
| `camera_make()` / `camera_model()` / `lens_model()` | `Option<&str>` | Direct EXIF convenience getters for camera manufacturer, body model, and lens model. |
| `focal_length_mm()` / `aperture()` / `iso()` / `shutter_speed()` | `Option<f64>` / `Option<f64>` / `Option<u32>` / `Option<&str>` | Direct EXIF convenience getters for focal length (mm), f-number, ISO sensitivity, and formatted shutter speed. |
| `preview_jpeg_bytes(max_edge, quality)` | `Result<Vec<u8>, String>` | Decode (or reuse cache), downscale long edge to `max_edge`, and encode an in-memory JPEG at `quality` (`1..=100`). |

### 3.3 `Photo` — Culling & Non-Destructive Editing

All mutating methods stage changes cleanly in memory and support method chaining where appropriate. Nothing modifies your original RAW files on disk.

| Category | Methods | Description |
| --- | --- | --- |
| **Flags & Ratings** | `pick()`, `reject()`, `unflag()`, `rate(0..=5)` | Set DarkKnight culling flags (`Pick` / `Reject` / `None`) and 0–5 star ratings. |
| **Organization** | `set_color_label(ColorLabel)`, `tag(&str)`, `untag(&str)`, `remove_from_catalog()` | Assign color labels (`None`/`Red`/`Yellow`/`Green`/`Blue`/`Purple`), manage keywords, or stage catalog removal (never deletes files on disk). |
| **Auto Develop** | `auto_adjust(strength)`, `auto_adjust_with_style(strength, AutoStyle)`, `auto_tone()`, `auto_straighten(apply)`, `auto_lens_profile()`, `apply_lensfun_xml(xml)` | Run DarkKnight's scene-aware auto enhance (`Balanced`/`Natural`/`Vivid`/`Filmic`/`Portrait`, `strength` `0.0..=1.5`), auto tonal balance, pure-Rust Sobel horizon/vertical auto-straighten (`AutoStraightenResult`, `[-15°, +15°]` with deadband & confidence gating), worldwide optical profile matching (`1,493` total built-in profiles: 18 curated flagship + `1,475` bundled Lensfun profiles), or custom Lensfun `.xml` calibration matching (`k1`/`k2` + aperture-attenuated vignette + CA + Constrain Crop). |
| **Geometry** | `straighten` / `set_straighten` (`-45.0..=45.0`) | Direct straighten rotation getter & clamped setter (staged for `Catalog::commit()`). |
| **Optical Lens** | `lens_distortion` / `set_lens_distortion`, `lens_distortion_k2` / `set_lens_distortion_k2`, `lens_constrain_crop` / `set_lens_constrain_crop` | Aspect-normalized Brown-Conrady `k1`/`k2` radial distortion correction and automatic Constrain Crop framing scale. |
| **Tone & Presence** | `exposure` / `set_exposure`, `contrast` / `set_contrast`, `highlights` / `set_highlights`, `shadows` / `set_shadows`, `whites` / `set_whites`, `blacks` / `set_blacks`, `texture` / `set_texture`, `clarity` / `set_clarity`, `dehaze` / `set_dehaze` | Direct typed getters & clamped setters matching the exact Develop slider ranges. |
| **Color & Film** | `temperature` / `set_temperature`, `tint` / `set_tint`, `vibrance` / `set_vibrance`, `saturation` / `set_saturation`, `halation_amount` / `set_halation_amount`, `apply_lut(id, intensity)` | White balance, color intensity, 35mm physical film halation bloom, and built-in or `.cube` 3D LUT application (`0..=100` intensity). |
| **Noise Reduction** | `noise_reduction` / `set_noise_reduction(f64)`, `night_denoise` / `set_night_denoise(bool)` | Standard luminance denoise (`0..=100`) and star-preserving Patch-NLM Night Denoise toggle (`bool`). |
| **Full Edit Access** | `edits()`, `edits_mut()`, `reset_edits()` | Direct read/write access to the complete `EditSettings` struct (curves, HSL, B&W mixer, 3-way color grading, masks, crop, perspective) or full reset to neutral defaults. |
| **Export** | `export(ExportConfig)` + builders (`ExportConfig::jpeg(path).with_max_edge(2560).with_quality(92)`) | Render the full non-destructive pipeline to 8-bit JPEG/PNG/WebP or 16-bit HDR TIFF with Lanczos3 `with_max_edge(px)` resize, output sharpening, wide-gamut ICC (`sRGB` / `Display P3` / `Adobe RGB 1998`), borders, watermarks, and EXIF/IPTC embedding. |

### 3.4 `SimilarityConfig` & `SimilarPhotoGroup`

Configure clustering with `SimilarityConfig` presets or custom thresholds, then iterate `catalog.similar_photo_iteration(cfg)?` to inspect and cull duplicate takes and continuous-shutter bursts.

**`SimilarityConfig` Presets:**
- `SimilarityConfig::default()` — Two-tier clustering: time-independent duplicates (`duplicate_max_hamming = 3`) + time-bounded bursts (`max_hamming = 10`, `max_time_gap_secs = Some(60)`, `max_group_time_span_secs = Some(180)`), with `color_sensitive = true` (`4×4` spatial `(Cb, Cr)` chroma veto) and `skip_low_entropy = true`.
- `SimilarityConfig::bursts(max_gap_secs)` — Ergonomic preset for continuous-shutter bursts bounded by `max_gap_secs` between adjacent frames (and `3 × max_gap_secs` total cluster span).
- `SimilarityConfig::duplicates_only()` — Time-independent exact & near-exact duplicate detection only (`max_hamming = 3`, `max_diameter_hamming = 4`, no timestamp requirement).

| Method (`SimilarPhotoGroup`) | Return | Description |
| --- | --- | --- |
| `id()` | `&str` | Deterministic group identifier (`sim-1`, `sim-2`, ...). |
| `kind()` | `SimilarGroupKind` | `SimilarGroupKind::Duplicate` (near-identical framing) or `SimilarGroupKind::Burst` (rapid sequence with slight motion/expression drift). |
| `similarity_pct()` | `u8` | Worst-pair perceptual similarity percentage (`0..=100`) across the cluster. |
| `max_hamming()` | `u32` | Maximum 64-bit dHash Hamming distance observed between any pair of members in the group. |
| `len()` / `is_empty()` | `usize` / `bool` | Number of photos in the cluster (`>= 2`). |
| `photos()` / `photos_mut()` | `&[&mut Photo]` / `&mut [&mut Photo]` | Access member photos within the group (or use `.iter()` / `.iter_mut()` / `.photo_ids()`). |
| `sharpest()` | `Result<&Photo, String>` | Member photo with the highest `sharpness()` score. |
| `lowest_noise()` | `Result<&Photo, String>` | Member photo with the lowest `noise_level()` (ideal for multi-shot night/low-light sets). |
| `best_overall()` | `Result<&Photo, String>` | Composite relative burst/duplicate keeper combining sharpness (`55%`), low overexposure (`25%`), low underexposure (`10%`), low noise (`10%`), plus a `+0.08` RAW format fidelity bonus (`RAW > TIFF > PNG > JPEG`). |
| `keep_only(winner_id)` | `bool` | Marks `winner_id` as `Pick` and marks every other photo in the group as `Reject`. |
| `keep_only_safe(winner_id, preserve_min_rating)` | `bool` | Marks `winner_id` as `Pick` and rejects other unpicked members while preserving any photo already flagged `Pick` or rated `>= preserve_min_rating` (when `> 0`). |

### 3.5 Worldwide Lensfun Optical Database & Custom `.xml` (`v0.35.0`–`v0.36.0`)

DarkKnight bundles **1,493** calibrated optical profiles (`18` curated flagship profiles + `1,475` worldwide CC BY-SA 3.0 Lensfun profiles covering Canon, Sony, Nikon, Fujifilm, Sigma, Tamron, Olympus/OM System, Leica, Panasonic, Pentax, Voigtländer, Zeiss, and more) plus a zero-dependency pure-Rust `.xml` parser:

| Function / Method | Signature | Description |
| --- | --- | --- |
| `total_builtin_lens_profile_count()` | `() -> usize` | Total calibrated profiles across curated flagship + worldwide Lensfun databases (`1,493`). |
| `lensfun_profile_count()` | `() -> usize` | Number of bundled worldwide Lensfun profiles (`1,475`). |
| `parse_lensfun_xml(xml)` | `(&str) -> Result<Vec<LensProfileEntry>, String>` | Parse any custom Lensfun `.xml` file (`ptlens`, `poly3`, `poly5` distortion; `pa` vignetting; `linear`/`poly3` TCA) into DarkKnight optical profiles. |
| `Photo::apply_lensfun_xml(xml)` | `(&mut self, &str) -> Result<Option<ResolvedLensCorrection>, String>` | Parse a custom Lensfun `.xml` string, match the photo's EXIF lens/focal/aperture/aspect ratio, and stage `(k1, k2, vignette, CA, constrain_crop = true)`. Returns `Err` if the XML contains zero valid calibrated lenses. |
| `Catalog::apply_auto_lens_profiles()` | `(&mut self) -> usize` | Batch-apply `auto_lens_profile()` across all active catalog photos and return the count of matched frames. |

```rust
use darkknight_lib::sdk::{total_builtin_lens_profile_count, Catalog};

let mut catalog = Catalog::from_folder("./multi_body_shoot")?;
println!("Built-in optical profiles: {}", total_builtin_lens_profile_count());

// One-liner worldwide lens calibration across Canon, Sony, Nikon, Fuji, Sigma, OM, Leica, Pentax
let matched = catalog.apply_auto_lens_profiles();
println!("Auto-calibrated {matched} active photos");

// Filter multi-body / multi-lens shoots cleanly in memory
let sony_frames = catalog.filter_by_camera("Sony");
let zoom_frames = catalog.filter_by_lens("24-70mm");
let high_iso = catalog.filter_by_iso_range(3200, 25600);
println!(
    "Sony: {}, 24-70mm: {}, High-ISO: {}",
    sony_frames.len(),
    zoom_frames.len(),
    high_iso.len()
);

// Apply a custom Lensfun .xml calibration file for newly released or specialty glass
let custom_xml = std::fs::read_to_string("./custom_lens.xml")?;
for photo in catalog.photos_mut() {
    let _ = photo.apply_lensfun_xml(&custom_xml)?;
}
```

### 3.6 Horizon Auto-Straighten & Composite Best-Photos Culling (`v0.40.0`)

`Photo::auto_straighten(apply)` runs a pure-Rust 3×3 Sobel orientation-histogram tilt detector over `[-15.0°, +15.0°]` (`0.1°` bins, folding both near-horizontal horizons and near-vertical architecture onto the same axis with parabolic sub-bin refinement, `0.25°` deadband, and `0.15` confidence gating). `Catalog::best_photos(limit)` ranks the top distinct keepers across the catalog in one call while deduplicating burst clusters and excluding rejected frames:

```rust
use darkknight_lib::sdk::{AutoStraightenResult, Catalog, RankedPhoto};

let mut catalog = Catalog::from_folder("./coastal_shoot")?;

// 1. Pick the top 10 distinct moments (burst clones deduplicated, Flag::Reject excluded)
let top_keepers: Vec<RankedPhoto> = catalog.best_photos(10)?;
for (rank, item) in top_keepers.iter().enumerate() {
    println!(
        "#{:>2} {} — score {:.1} (sharpness {:.1}, exposure {:.1}, {:?}/{:?})",
        rank + 1,
        item.file_name,
        item.quality_score,
        item.sharpness,
        item.exposure_score,
        item.focus_verdict,
        item.exposure_verdict,
    );

    if let Some(photo) = catalog.by_id_mut(&item.photo_id) {
        photo.pick();
        // Inspect first with apply=false, or pass apply=true to stage edits.straighten
        let level: AutoStraightenResult = photo.auto_straighten(true)?;
        if level.applied {
            println!("  ↳ auto-straightened by {:+.2}° (conf {:.2})", level.angle_deg, level.confidence);
        }
    }
}

catalog.commit()?;
```

### 3.7 Auto-Exposure-Bracketing (AEB) Group Detection (`v0.41.0`)

`Catalog::detect_exposure_brackets(BracketConfig)` identifies multi-exposure HDR / AEB sequences (`2`-, `3`-, `5`-, or `7`-shot brackets) directly from your catalog without double-decoding images. It uses exposure-invariant structural `dHash` clustering (`max_hamming_distance = 14`, intentionally omitting the `(Cb, Cr)` chroma veto so clipped highlights/deep shadows across `-2..+2 EV` do not break links), temporal adjacency (`max_gap_secs = 15`, `require_timestamps = false`), and a linear-light EV-spread gate (`min_ev_spread = 1.2` stops) that cleanly rejects same-exposure bursts:

```rust
use darkknight_lib::sdk::{BracketConfig, Catalog, ExposureBracketGroup};

let mut catalog = Catalog::from_folder("./sunset_hdr_shoot")?;
let groups: Vec<ExposureBracketGroup> =
    catalog.detect_exposure_brackets(BracketConfig::default())?;

for group in &groups {
    println!(
        "AEB group (base {}, spread {:.2} EV, max hamming {}):",
        group.base_photo_id, group.ev_spread, group.max_internal_hamming
    );
    for frame in &group.frames {
        let marker = if frame.is_base_frame { " [BASE]" } else { "" };
        println!(
            "  {} — {:+.2} EV (offset {:+.2} EV){}",
            frame.file_name, frame.global_exposure_ev, frame.ev_offset_from_base, marker
        );
    }

    // Stack each detected bracket in DarkKnight Desktop with the 0 EV base frame as the cover
    let mut stack_ids = vec![group.base_photo_id.as_str()];
    for frame in &group.frames {
        if frame.photo_id != group.base_photo_id {
            stack_ids.push(frame.photo_id.as_str());
        }
    }
    catalog.stack_group(&stack_ids);
}

catalog.commit()?;
```

### 3.8 Pure-Rust HDR Exposure Fusion & Ward MTB Handheld Alignment (`v0.42.0`–`v0.43.0`)

`Catalog::merge_hdr_bracket(&mut self, photo_ids, output_path, ExposureFusionConfig)` and the standalone `fuse_exposure_bracket(frames, config)` combine **Ward's (2003) Median Threshold Bitmap (MTB)** handheld bracket alignment with the Mertens–Kautz–Van Reeth (2007) multi-scale Laplacian pyramid exposure fusion algorithm in pure Rust (`rayon`-parallel, zero tone-mapping halos, lossless 16-bit `DynamicImage::ImageRgb16` output):

- **`ExposureFusionConfig`**:
  - Fusion weights: `contrast_weight` (`1.0`), `saturation_weight` (`1.0`), `well_exposedness_weight` (`1.0`), Gaussian mid-tone width `exposure_sigma` (`0.2`), and `pyramid_levels` (`0` = automatic `floor(log2(min(w, h))) - 2`, clamped to `1..=8`).
  - Handheld alignment (`v0.43.0`): `align_frames` (`true` by default) runs coarse-to-fine exposure-invariant Ward MTB translation registration anchored to the middle-median-brightness frame with edge-clamped shifting (zero black borders) whenever the image is at least `32×32`; `max_align_shift_px` (`32` by default) caps the maximum per-axis search range in pixels. Set `align_frames: false` for locked-down tripod brackets. Both fields use `#[serde(default)]` for backward-compatible JSON deserialization.
- **Output formats**: `.tif`/`.tiff` saves uncompressed 16-bit RGB TIFF with embedded sRGB ICC profile; `.png` saves lossless 16-bit RGB PNG; `.jpg`/`.jpeg` saves 8-bit quality-95 JPEG.
- **Catalog integration**: `merge_hdr_bracket` automatically imports the merged image into DarkKnight's SQLite catalog and returns the ready-to-edit `Photo` handle.

```rust
use std::path::Path;
use darkknight_lib::sdk::{BracketConfig, Catalog, ExposureFusionConfig};

let mut catalog = Catalog::from_folder("./sunset_hdr_shoot")?;
let groups = catalog.detect_exposure_brackets(BracketConfig::default())?;

for (idx, group) in groups.iter().enumerate() {
    let ids: Vec<&str> = group.frames.iter().map(|f| f.photo_id.as_str()).collect();
    let out_path = Path::new("./sunset_hdr_shoot").join(format!("hdr_merge_{idx:02}.tif"));
    let merged = catalog.merge_hdr_bracket(&ids, &out_path, ExposureFusionConfig::default())?;
    println!(
        "Merged {} frames -> {} ({}x{}, {})",
        ids.len(),
        merged.file_name(),
        merged.width(),
        merged.height(),
        merged.format(),
    );
}
```

---

## 4. Real-World Copy-Paste Recipes

### Recipe 1: Technical Culling + Burst Sharpest-Frame Picker + Personal Auto-Adjust & High-ISO Night Denoise

Run DarkKnight's bundled headless example directly from `src-tauri/`:

```bash
cd src-tauri
cargo run --no-default-features --example auto_cull_pipeline -- ./shoot
```

Or drop this complete pipeline into your own Rust binary (`src/main.rs`):

```rust
use std::path::Path;
use darkknight_lib::sdk::{
    BatchExportConfig, Catalog, ColorLabel, ExposureVerdict, FocusVerdict, SceneClass,
    SimilarityConfig,
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let shoot_dir = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "./shoot".to_string());

    // 1. Open DarkKnight's desktop catalog & import the fresh shoot folder
    let mut catalog = Catalog::open_default()?;
    catalog.import_folder(Path::new(&shoot_dir))?;

    // 2. Parallel quality metrics + verdicts + 64-bit dHash computation across all CPU cores
    catalog.precompute_metrics();

    // 3. Stage 1 — Reject high-confidence technical misses while protecting intentional low-key/silhouettes
    for photo in catalog.unflagged_mut() {
        let focus = photo.focus_verdict()?;
        if photo.focus_confidence()? >= 0.35
            && matches!(focus, FocusVerdict::Blurry | FocusVerdict::MotionBlurred)
        {
            photo.reject();
            photo.tag("auto-blur");
            continue;
        }
        if matches!(
            photo.exposure_verdict()?,
            ExposureVerdict::Overexposed | ExposureVerdict::Underexposed
        ) && (photo.subject_blown_highlights()? > 10.0 || photo.is_underexposed(25.0)?)
        {
            photo.reject();
            photo.tag("auto-clipped");
            continue;
        }
    }

    // 4. Stage 2 — Deduplicate bursts: keep best_overall() safely & stack the sequence
    let mut stack_groups: Vec<Vec<String>> = Vec::new();
    for mut group in catalog.similar_photo_iteration(SimilarityConfig::bursts(30))? {
        let winner_id = group.best_overall()?.id().to_string();
        let mut ids: Vec<String> = vec![winner_id.clone()];
        for member in group.iter() {
            if member.id() != winner_id {
                ids.push(member.id().to_string());
            }
        }
        group.keep_only_safe(&winner_id, 4); // Protects already-picked or 4★+ keepers
        stack_groups.push(ids);
    }
    for ids in &stack_groups {
        let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
        catalog.stack_group(&refs);
    }

    // 5. Stage 3 — Pick remaining unflagged frames & apply personal baseline grade
    for photo in catalog.unflagged_mut() {
        photo.pick();
    }

    for photo in catalog.picked_mut() {
        photo.rate(3);
        photo.auto_lens_profile();
        let scene = photo.auto_adjust(0.75)?; // Gentle 75% scene-aware baseline

        let iso = photo.exif().iso.unwrap_or(100);
        if scene == SceneClass::Night || iso >= 3200 {
            photo.set_night_denoise(true);
            photo.set_noise_reduction(25.0);
            photo.set_color_label(ColorLabel::Blue);
            photo.tag("high-iso-denoised");
        } else if scene == SceneClass::Sunset {
            photo.set_halation_amount(18.0);
            photo.set_color_label(ColorLabel::Yellow);
        }
    }

    // 6. Commit atomically to SQLite, write XMP sidecars & batch-export web-sized picks
    let summary = catalog.commit()?;
    let xmp_count = catalog.export_xmp_sidecars()?;
    let batch = catalog.export_picked(
        Path::new("./exports"),
        BatchExportConfig::jpeg().with_max_edge(2560).with_quality(92),
    )?;
    println!(
        "Committed {summary:?}, wrote {xmp_count} XMP sidecars, exported {}/{} picks.",
        batch.succeeded_count, batch.total_count
    );
    Ok(())
}
```

---

### Recipe 2: Dry-Run Audit Before Committing (`catalog.dry_run_summary()`)

Never trust an untuned culling threshold blindly on a 2,000-photo wedding or wildlife card. Because all `Catalog` mutations are staged in memory until `commit()`, you can inspect `catalog.dry_run_summary()` first and gate persistence behind `--apply`:

```rust
use std::path::Path;
use darkknight_lib::sdk::{Catalog, SimilarityConfig};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let apply = args.iter().any(|a| a == "--apply");
    let shoot_dir = args
        .iter()
        .skip(1)
        .find(|a| !a.starts_with("--"))
        .map(String::as_str)
        .unwrap_or("./shoot");

    let mut catalog = Catalog::open_default()?;
    catalog.import_folder(Path::new(shoot_dir))?;
    catalog.precompute_metrics();

    for photo in catalog.unflagged_mut() {
        if photo.is_blurry(65.0)? || photo.is_overexposed(10.0)? {
            photo.reject();
        } else {
            photo.pick();
            photo.auto_tone()?;
        }
    }

    for mut group in catalog.similar_photo_iteration(SimilarityConfig::duplicates_only())? {
        let winner_id = group.best_overall()?.id().to_string();
        group.keep_only_safe(&winner_id, 4);
    }

    // Inspect exact counts BEFORE touching SQLite
    let preview = catalog.dry_run_summary();
    println!("{preview}");

    if apply {
        catalog.commit()?;
        println!("Changes committed to DarkKnight SQLite catalog.");
    } else {
        println!("Dry-run complete — SQLite untouched. Re-run with --apply to commit.");
    }

    Ok(())
}
```

---

### Recipe 3: Two-Stage Hybrid Pipeline with `photo.preview_jpeg_bytes(768, 82)`

DarkKnight stays **100% pure photography** — zero bundled ML runtimes, zero cloud lock-in. When you *do* want to plug in an external crate or local inference service (eye/blink detection, wildlife species tagging, aesthetic scoring, or face clustering), let DarkKnight eliminate 70–85% of blurry and duplicate RAWs first, then feed compact `768px` JPEG buffers via `photo.preview_jpeg_bytes(768, 82)` for **only the Stage-1 survivors**:

```rust
use std::path::Path;
use darkknight_lib::sdk::{Catalog, ColorLabel, ExportConfig, SimilarityConfig};

/// Replace with any external Rust crate, local ONNX/Candle model, or localhost vision endpoint.
fn score_with_external_model(jpeg_bytes: &[u8]) -> Result<(f32, Vec<String>), String> {
    // Example placeholder returning an aesthetic score (0.0..=1.0) and semantic tags
    let _payload_len = jpeg_bytes.len();
    Ok((0.88, vec!["hero-candidate".to_string()]))
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut catalog = Catalog::from_folder(Path::new("./wildlife_shoot"))?;
    catalog.precompute_metrics();

    // Stage 1: Pure-Rust DarkKnight technical cull & burst deduplication
    for photo in catalog.unflagged_mut() {
        if photo.is_blurry(60.0)? || photo.is_overexposed(8.0)? {
            photo.reject();
        } else {
            photo.pick();
        }
    }
    for mut group in catalog.similar_photo_iteration(SimilarityConfig::default())? {
        let winner_id = group.best_overall()?.id().to_string();
        group.keep_only(&winner_id);
    }

    // Stage 2: Feed compact 768px JPEGs of ONLY the surviving picks to your custom scorer
    for photo in catalog.picked_mut() {
        let jpeg_768 = photo.preview_jpeg_bytes(768, 82)?;
        let (score, labels) = score_with_external_model(&jpeg_768)?;

        for label in labels {
            photo.tag(&label);
        }

        if score >= 0.85 {
            photo.rate(5);
            photo.set_color_label(ColorLabel::Green);
            photo.auto_lens_profile();
            photo.auto_adjust(0.80)?;
            photo.apply_lut("kodak-2383", 35.0);

            // Optionally export 5-star keepers directly from the same script
            let out_path = Path::new("./exports").join(format!("{}.jpg", photo.id()));
            photo.export(ExportConfig::jpeg(out_path).with_max_edge(2560).with_quality(92))?;
        } else if score < 0.40 {
            photo.reject();
        }
    }

    catalog.commit()?;
    Ok(())
}
```

---

## 5. Performance, Calibration & Determinism Notes

- **Single-decode analysis + fingerprint caching (`v0.34.0`):** `catalog.precompute_metrics()` computes both `PhotoMetrics` and `PerceptualFingerprint` from a single decoded image per photo. Subsequent `catalog.similar_photo_iteration(...)`, `photo.fingerprint()`, and `photo.similarity_to(...)` calls reuse the in-memory `PerceptualFingerprint` with zero disk I/O and zero image re-decoding; calling `similar_photo_iteration(...)` lazily also populates the cache for follow-up passes with different configs.
- **Parallel by default:** `catalog.precompute_metrics()`, `similar_photo_iteration()`, `export_picked()`, `export_photos()`, and `export_xmp_sidecars()` execute across all CPU cores via `rayon`.
- **Exact pipeline parity:** Every Develop slider, lens profile, 3D LUT, DCP dehaze, Patch-NLM night denoise, and film halation adjustment rendered by `photo.export(...)` uses the identical Rust imaging engine verified against DarkKnight's 108 canonical WebGL2/TS/Rust golden parity vectors.
- **Non-destructive by design:** `photo.reject()` and `photo.remove_from_catalog()` never delete original RAW files from disk.
- **Real-photo evaluation harness:** Benchmark accuracy and calibrate custom thresholds on your own photo archive using [`docs/SDK_EVAL_BENCHMARK.md`](./SDK_EVAL_BENCHMARK.md).
