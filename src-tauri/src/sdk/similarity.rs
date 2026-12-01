//! Perceptual duplicate & burst clustering (`PerceptualFingerprint` + Bounded-Diameter Complete-Linkage)
//! for `darkknight_lib::sdk`.

use crate::imaging::perceptual_hash::{
    fingerprint_chroma_distance, fingerprint_hamming_distance, similarity_pct_from_hamming,
    PerceptualFingerprint, DEFAULT_MAX_HAMMING,
};
use crate::models::Flag;
use crate::sdk::photo::Photo;

const DEFAULT_DUPLICATE_MAX_HAMMING: u32 = 3;
const DEFAULT_MAX_DIAMETER_HAMMING: u32 = 12;
const DEFAULT_MAX_TIME_GAP_SECS: i64 = 60;
const DEFAULT_MAX_GROUP_TIME_SPAN_SECS: i64 = 180;
const DEFAULT_MAX_CHROMA_DIST: f32 = 0.14;
const MAX_ASPECT_RATIO_FACTOR: f32 = 1.25;

/// Configuration for [`Catalog::similar_photo_iteration`](crate::sdk::Catalog::similar_photo_iteration).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SimilarityConfig {
    /// Maximum perceptual Hamming distance (`0..=64`) to link two burst frames (default `10`).
    pub max_hamming: u32,
    /// Tight, time-independent Hamming threshold for exact/near-exact duplicates (default `3`).
    pub duplicate_max_hamming: u32,
    /// Maximum pairwise Hamming distance allowed between ANY two members of a cluster (default `12`).
    pub max_diameter_hamming: u32,
    /// Optional maximum capture timestamp gap (seconds) for burst-tier linking (default `Some(60)`).
    pub max_time_gap_secs: Option<i64>,
    /// Optional maximum total time span (seconds) from earliest to latest frame in a burst cluster (default `Some(180)`).
    pub max_group_time_span_secs: Option<i64>,
    /// Minimum number of photos required to form a group (clamped to `>= 2`).
    pub min_group_size: usize,
    /// Whether photos currently flagged `Reject` should be included in clustering.
    pub include_rejected: bool,
    /// Whether spatial 4×4 `(Cb, Cr)` chroma veto is active (default `true`).
    pub color_sensitive: bool,
    /// Maximum mean `(Cb, Cr)` chroma distance for burst links (`0.5×` used for duplicate tier; default `0.14`).
    pub max_chroma_dist: f32,
    /// Whether low-entropy frames (dark night sky, clear sky, lens-cap) are excluded from clustering (default `true`).
    pub skip_low_entropy: bool,
}

impl Default for SimilarityConfig {
    fn default() -> Self {
        Self {
            max_hamming: DEFAULT_MAX_HAMMING,
            duplicate_max_hamming: DEFAULT_DUPLICATE_MAX_HAMMING,
            max_diameter_hamming: DEFAULT_MAX_DIAMETER_HAMMING,
            max_time_gap_secs: Some(DEFAULT_MAX_TIME_GAP_SECS),
            max_group_time_span_secs: Some(DEFAULT_MAX_GROUP_TIME_SPAN_SECS),
            min_group_size: 2,
            include_rejected: false,
            color_sensitive: true,
            max_chroma_dist: DEFAULT_MAX_CHROMA_DIST,
            skip_low_entropy: true,
        }
    }
}

impl SimilarityConfig {
    /// Ergonomic preset for continuous-shutter bursts bounded by `max_gap_secs`.
    pub fn bursts(max_gap_secs: i64) -> Self {
        let gap = max_gap_secs.max(0);
        Self {
            max_time_gap_secs: Some(gap),
            max_group_time_span_secs: Some(gap.saturating_mul(3).max(gap)),
            ..Self::default()
        }
    }

