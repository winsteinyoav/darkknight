<p align="center">
  <img src="public/icons/icon.svg" alt="DarkKnight Logo" width="116" height="116" />
</p>

<h1 align="center">DarkKnight</h1>

<p align="center">
  A fast, hands-free <strong>on-the-fly photo pipeline</strong> for <strong>Desktop (Tauri v2)</strong> and <strong>Installable Mobile PWA</strong> — built with <strong>Rust</strong>, <strong>React 18</strong>, <strong>TypeScript</strong>, <strong>WebGL2</strong>, and <strong>WebAssembly</strong>.
</p>

Configure your sources and destination once before a trip or shoot. DarkKnight streams new RAWs in the background, applies instant scene-aware Auto-Polish, lets you swipe through bursts in minutes (even offline), and publishes approved keepers automatically when Wi-Fi returns — with a full non-destructive editor one tap away whenever a hero shot deserves extra care.

---

## How the Pipeline Works

1. **Sources (Hands-Free Ingest)**
   - **Canon `image.canon` / Google Drive `.CR3`:** Streams only the first 3 MB (`Range` smart preview) in a dedicated background Web Worker (`driveSync.worker`) with 3-way parallel downloads and continuous draining — ~10× faster on travel Wi-Fi.
   - **Zero-Duplicate Protection:** Deduplicates at pipeline entry by immutable Drive ID (`gdrive:<id>`) + filename/size, enforces a single-flight sync lock, and tracks skipped/delivered photos in a persistent **Processed Ledger** so re-syncs never pull the same photo twice.
   - **Local Folders, iPhone/Device Photos & Google Photos:** Works identically across desktop folders, mounted Drive vaults, mobile photo pickers, and Google Photos Picker (preferring `.CR3` RAWs over JPEG pairs automatically).

2. **Review & Auto-Polish (On-the-Fly Culling)**
   - **Swipe-to-Approve Deck:** Swipe Right to approve straight into your Outbox, Swipe Left to skip, or step Left/Right through every similar frame inside a burst (with `64-bit dHash` burst grouping and sharpest-frame ranking).
   - **Active-First Background Auto-Polish:** Prioritizes the card on screen + upcoming frames in the background with lookahead preview prefetching for instant swipe transitions and press-and-hold Before/After comparison.
   - **Optional Pro Edit Drill-Down:** Tap **Edit** on any photo to adjust exposure, white balance, curves, HSL, color grading, local masks, horizon auto-straighten, Patch-NLM night denoise, 3D `.cube` LUTs, or optical lens corrections — all non-destructively via a dual-pass `RGBA16F` WebGL2 renderer with 1:1 Rust pixel parity.

3. **Outbox & Automatic Delivery (Offline-Safe)**
   - **Offline Queue + Wi-Fi Auto-Publish:** Approve photos offline on a flight or bus without errors — keepers hold calmly in the Outbox and auto-publish to **Google Photos**, a **Local Export Folder**, or native **Mobile Save / Share Sheet** as soon as Wi-Fi returns.
   - **EXIF Preservation & Cache Hygiene:** Preserves original shoot dates and camera metadata (`DateTimeOriginal`, `Make`, `Model`) on web/PWA JPEG exports and automatically reclaims heavy cached previews/RAWs from IndexedDB once processed so multi-day trips stay lean.

---

## Desktop & Mobile Platforms

