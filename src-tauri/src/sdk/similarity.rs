//! Perceptual duplicate & burst clustering (`64-bit dHash` + Union-Find) for `darkknight_lib::sdk`.

use std::collections::BTreeMap;

use crate::imaging::{
    hamming_distance, similarity_pct_from_hamming, DEFAULT_MAX_HAMMING, DUPLICATE_HAMMING_THRESHOLD,
};
use crate::sdk::photo::Photo;

/// Configuration for [`Catalog::similar_photo_iteration`](crate::sdk::Catalog::similar_photo_iteration).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SimilarityConfig {
    /// Maximum 64-bit dHash Hamming distance (`0..=64`) to link two photos (default `10`).
    pub max_hamming: u32,
    /// Optional maximum capture timestamp difference in seconds for linking two photos.
    pub max_time_gap_secs: Option<i64>,
    /// Minimum number of photos required to form a group (clamped to `>= 2`).
    pub min_group_size: usize,
    /// Whether photos currently flagged `Reject` should be included in clustering.
    pub include_rejected: bool,
}

impl Default for SimilarityConfig {
    fn default() -> Self {
        Self {
            max_hamming: DEFAULT_MAX_HAMMING,
            max_time_gap_secs: None,
            min_group_size: 2,
            include_rejected: false,
        }
    }
}

/// Classification of a visually similar photo cluster.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SimilarGroupKind {
    /// Near-identical frames (`max_hamming <= 4`).
    Duplicate,
    /// Continuous-shutter burst or minor framing variation (`5..=max_hamming`).
    Burst,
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
}

fn dsu_find(parent: &mut [usize], mut x: usize) -> usize {
    while parent[x] != x {
        parent[x] = parent[parent[x]];
        x = parent[x];
    }
    x
}

struct GroupSpec {
    kind: SimilarGroupKind,
    similarity_pct: u8,
    max_hamming: u32,
    photo_indices: Vec<usize>,
}

/// Clusters pre-hashed `(photo_index, dhash, capture_epoch_secs)` entries via Union-Find
/// and constructs disjoint `SimilarPhotoGroup<'a>` handles using 100% safe Rust.
pub(crate) fn build_similar_groups<'a>(
    photos: &'a mut [Photo],
    entries: &[(usize, u64, Option<i64>)],
    config: SimilarityConfig,
) -> Vec<SimilarPhotoGroup<'a>> {
    let min_size = config.min_group_size.max(2);
    let n = entries.len();
    if n < min_size {
        return Vec::new();
    }

    let threshold = config.max_hamming.min(64);
    let max_gap = config.max_time_gap_secs.map(|g| g.max(0));
    let mut parent: Vec<usize> = (0..n).collect();

    for i in 0..n {
        for j in (i + 1)..n {
            if hamming_distance(entries[i].1, entries[j].1) > threshold {
                continue;
            }
            if let Some(gap) = max_gap {
                if !matches!((entries[i].2, entries[j].2), (Some(a), Some(b)) if (a - b).abs() <= gap)
                {
                    continue;
                }
            }
            let (ra, rb) = (dsu_find(&mut parent, i), dsu_find(&mut parent, j));
            if ra != rb {
                parent[ra.max(rb)] = ra.min(rb);
            }
        }
    }

    let mut components: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for i in 0..n {
        components
            .entry(dsu_find(&mut parent, i))
            .or_default()
            .push(i);
    }

    let mut specs: Vec<GroupSpec> = components
        .into_values()
        .filter(|v| v.len() >= min_size)
        .map(|members| {
            let mut group_max = 0u32;
            for a in 0..members.len() {
                for b in (a + 1)..members.len() {
                    group_max = group_max.max(hamming_distance(
                        entries[members[a]].1,
                        entries[members[b]].1,
                    ));
                }
            }
            let kind = if group_max <= DUPLICATE_HAMMING_THRESHOLD {
                SimilarGroupKind::Duplicate
            } else {
                SimilarGroupKind::Burst
            };
            let mut photo_indices: Vec<usize> = members.iter().map(|&idx| entries[idx].0).collect();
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