    /// Ergonomic preset for time-independent exact & near-exact duplicate detection only.
    pub fn duplicates_only() -> Self {
        Self {
            max_hamming: DEFAULT_DUPLICATE_MAX_HAMMING,
            duplicate_max_hamming: DEFAULT_DUPLICATE_MAX_HAMMING,
            max_diameter_hamming: DEFAULT_DUPLICATE_MAX_HAMMING + 1,
            max_time_gap_secs: None,
            max_group_time_span_secs: None,
            ..Self::default()
        }
    }
}

/// Classification of a visually similar photo cluster.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SimilarGroupKind {
    /// Near-identical frames (`max_hamming <= duplicate_max_hamming`).
    Duplicate,
    /// Continuous-shutter burst or minor framing variation.
    Burst,
}

/// Precomputed perceptual clustering entry for a catalog photo.
#[derive(Debug, Clone, Copy)]
pub(crate) struct SimilarityEntry {
    pub photo_index: usize,
    pub fingerprint: PerceptualFingerprint,
    pub capture_epoch_secs: Option<i64>,
}

fn format_fidelity_bonus(format: &str, file_name: &str) -> f64 {
    let ext = file_name
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let fmt = format.trim().to_ascii_lowercase();
    let is_raw = |s: &str| {
        matches!(
            s,
            "cr3" | "cr2" | "dng" | "nef" | "arw" | "raf" | "orf" | "rw2" | "pef" | "srw"
        )
    };
    if is_raw(&fmt) || is_raw(&ext) {
        0.08
    } else if matches!(fmt.as_str(), "tiff" | "tif") || matches!(ext.as_str(), "tiff" | "tif") {
        0.04
    } else if fmt == "png" || ext == "png" {
        0.02
    } else {
        0.0
    }
}

/// A cluster of visually similar photos holding disjoint mutable handles into the parent [`Catalog`](crate::sdk::Catalog).
pub struct SimilarPhotoGroup<'a> {
    id: String,
    kind: SimilarGroupKind,
    similarity_pct: u8,
    max_hamming: u32,
    photos: Vec<&'a mut Photo>,
}

impl<'a> SimilarPhotoGroup<'a> {
    pub fn id(&self) -> &str {
        &self.id
    }
    pub fn kind(&self) -> SimilarGroupKind {
        self.kind
    }
    pub fn similarity_pct(&self) -> u8 {
        self.similarity_pct
    }
    pub fn max_hamming(&self) -> u32 {
        self.max_hamming
    }
    pub fn len(&self) -> usize {
        self.photos.len()
    }
    pub fn is_empty(&self) -> bool {
        self.photos.is_empty()
    }
    pub fn photos(&self) -> &[&'a mut Photo] {
        &self.photos
    }
    pub fn photos_mut(&mut self) -> &mut [&'a mut Photo] {
        &mut self.photos
    }
    pub fn iter(&self) -> impl Iterator<Item = &Photo> + use<'_, 'a> {
        self.photos.iter().map(|p| &**p)
    }
    pub fn iter_mut(&mut self) -> impl Iterator<Item = &mut Photo> + use<'_, 'a> {
        self.photos.iter_mut().map(|p| &mut **p)
    }
    pub fn photo_ids(&self) -> Vec<String> {
        self.photos.iter().map(|p| p.id().to_string()).collect()
    }

    fn best_by<F>(&mut self, mut score_fn: F) -> Result<&Photo, String>
    where
        F: FnMut(&mut Photo) -> Result<f64, String>,
    {
        if self.photos.is_empty() {
            return Err("SimilarPhotoGroup contains no photos".to_string());
        }
        let mut best_idx = 0usize;
        let mut best_val = f64::NEG_INFINITY;
        for (idx, photo) in self.photos.iter_mut().enumerate() {
            let val = score_fn(photo)?;
            if val > best_val {
                best_val = val;
                best_idx = idx;
            }
        }
        Ok(&*self.photos[best_idx])
    }

    /// Returns the member photo with the highest focus sharpness score (`0.0..=100.0`).
    pub fn sharpest(&mut self) -> Result<&Photo, String> {
        self.best_by(Photo::sharpness)
    }

