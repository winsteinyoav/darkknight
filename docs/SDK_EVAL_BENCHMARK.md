# DarkKnight Real-Photo SDK Evaluation & Calibration Guide (`v0.31.0`)

This harness measures how accurately DarkKnight's subjective SDK algorithms (`sharpness()`, `blurriness()`, `overexposed()`, `underexposed()`, `motion_blur()`, `has_shallow_dof()`, `similar_photo_iteration()`, and `auto_adjust()`) perform on **your real photo library** (such as a local Google Photos Takeout archive or camera shoot folder) and turns human judgments into structured `labels.json` feedback for DarkKnight's Critic calibration loop.

> **Strictly Read-Only Guarantee:** Neither tool modifies, renames, moves, or deletes any file inside `<photos_dir>`. Temporary SQLite catalogs, decoded buffers, preview thumbnails, JSON metrics, and HTML scorecards are written exclusively inside `--out` (default `./eval_out`).

---

## 1. Quick Start

### Option A — Zero-Dependency Node.js Evaluator (Recommended on Windows / No C++ Linker Needed)

Runs directly on `.jpg`, `.jpeg`, `.png`, `.webp`, and `.cr3` (extracting embedded Canon JPEG previews via marker-aware `SOI..EOI` scanning) with zero external npm installs:

```bash
node scripts/sdk-eval-report.mjs --dir "C:\Users\You\Pictures\Google Photos" --sample 500 --out ./eval_out
```

Useful flags:
- `--sample N` — Deterministic stratified sample across subdirectories (default `400`).
- `--all` — Evaluate every supported photo in `--dir`.
- `--seed N` — Deterministic PRNG seed for reproducible sampling (default `42`).
- `--out DIR` — Output directory for `eval_metrics.json`, `eval_report.html`, and `thumbs/`.

On Windows, pixel decoding and JPEG thumbnail rendering run in a single persistent `.NET System.Drawing` worker (built into Windows, EXIF-orientation aware) and generate real pixel-rendered **Before / After Auto Mode** thumbnails. On macOS/Linux, it automatically falls back to `python3` + Pillow.

### Option B — Native Headless Rust SDK Evaluator (`sdk_eval`)

Runs DarkKnight's compiled Rust `darkknight_lib::sdk` directly with `rayon` parallelism and a temporary catalog under `<out>/.eval_catalog/`:

```bash
cd src-tauri
cargo run --release --no-default-features --example sdk_eval -- "C:\Users\You\Pictures\Google Photos" --sample 500 --out ../eval_out
```

Optional flags: `--all`, `--seed 42`, `--out <dir>`.

### Option C — Re-render or Upgrade an HTML Scorecard from Existing JSON

Both the Rust CLI and Node.js script emit the identical `eval_metrics.json` v1.0 schema. To regenerate `eval_report.html` from any saved JSON run:

```bash
node scripts/sdk-eval-report.mjs --from-json ./eval_out/eval_metrics.json --out ./eval_out
```

---

## 2. What Gets Measured

1. **Throughput & Timing:** `scanMs`, `metricsMs`, `similarityMs`, `autoAdjustMs`, `totalMs`, `msPerPhoto`, and `photosPerSec`.
2. **Score Distributions:** `p05 / p25 / p50 / p75 / p95` percentiles for `sharpness`, `blurriness`, `overexposed`, `underexposed`, `noiseLevel`, and `dynamicRangeStops`, plus a `sceneHistogram` and 10-bin blurriness histogram.
3. **8 Adversarial Edge-Case Buckets** (mined automatically with `<= 360px` JPEG thumbnails in `<out>/thumbs/`):

