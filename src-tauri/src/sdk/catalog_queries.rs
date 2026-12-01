//! Query, filtering, culling summary, similarity clustering, ranking, and bracket-detection
//! methods on [`Catalog`].

use std::cmp::Ordering;
use std::collections::HashMap;
use std::path::Path;

use rayon::prelude::*;

use super::Catalog;
use crate::db::parse_timestamp_epoch_seconds;
use crate::imaging::perceptual_hash::compute_fingerprint_image;
use crate::imaging::{
    is_cache_entry_fresh, open_analysis_image, open_dynamic_image, preview_cache_paths,
    thumbnail_cache_path,
};
use crate::models::Flag;
use crate::sdk::brackets::{
    detect_brackets_from_entries, BracketConfig, BracketEntry, ExposureBracketGroup,
};
use crate::sdk::photo::Photo;
use crate::sdk::reports::{CullSummary, DryRunPhotoChange, DryRunReport, RankedPhoto};
use crate::sdk::similarity::{
    build_similar_groups, SimilarPhotoGroup, SimilarityConfig, SimilarityEntry,
};

impl Catalog {
    /// Returns a snapshot of current culling flags, edits, removals, and 0–5 star rating counts.
    pub fn cull_summary(&self) -> CullSummary {
        let mut s = CullSummary {
            total: self.photos.len(),
            ..CullSummary::default()
        };
        for photo in &self.photos {
            if photo.is_removed() {
                s.removed += 1;
                continue;
            }
            s.active += 1;
            match photo.flag() {
                Flag::Pick => s.picked += 1,
                Flag::Reject => s.rejected += 1,
                Flag::None => s.unflagged += 1,
            }
            s.edited += usize::from(photo.is_edited());
            s.rated_counts[usize::from(photo.rating().min(5))] += 1;
        }
        s
    }

    pub fn len(&self) -> usize {
        self.photos.len()
    }
    pub fn is_empty(&self) -> bool {
        self.photos.is_empty()
    }
    pub fn photos(&self) -> &[Photo] {
        &self.photos
    }
    pub fn photos_mut(&mut self) -> &mut [Photo] {
        &mut self.photos
    }
    pub fn picked(&self) -> impl Iterator<Item = &Photo> {
        self.photos
            .iter()
            .filter(|p| !p.is_removed() && p.flag() == Flag::Pick)
    }
    pub fn picked_mut(&mut self) -> impl Iterator<Item = &mut Photo> {
        self.photos
            .iter_mut()
            .filter(|p| !p.is_removed() && p.flag() == Flag::Pick)
    }
    pub fn rejected(&self) -> impl Iterator<Item = &Photo> {
        self.photos
            .iter()
            .filter(|p| !p.is_removed() && p.flag() == Flag::Reject)
    }
    pub fn unflagged_mut(&mut self) -> impl Iterator<Item = &mut Photo> {
        self.photos
            .iter_mut()
            .filter(|p| !p.is_removed() && p.flag() == Flag::None)
    }
    pub fn by_id(&self, id: &str) -> Option<&Photo> {
        self.photos.iter().find(|p| p.id() == id)
    }
    pub fn by_id_mut(&mut self, id: &str) -> Option<&mut Photo> {
        self.photos.iter_mut().find(|p| p.id() == id)
    }

    /// Returns active photos whose EXIF lens model contains `query` (case-insensitive).
    pub fn filter_by_lens(&self, query: &str) -> Vec<&Photo> {
        let needle = query.trim().to_lowercase();
        if needle.is_empty() {
            return Vec::new();
        }
        self.photos
            .iter()
            .filter(|p| {
                !p.is_removed()
                    && p.lens_model()
                        .is_some_and(|lens| lens.to_lowercase().contains(&needle))
            })
            .collect()
    }

    /// Returns active photos whose EXIF camera make or model contains `query` (case-insensitive).
    pub fn filter_by_camera(&self, query: &str) -> Vec<&Photo> {
        let needle = query.trim().to_lowercase();
        if needle.is_empty() {
            return Vec::new();
        }
        self.photos
            .iter()
            .filter(|p| {
                if p.is_removed() {
                    return false;
                }
                let make = p.camera_make().unwrap_or_default().to_lowercase();
                let model = p.camera_model().unwrap_or_default().to_lowercase();
                if make.is_empty() && model.is_empty() {
                    return false;
                }
                make.contains(&needle)
                    || model.contains(&needle)
                    || format!("{make} {model}").contains(&needle)
            })
            .collect()
    }

    /// Returns active photos whose EXIF ISO falls within the inclusive `[min_iso, max_iso]` range.
    pub fn filter_by_iso_range(&self, min_iso: u32, max_iso: u32) -> Vec<&Photo> {
        self.photos
            .iter()
            .filter(|p| {
                !p.is_removed() && p.iso().is_some_and(|iso| iso >= min_iso && iso <= max_iso)
            })
            .collect()
    }

    /// Matches and applies built-in curated + worldwide Lensfun profiles across all active photos,
    /// returning the count of matched photos.
    pub fn apply_auto_lens_profiles(&mut self) -> usize {
        self.photos
            .iter_mut()
            .map(|p| usize::from(!p.is_removed() && p.auto_lens_profile().is_some()))
            .sum()
    }

