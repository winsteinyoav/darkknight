//! Headless auto-cull, burst deduplication, personal grade, and batch export pipeline example.
//!
//! Run without GUI/Tauri dependencies from `src-tauri/`:
//! ```bash
//! cargo run --no-default-features --example auto_cull_pipeline -- ./shoot
//! cargo run --no-default-features --example auto_cull_pipeline -- ./shoot --apply --export ./deliverables
//! ```

use std::env;
use std::path::PathBuf;

use darkknight_lib::sdk::{BatchExportConfig, Catalog, ColorLabel, SceneClass, SimilarityConfig};

fn main() -> Result<(), String> {
    let mut apply = false;
    let mut export_dir: Option<PathBuf> = None;
    let mut folder_arg: Option<PathBuf> = None;
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--apply" {
            apply = true;
        } else if arg == "--export" {
            let dir = args
                .next()
                .ok_or_else(|| "Missing output directory after --export".to_string())?;
            export_dir = Some(PathBuf::from(dir));
        } else if let Some(dir) = arg.strip_prefix("--export=") {
            export_dir = Some(PathBuf::from(dir));
        } else if !arg.starts_with("--") && folder_arg.is_none() {
            folder_arg = Some(PathBuf::from(arg));
        }
    }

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

    // 1. Bokeh-aware & specular-tolerant technical quality cull.
    for photo in catalog.unflagged_mut() {
        if photo.is_blurry(68.0)? {
            photo.reject().tag("auto-blur");
            continue;
        }
        if photo.has_shallow_dof()? {
            photo.tag("shallow-dof");
        }
        if photo.blown_highlights()? >= 12.0 || photo.crushed_shadows()? >= 25.0 {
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

        let iso = photo.iso().unwrap_or(100);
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

    // 4. Audit cull breakdown and every staged mutation before touching SQLite.
    println!("\n{}", catalog.cull_summary());
    let report = catalog.dry_run_summary();
    println!("\n{report}");

    if apply {
        let summary = catalog.commit()?;
        println!("Committed changes atomically: {summary:?}");
    } else {
        println!("Dry-run only — SQLite catalog unchanged. Re-run with --apply to commit.");
    }

    // 5. Optionally batch-export all picked keepers in parallel with longest-edge resize.
    if let Some(out_dir) = export_dir {
        let cfg = BatchExportConfig::jpeg()
            .with_quality(90)
            .with_max_edge(2048)
            .with_naming_template("{name}_web");
        let res = catalog.export_picked(&out_dir, cfg)?;
        println!(
            "Exported {}/{} picked photos to {} ({} failed).",
            res.succeeded_count, res.total_count, res.output_dir, res.failed_count
        );
    }

    Ok(())
}