    /// Returns the member photo with the lowest estimated sensor noise level.
    pub fn lowest_noise(&mut self) -> Result<&Photo, String> {
        self.best_by(|p| p.noise_level().map(|n| -n))
    }

    /// Selects the best overall burst/duplicate keeper using composite relative quality:
    /// sharpness (`55%`), low overexposure (`25%`), low underexposure (`10%`), low noise (`10%`),
    /// plus a `+0.08` RAW format fidelity bonus (`RAW > TIFF > PNG > JPEG`).
    pub fn best_overall(&mut self) -> Result<&Photo, String> {
        if self.photos.is_empty() {
            return Err("SimilarPhotoGroup contains no photos".to_string());
        }
        let mut stats = Vec::with_capacity(self.photos.len());
        let (mut s_min, mut s_max) = (f64::INFINITY, f64::NEG_INFINITY);
        let (mut ov_min, mut ov_max) = (f64::INFINITY, f64::NEG_INFINITY);
        let (mut un_min, mut un_max) = (f64::INFINITY, f64::NEG_INFINITY);
        let (mut ns_min, mut ns_max) = (f64::INFINITY, f64::NEG_INFINITY);

        for photo in self.photos.iter_mut() {
            let m = photo.metrics()?;
            let (s, ov, un, ns) = (
                m.sharpness,
                m.overexposed_pct,
                m.underexposed_pct,
                m.noise_level,
            );
            s_min = s_min.min(s);
            s_max = s_max.max(s);
            ov_min = ov_min.min(ov);
            ov_max = ov_max.max(ov);
            un_min = un_min.min(un);
            un_max = un_max.max(un);
            ns_min = ns_min.min(ns);
            ns_max = ns_max.max(ns);
            let bonus = format_fidelity_bonus(photo.format(), photo.file_name());
            stats.push((s, ov, un, ns, bonus));
        }

        let s_span = (s_max - s_min).max(20.0);
        let ov_span = (ov_max - ov_min).max(10.0);
        let un_span = (un_max - un_min).max(10.0);
        let ns_span = (ns_max - ns_min).max(15.0);

        let mut best_idx = 0usize;
        let mut best_score = f64::NEG_INFINITY;
        for (idx, &(s, ov, un, ns, bonus)) in stats.iter().enumerate() {
            let rel_sharp = 1.0 - (s_max - s) / s_span;
            let rel_low_over = 1.0 - (ov - ov_min) / ov_span;
            let rel_low_under = 1.0 - (un - un_min) / un_span;
            let rel_low_noise = 1.0 - (ns - ns_min) / ns_span;
            let composite = 0.55 * rel_sharp
                + 0.25 * rel_low_over
                + 0.10 * rel_low_under
                + 0.10 * rel_low_noise
                + bonus;
            if composite > best_score {
                best_score = composite;
                best_idx = idx;
            }
        }
        Ok(&*self.photos[best_idx])
    }

    /// Marks `winner_id` as `Pick` and rejects every other member in this group.
    pub fn keep_only(&mut self, winner_id: &str) -> bool {
        if !self.photos.iter().any(|p| p.id() == winner_id) {
            return false;
        }
        for photo in self.photos.iter_mut() {
            if photo.id() == winner_id {
                photo.pick();
            } else {
                photo.reject();
            }
        }
        true
    }

    /// Marks `winner_id` as `Pick` and rejects other unpicked members while preserving
    /// any photo already flagged `Flag::Pick` or rated `>= preserve_min_rating` (when `> 0`).
    pub fn keep_only_safe(&mut self, winner_id: &str, preserve_min_rating: u8) -> bool {
        if !self.photos.iter().any(|p| p.id() == winner_id) {
            return false;
        }
        for photo in self.photos.iter_mut() {
            if photo.id() == winner_id {
                photo.pick();
            } else {
                let protected = photo.flag() == Flag::Pick
                    || (preserve_min_rating > 0 && photo.rating() >= preserve_min_rating);
                if !protected {
                    photo.reject();
                }
            }
        }
        true
    }
}