    /// Reuses cached perceptual fingerprints (or computes & caches them via `rayon`), clusters
    /// duplicates & bursts via Bounded-Diameter Complete-Linkage Clustering, and returns disjoint
    /// mutable [`SimilarPhotoGroup`] handles.
    pub fn similar_photo_iteration(
        &mut self,
        config: SimilarityConfig,
    ) -> Result<Vec<SimilarPhotoGroup<'_>>, String> {
        let include_rejected = config.include_rejected;
        let cache_dir = self.service.cache_dir().to_path_buf();
        let entries: Vec<SimilarityEntry> = self
            .photos
            .par_iter_mut()
            .enumerate()
            .filter_map(|(idx, photo)| {
                if photo.is_removed() || (!include_rejected && photo.flag() == Flag::Reject) {
                    return None;
                }
                let fingerprint = match photo.cached_fingerprint() {
                    Some(fp) => fp,
                    None => {
                        let src = Path::new(photo.file_path());
                        let thumb = thumbnail_cache_path(&cache_dir, photo.id());
                        let (jpg_prev, png_prev) = preview_cache_paths(&cache_dir, photo.id());
                        let img = [thumb, jpg_prev, png_prev]
                            .iter()
                            .find(|p| is_cache_entry_fresh(p, src))
                            .and_then(|p| open_dynamic_image(p).ok())
                            .or_else(|| open_analysis_image(src).ok())?;
                        let fp = compute_fingerprint_image(&img);
                        photo.set_cached_fingerprint(fp);
                        fp
                    }
                };
                Some(SimilarityEntry {
                    photo_index: idx,
                    fingerprint,
                    capture_epoch_secs: photo.captured_at().and_then(parse_timestamp_epoch_seconds),
                })
            })
            .collect();
        Ok(build_similar_groups(&mut self.photos, &entries, config))
    }

    /// Builds a read-only audit report of all staged changes without modifying SQLite.
    pub fn dry_run_summary(&self) -> DryRunReport {
        let mut report = DryRunReport {
            total_photos: self.photos.len(),
            pending_stacks: self.pending_stacks.len(),
            ..DryRunReport::default()
        };
        for photo in &self.photos {
            if photo.is_removed() {
                report.catalog_removals += 1;
            } else {
                if let Some(patch) = photo.metadata_patch() {
                    match patch.flag {
                        Some(Flag::Pick) => report.picked_changes += 1,
                        Some(Flag::Reject) => report.rejected_changes += 1,
                        Some(Flag::None) => report.unflagged_changes += 1,
                        None => {}
                    }
                    report.rating_changes += usize::from(patch.rating.is_some());
                    report.label_changes += usize::from(patch.color_label.is_some());
                }
                report.edit_changes += usize::from(photo.has_edit_changes());
                let tags_dirty =
                    !photo.added_keywords().is_empty() || !photo.removed_keywords().is_empty();
                report.tag_changes += usize::from(tags_dirty);
            }
            if let Some(summary) = photo.diff_summary() {
                report.changes.push(DryRunPhotoChange {
                    photo_id: photo.id().to_string(),
                    file_name: photo.file_name().to_string(),
                    summary,
                });
            }
        }
        report
    }

    /// Ranks up to `limit` distinct keeper photos using single-decode cached focus, exposure,
    /// and noise metrics while deduplicating near-duplicate burst clusters.
    pub fn best_photos(&mut self, limit: usize) -> Result<Vec<RankedPhoto>, String> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        self.precompute_metrics();
        let grouped_ids: Vec<Vec<String>> = {
            let groups = self.similar_photo_iteration(SimilarityConfig::default())?;
            groups.iter().map(SimilarPhotoGroup::photo_ids).collect()
        };

        let mut scored: HashMap<String, RankedPhoto> = HashMap::with_capacity(self.photos.len());
        for photo in &mut self.photos {
            if photo.is_removed() || photo.flag() == Flag::Reject {
                continue;
            }
            let id = photo.id().to_string();
            let file_name = photo.file_name().to_string();
            let metrics = photo.metrics()?;
            scored.insert(
                id.clone(),
                RankedPhoto::from_metrics(id, file_name, metrics),
            );
        }

        let mut winners: Vec<RankedPhoto> = Vec::with_capacity(scored.len());
        for member_ids in grouped_ids {
            let mut best: Option<RankedPhoto> = None;
            for id in member_ids {
                if let Some(candidate) = scored.remove(&id) {
                    if best
                        .as_ref()
                        .is_none_or(|cur| candidate.cmp_desc(cur) == Ordering::Less)
                    {
                        best = Some(candidate);
                    }
                }
            }
            if let Some(winner) = best {
                winners.push(winner);
            }
        }
        winners.extend(scored.into_values());
        winners.sort_by(RankedPhoto::cmp_desc);
        winners.truncate(limit);
        Ok(winners)
    }

    /// Detects Auto-Exposure-Bracketing (AEB) photo sequences using single-decode cached
    /// perceptual fingerprints and linear-light `global_exposure_ev` metrics.
    ///
    /// Excludes removed and `Flag::Reject` photos.
    pub fn detect_exposure_brackets(
        &mut self,
        config: BracketConfig,
    ) -> Result<Vec<ExposureBracketGroup>, String> {
        self.precompute_metrics();
        let mut entries = Vec::with_capacity(self.photos.len());
        for photo in &mut self.photos {
            if photo.is_removed() || photo.flag() == Flag::Reject {
                continue;
            }
            let global_exposure_ev = photo.metrics()?.exposure.global_exposure_ev as f32;
            let fingerprint = photo.fingerprint()?;
            entries.push(BracketEntry {
                photo_id: photo.id().to_string(),
                file_name: photo.file_name().to_string(),
                fingerprint,
                global_exposure_ev,
                capture_epoch_secs: photo.captured_at().and_then(parse_timestamp_epoch_seconds),
            });
        }
        Ok(detect_brackets_from_entries(&entries, config))
    }
}
