//! Headless auto-cull, burst deduplication, and personal grade pipeline example.
//!
//! Run without GUI/Tauri dependencies from `src-tauri/`:
//! ```bash
//! cargo run --no-default-features --example auto_cull_pipeline -- ./shoot
//! cargo run --no-default-features --example auto_cull_pipeline -- ./shoot --apply
//! ```

use std::env;
use std::path::PathBuf;

use darkknight_lib::sdk::{Catalog, ColorLabel, SceneClass, SimilarityConfig};

fn main() -> Result<(), String> {
    let args: Vec<String> = env::args().skip(1).collect();
    let apply = args.iter().any(|a| a == "--apply");
    let folder_arg = args
        .iter()
        .find(|a| !a.starts_with("--"))
        .map(PathBuf::from);

    let mut catalog = match folder_arg {
        Some(folder) => {
            println!("Opening folder catalog: {}", folder.display());
            Catalog::from_folder(&folder)?
        }
        None => {
            println!("Opening default DarkKnight desktop catalog");
            Catalog::open_default()?
        }
    };

    let analyzed = catalog.precompute_metrics();
    println!(
        "Loaded {} photos (analyzed {} in parallel).",
        catalog.len(),
        analyzed
    );

    // 1. Technical quality cull: reject blurry or severely clipped frames.
    for photo in catalog.unflagged_mut() {
        if photo.blurriness()? > 68.0 {
            photo.reject().tag("auto-blur");
            continue;
        }
        if photo.overexposed()? >= 12.0 || photo.underexposed()? >= 25.0 {
            photo.reject().tag("auto-clipped");
        }
    }

    // 2. Perceptual similarity & burst pass: keep the sharpest frame and stack each burst.
    let mut stacks_to_create: Vec<Vec<String>> = Vec::new();
    for mut group in catalog.similar_photo_iteration(SimilarityConfig::default())? {
        let winner_id = group.sharpest()?.id().to_string();
        let mut ordered_ids = vec![winner_id.clone()];
        for member_id in group.photo_ids() {
            if member_id != winner_id {
                ordered_ids.push(member_id);
            }
        }
        if group.keep_only(&winner_id) {
            stacks_to_create.push(ordered_ids);
        }
    }
    for ids in &stacks_to_create {
        let id_refs: Vec<&str> = ids.iter().map(String::as_str).collect();
        catalog.stack_group(&id_refs);
    }

    // 3. Pick surviving unflagged frames and apply a personal non-destructive baseline.
    for photo in catalog.unflagged_mut() {
        photo.pick();
    }
    for photo in catalog.picked_mut() {
        photo.rate(3);
        photo.auto_lens_profile();
        let scene = photo.auto_adjust(0.85)?;

        let iso = photo.exif().iso.unwrap_or(100);
        if scene == SceneClass::Night || iso >= 3200 {
            let current_exp = photo.exposure();
            photo
                .set_exposure(current_exp + 0.15)
                .set_noise_reduction(32.0)
                .set_night_denoise(true)
                .set_color_label(ColorLabel::Blue)
                .tag("night-denoised");
        } else if scene == SceneClass::Sunset {
            photo
                .set_halation_amount(18.0)
                .set_color_label(ColorLabel::Yellow);
        }
    }

    // 4. Audit every staged mutation before touching SQLite.
    let report = catalog.dry_run_summary();
    println!("\n{report}");

    if apply {
        let summary = catalog.commit()?;
        println!("Committed changes atomically: {summary:?}");
    } else {
        println!("Dry-run only — SQLite catalog unchanged. Re-run with --apply to commit.");
    }

    Ok(())
}