#[inline]
fn aspect_compatible(a: &PerceptualFingerprint, b: &PerceptualFingerprint) -> bool {
    let ar_a = a.aspect_ratio.max(1e-3);
    let ar_b = b.aspect_ratio.max(1e-3);
    (ar_a.max(ar_b) / ar_a.min(ar_b)) <= MAX_ASPECT_RATIO_FACTOR
}

struct GroupSpec {
    kind: SimilarGroupKind,
    similarity_pct: u8,
    max_hamming: u32,
    photo_indices: Vec<usize>,
}

/// Clusters pre-fingerprinted entries via Bounded-Diameter Complete-Linkage Clustering
/// (two-tier Duplicate + time-bounded Burst) and constructs disjoint `SimilarPhotoGroup<'a>`
/// handles using 100% safe Rust.
pub(crate) fn build_similar_groups<'a>(
    photos: &'a mut [Photo],
    entries: &[SimilarityEntry],
    config: SimilarityConfig,
) -> Vec<SimilarPhotoGroup<'a>> {
    let min_size = config.min_group_size.max(2);
    let eligible: Vec<&SimilarityEntry> = entries
        .iter()
        .filter(|e| !config.skip_low_entropy || !e.fingerprint.is_low_entropy())
        .collect();
    let n = eligible.len();
    if n < min_size {
        return Vec::new();
    }

    let burst_max = config.max_hamming.min(64);
    let dup_max = config.duplicate_max_hamming.min(64);
    let max_diam = config.max_diameter_hamming.min(64);
    let max_gap = config.max_time_gap_secs.map(|g| g.max(0));
    let max_span = config.max_group_time_span_secs.map(|s| s.max(0));
    let burst_chroma = if config.max_chroma_dist.is_finite() {
        config.max_chroma_dist.max(0.0)
    } else {
        DEFAULT_MAX_CHROMA_DIST
    };
    let dup_chroma = burst_chroma * 0.5;

    let mut hamming_mat = vec![64u32; n * n];
    let mut chroma_mat = vec![f32::INFINITY; n * n];
    let mut aspect_mat = vec![false; n * n];
    let mut edges: Vec<(u32, i64, usize, usize)> = Vec::new();

    for i in 0..n {
        hamming_mat[i * n + i] = 0;
        chroma_mat[i * n + i] = 0.0;
        aspect_mat[i * n + i] = true;
        for j in (i + 1)..n {
            let asp = aspect_compatible(&eligible[i].fingerprint, &eligible[j].fingerprint);
            let h = if asp {
                fingerprint_hamming_distance(&eligible[i].fingerprint, &eligible[j].fingerprint)
            } else {
                64
            };
            let c = if asp {
                fingerprint_chroma_distance(&eligible[i].fingerprint, &eligible[j].fingerprint)
            } else {
                f32::INFINITY
            };
            hamming_mat[i * n + j] = h;
            hamming_mat[j * n + i] = h;
            chroma_mat[i * n + j] = c;
            chroma_mat[j * n + i] = c;
            aspect_mat[i * n + j] = asp;
            aspect_mat[j * n + i] = asp;

            if !asp || h > max_diam {
                continue;
            }
            let is_dup = h <= dup_max && (!config.color_sensitive || c <= dup_chroma);
            let time_diff = match (
                eligible[i].capture_epoch_secs,
                eligible[j].capture_epoch_secs,
            ) {
                (Some(a), Some(b)) => Some((a - b).abs()),
                _ => None,
            };
            let time_ok = match max_gap {
                Some(gap) => matches!(time_diff, Some(dt) if dt <= gap),
                None => true,
            };
            let is_burst =
                h <= burst_max && (!config.color_sensitive || c <= burst_chroma) && time_ok;
            if is_dup || is_burst {
                edges.push((h, time_diff.unwrap_or(i64::MAX), i, j));
            }
        }
    }

    edges.sort_unstable();

    let mut clusters: Vec<Vec<usize>> = (0..n).map(|i| vec![i]).collect();
    let mut cluster_of: Vec<usize> = (0..n).collect();

    for &(_, _, i, j) in &edges {
        let (ca, cb) = (cluster_of[i], cluster_of[j]);
        if ca == cb {
            continue;
        }
        let mut cross_ok = true;
        let mut all_cross_dups = true;
        'pair_check: for &u in &clusters[ca] {
            for &v in &clusters[cb] {
                let idx = u * n + v;
                let h = hamming_mat[idx];
                let c = chroma_mat[idx];
                if !aspect_mat[idx] || h > max_diam || (config.color_sensitive && c > burst_chroma)
                {
                    cross_ok = false;
                    break 'pair_check;
                }
                if h > dup_max || (config.color_sensitive && c > dup_chroma) {
                    all_cross_dups = false;
                }
            }
        }
        if !cross_ok {
            continue;
        }
        if !all_cross_dups && (max_gap.is_some() || max_span.is_some()) {
            let mut min_ts = i64::MAX;
            let mut max_ts = i64::MIN;
            let mut missing_ts = false;
            for &u in clusters[ca].iter().chain(clusters[cb].iter()) {
                if let Some(ts) = eligible[u].capture_epoch_secs {
                    min_ts = min_ts.min(ts);
                    max_ts = max_ts.max(ts);
                } else {
                    missing_ts = true;
                }
            }
            if max_gap.is_some() && missing_ts {
                continue;
            }
            if let Some(span_limit) = max_span {
                if min_ts <= max_ts && (max_ts - min_ts) > span_limit {
                    continue;
                }
            }
        }

        let (dst, src) = (ca.min(cb), ca.max(cb));
        let moved = std::mem::take(&mut clusters[src]);
        for &node in &moved {
            cluster_of[node] = dst;
        }
        clusters[dst].extend(moved);
    }

    let mut specs: Vec<GroupSpec> = clusters
        .into_iter()
        .filter(|members| members.len() >= min_size)
        .map(|members| {
            let mut group_max = 0u32;
            for a in 0..members.len() {
                for b in (a + 1)..members.len() {
                    group_max = group_max.max(hamming_mat[members[a] * n + members[b]]);
                }
            }
            let kind = if group_max <= dup_max {
                SimilarGroupKind::Duplicate
            } else {
                SimilarGroupKind::Burst
            };
            let mut photo_indices: Vec<usize> =
                members.iter().map(|&m| eligible[m].photo_index).collect();
            photo_indices.sort_unstable();
            GroupSpec {
                kind,
                similarity_pct: similarity_pct_from_hamming(group_max),
                max_hamming: group_max,
                photo_indices,
            }
        })
        .collect();

    specs.sort_by(|a, b| {
        u8::from(a.kind == SimilarGroupKind::Burst)
            .cmp(&u8::from(b.kind == SimilarGroupKind::Burst))
            .then_with(|| a.max_hamming.cmp(&b.max_hamming))
            .then_with(|| b.photo_indices.len().cmp(&a.photo_indices.len()))
            .then_with(|| a.photo_indices.first().cmp(&b.photo_indices.first()))
    });

    let mut photo_to_group: Vec<Option<usize>> = vec![None; photos.len()];
    for (g_idx, spec) in specs.iter().enumerate() {
        for &p_idx in &spec.photo_indices {
            photo_to_group[p_idx] = Some(g_idx);
        }
    }

    let mut buckets: Vec<Vec<&'a mut Photo>> = specs
        .iter()
        .map(|spec| Vec::with_capacity(spec.photo_indices.len()))
        .collect();
    for (p_idx, photo) in photos.iter_mut().enumerate() {
        if let Some(g_idx) = photo_to_group[p_idx] {
            buckets[g_idx].push(photo);
        }
    }

    specs
        .into_iter()
        .zip(buckets)
        .enumerate()
        .map(|(idx, (spec, members))| SimilarPhotoGroup {
            id: format!("sim-{}", idx + 1),
            kind: spec.kind,
            similarity_pct: spec.similarity_pct,
            max_hamming: spec.max_hamming,
            photos: members,
        })
        .collect()
}