- **Desktop Portable Apps (Windows x64 & macOS Universal — zero installer):** Download from [GitHub Releases](https://github.com/winsteinyoav/darkknight/releases). Backed by native Rust (`rusqlite`, `rayon`, `rawler`), full 14-bit RAW decode (`.CR3`, `.CR2`, `.DNG`, `.NEF`, `.ARW`, `.RAF`, `.ORF`, `.RW2`, `.HEIC`/`.HIF`), `1,493` optical lens profiles, ISO 21496-1 Ultra HDR JPEG, 10-bit PQ HDR AVIF, 16-bit/32-bit TIFF, Ward MTB + Mertens Merge HDR, and PatchMatch retouch.
- **Installable Mobile / Web PWA:** Runs offline with Service Worker caching, low-RAM WASM RAW decoding (`crates/darkknight-raw-wasm/`), Web Worker Drive sync, and an optional stateless `$0` Cloudflare Worker bridge (`cloudflare/worker/`) for Google Photos Picker & auto-publishing. See **[docs/CLOUDFLARE_DEPLOY.md](docs/CLOUDFLARE_DEPLOY.md)**.

---

## Headless Rust Automation SDK (`darkknight_lib::sdk`)

Use DarkKnight as a **headless Rust dependency** (`default-features = false`) to automate RAW ingestion, blur/clipping culling, `64-bit dHash` burst deduplication, auto-straightening, HDR bracket merging, non-destructive grading, and wide-gamut export with **zero GUI, WebView2, or Tauri dependencies**. All commits write directly to DarkKnight's SQLite catalog.

```rust
use darkknight_lib::sdk::{Catalog, SceneClass, SimilarityConfig};

fn main() -> Result<(), String> {
    let mut catalog = Catalog::from_folder("./shoot")?;
    catalog.precompute_metrics();

    for photo in catalog.unflagged_mut() {
        if photo.blurriness()? > 68.0 || photo.is_overexposed(12.0)? {
            photo.reject();
        }
    }

    for mut group in catalog.similar_photo_iteration(SimilarityConfig::default())? {
        let winner_id = group.sharpest()?.id().to_string();
        group.keep_only(&winner_id);
    }

    for photo in catalog.picked_mut() {
        photo.auto_lens_profile();
        let scene = photo.auto_adjust(0.85)?;
        if scene == SceneClass::Night {
            photo.set_night_denoise(true);
        }
    }

    println!("{}", catalog.dry_run_summary());
    catalog.commit()?;
    Ok(())
}
```

See the full API reference and recipes in **[docs/RUST_SDK.md](docs/RUST_SDK.md)**.

---

## Development

```bash
# Install frontend dependencies
npm install

# Run web / PWA dev server
npm run dev

# Run Tauri desktop app (requires Rust toolchain + platform SDK; on Windows also ./launch-desktop.cmd)
cargo tauri dev

# Typecheck, unit tests, and production build
npm run typecheck
npm test               # full Vitest suite (test:engine for pure-Node, test:ui for DOM)
npm run build

# End-to-end real-Chrome WebGL2 Playwright tests
npm run test:e2e:smoke
npm run test:e2e:full
```

---

## Architecture

- `src/` — React 18 + TypeScript 3-stage **Pipeline**, **Swipe Review**, **Outbox**, and **Edit** views; Web Worker Drive sync (`driveSync.worker.ts`); offline Outbox worker & cache hygiene; WebGL2 dual-pass FBO renderer; pure-TS imaging & EXIF codecs
- `src-tauri/` — Native Rust backend (`rusqlite`, `rayon`, `image`, `rawler`), SQLite catalog, multi-brand RAW decoding, Ultra HDR JPEG / 10-bit PQ AVIF / 16-bit & 32-bit TIFF export, Google Photos & Drive Vault integrations, Tauri v2 IPC, and headless `sdk`
- `crates/darkknight-raw-wasm/` — Low-RAM Rust/WebAssembly RAW decoder for mobile/web PWA
- `cloudflare/worker/` — Stateless `$0` Cloudflare Worker CORS/publish bridge for Google Photos Picker & PWA Outbox uploads
- `public/` — Installable PWA `manifest.webmanifest`, offline Service Worker (`sw.js`), and Cloudflare Pages `_headers` / `_redirects`
- `shared/` — Cross-language golden parity vectors (`WebGL2 ↔ TS ↔ Rust`), built-in presets, and `1,493`-lens optical calibration database
- `tests/` — Playwright real-Chrome E2E, live GPU parity, quantitative IQ, and performance benchmark suites
