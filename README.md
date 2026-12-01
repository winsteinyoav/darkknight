# DarkKnight

A fast, non-destructive desktop RAW photo catalog and darkroom editor built with **Tauri v2**, **Rust**, **React 18**, **TypeScript**, and **WebGL2**.

## Highlights

- **Non-Destructive Library & Catalog**
  - SQLite-backed photo catalog with virtualized Grid, Loupe, Filmstrip, Compare, and Survey views
  - Flagging (`P` / `X` / `U`), 0–5 Star ratings, Color Labels, Keywords, Collections, Smart Collections, Virtual Copies, Smart Photo Stacking (`Ctrl/Cmd+G` & Auto-Stack by burst), and 4-Column EXIF Metadata Facet filtering
  - `64-bit dHash` Perceptual Duplicate & Burst Detector + Catalog Integrity Audit, EXIF Capture Date-Time Batch Shift, IPTC Batch Metadata Editor, Atomic `VACUUM INTO` Catalog Backup/Restore, and `.xmp` Sidecar sync
- **Hardware-Accelerated WebGL2 & Matching Rust 8-Bit / 16-Bit HDR Engine**
  - Dual-pass `RGBA16F` WebGL2 rendering pipeline with exact 3-way pixel parity across WebGL2 GPU, TypeScript CPU, and `rayon`-parallel Rust (`108 / 108` verified golden parity vectors)
  - Basic tone & HDR Filmic Highlight Shoulder, White Balance (`2000K–12000K` Kelvin + presets + Eyedropper), Parametric & RGB Point Curves with live histogram underlay, 8-band HSL Color Mixer, 8-Channel B&W Luminance Mixer (`V`), True 3-Way Color Grading wheels, Band-Pass `Texture`, `Clarity`, Spatial Dark Channel Prior (DCP) `Dehaze`, Physical 35mm Film `Halation`, Film Grain, Post-Crop Vignette, and True 3D `.cube` LUT Engine (`gl.TEXTURE_3D` import & export)
  - Multi-Mask Local Adjustments (Linear Gradient, Radial Gradient, Freehand Brush `K`, Luminance Range, Color Range Eyedropper, Range Intersection, One-Click `Auto Mask Sky`, and One-Click `Auto Mask Subject`)
  - Crop & Rotate, Auto Straighten & Horizon Ruler, Optical Perspective / Upright Keystone + Auto Upright, Shared 12-Lens Optical Profile DB, Edge-Gated Purple/Green Defringe, and 8-Point Directional Spot Heal/Clone
  - Patch-NLM Night Denoise with `1:1`/`2:1`/`4:1` Detail Loupe, 2D Scene-Aware Auto Enhance, and Web Worker Structure-Tensor Super Resolution (`2×`/`4×`)
  - Live Scopes (RGB Overlay, RGB Parade, Luminance, Broadcast BT.709 Vectorscope with `123°` Skin-Tone `I`-Line), Soft-Proofing CMYK Gamut Warning, Navigator Minimap, Split-Screen Before/After Curtain, and `Lights Out` Mode (`L`)
- **RAW Support & Archival Pro Export**
  - Native Canon `.CR3` (including EOS R50), `.CR2`, `.DNG`, `.NEF`, `.ARW`, `.RAF`, `.ORF`, `.RW2`, JPEG, PNG, WebP, and 16-bit TIFF support
  - Wide-gamut export (`sRGB`, `Display P3`, `Adobe RGB 1998`) with embedded ICC v2.1 profiles, 8-bit JPEG/PNG/WebP & 16-bit HDR TIFF, Smart Post-Resize Output Sharpening, Watermarks, Fine-Art Gallery Borders & EXIF Mat frames, and Multi-Photo Print Contact Sheets (`2×2`–`5×5`)

## Rust Automation & Culling SDK (`darkknight_lib::sdk`)

Use DarkKnight as a **headless Rust dependency** (`default-features = false`) to automate RAW ingestion, blur/clipping culling, `64-bit dHash` burst deduplication, non-destructive Develop grading, and wide-gamut export with **zero GUI, WebView2, or Tauri dependencies**. All commits write directly to DarkKnight's SQLite catalog so picks, rejects, ratings, stacks, and edits appear immediately when you open the desktop app.

```rust
use std::path::Path;
use darkknight_lib::sdk::{Catalog, SimilarityConfig};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut catalog = Catalog::open_default()?;
    catalog.import_folder(Path::new("./shoot"))?;
    catalog.precompute_metrics();

    for photo in catalog.unflagged_mut() {
        if photo.blurriness() > 68.0 || photo.is_overexposed(12.0) {
            photo.reject();
        } else {
            photo.pick();
            photo.auto_lens_profile();
            photo.auto_adjust(0.75);
        }
    }

    for mut group in catalog.similar_photo_iteration(SimilarityConfig::default()) {
        if let Some(winner_id) = group.sharpest().map(|p| p.id().to_string()) {
            group.keep_only(&winner_id)?;
        }
    }

    println!("{:#?}", catalog.dry_run_summary());
    catalog.commit()?;
    Ok(())
}
```

See the full API reference and copy-paste recipes in **[docs/RUST_SDK.md](docs/RUST_SDK.md)**.

## Development

```bash
# Install frontend dependencies
npm install

# Run web dev server (Browser mode)
npm run dev

# Run Tauri desktop app (requires Rust toolchain + platform SDK)
npm run tauri dev

# Typecheck, unit tests, benchmarks, and production build
npx tsc --noEmit
npm test
npm run bench
npm run build

# End-to-end real-Chrome WebGL2 Playwright suite
npm run test:e2e
```

## Architecture

- `src/` — React 18 + TypeScript UI, granular domain contexts (`Catalog`, `Develop`, `Viewport`, `Ui`, `MediaCache`), WebGL2 dual-pass FBO renderer, and pure-TS image pipeline
- `src-tauri/` — Rust backend (`rusqlite`, `rayon`, `image`, `rawler`), SQLite migrations, RAW decoding, 8-bit & 16-bit HDR export, ICC/EXIF/XMP metadata codecs, and Tauri v2 IPC commands
- `shared/` — Canonical cross-language golden parity vectors, built-in presets, and 12-lens optical calibration profiles
- `tests/` — Playwright real-Chrome WebGL2 E2E, live GPU parity, image quality, and performance benchmark suites