| Bucket Tab | Selection Criterion | Primary Failure Modes Caught |
|---|---|---|
| **Most Blurry** (`most_blurry`) | Top 25 highest `blurriness()` | Clear-sky, minimalist, smooth-wall, or heavy-bokeh false culls |
| **Borderline Focus** (`borderline_focus`) | Up to 25 photos with `blurriness` in `40..70` nearest `55` | Focus threshold calibration zone |
| **Shallow DOF** (`shallow_dof_candidates`) | Up to 25 where `has_shallow_dof() == true` | `f/11` blue-sky / flat-background false positives |
| **Most Overexposed** (`most_overexposed`) | Top 25 highest `overexposed()` | Snow, high-key studio, clouds, or saturated red-flower false positives |
| **Most Underexposed** (`most_underexposed`) | Top 25 highest `underexposed()` | Starry night, concert, silhouette, or low-key false positives |
| **Motion Blur** (`high_motion_blur`) | Top 25 highest `motion_blur()` | Sharp architectural lines / horizons flagged as directional blur |
| **Similar / Burst Groups** (`similar_groups`) | Top 20 largest/tightest `SimilarPhotoGroup` clusters (`★ Sharpest` highlighted) | Night-photo hash collisions, timelapse chaining, wrong sharpest winner |
| **Auto Mode Before/After** (`strongest_auto_adjust`) | Top 20 largest `auto_adjust(1.0)` shifts diversified across `SceneClass` | Gray snow, yellow-shifted skies, magenta foliage/park shifts |

---

## 3. Reviewing the Interactive Visual Scorecard

Open `./eval_out/eval_report.html` in any browser:

1. Inspect the top **KPI Summary**, **Scene Distribution**, **Metric Percentiles**, and **Blurriness Histogram**.
2. Switch across the **8 edge-case bucket tabs**.
3. Judge 20–50 real photos using either the buttons or keyboard shortcuts (click any card, then press **`1`**, **`2`**, or **`3`**):
   - **`✓ Correct` (`1`)** — The algorithm's flag, cluster, or Auto Mode adjustment is genuinely right.
   - **`✗ False Pos` (`2`)** — False positive / wrong cull / bad cluster / harmful Auto Mode shift.
   - **`! Edge Case` (`3`)** — Ambiguous, artistic intent, or unscoreable (excluded from Precision & CFCR denominators).
4. Judgments persist automatically in browser `localStorage` keyed by `sourceDir`.
5. Watch the sticky **Calibration Bar** update live:
   - **Precision:** `correct / (correct + false_positive)` across all scored judgments.
   - **CFCR (Catastrophic False-Cull Rate):** False-positive rate across destructive culling buckets (`most_blurry`, `most_overexposed`, `most_underexposed`). Target: **`< 2.0%`**.
   - **Per-Bucket Accuracy:** Shown directly on each tab badge (e.g., `Most Blurry · 88%`).

---

## 4. Feeding `labels.json` Back Into the Critic Calibration Loop

Click **`Download labels.json`** in the header bar when you have labeled a representative batch (25+ cards across buckets). The exported file contains:

```json
{
  "schemaVersion": "1.0",
  "sourceDir": "C:\\Users\\You\\Pictures\\Google Photos",
  "engine": "node-eval",
  "exportedAt": "2026-12-01T12:00:00.000Z",
  "summary": {
    "labeled": 48,
    "precision": 0.875,
    "cfcr": 0.0417,
    "perBucket": { "most_blurry": { "ok": 11, "fp": 1, "ed": 0 } }
  },
  "labels": [
    { "bucket": "most_blurry", "photoId": "a1b2c3d4e5f6", "judgment": "false_positive" }
  ]
}
```

### How Critic Agents Use `labels.json` + `eval_metrics.json`
1. Place `labels.json` alongside `eval_metrics.json` (never commit personal photos or thumbnails to git).
2. Join each `photoId` in `labels.json` against the metric vectors in `eval_metrics.json` to inspect the exact `sharpness`, `subjectSharpness`, `bokehFraction`, `overexposed`, `underexposed`, `motionBlur`, `scene`, and `autoEdits` of every `false_positive`.
3. Tune thresholds, focus/exposure heuristics, or Auto Mode guards in `src-tauri/src/imaging/` and re-run with the **exact same `--seed 42`** to verify CFCR drops and per-bucket Precision improves on the exact same real-world sample.
