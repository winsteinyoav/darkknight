//! Auto-Exposure-Bracketing (AEB) sequence detection for `darkknight_lib::sdk`.
//!
//! Clusters rapid-fire exposure brackets using exposure-invariant `dHash` structural
//! similarity (deliberately omitting color-histogram chroma vetoes because `-2..+2 EV`
//! clipping alters highlight saturation) combined with temporal adjacency and a minimum
//! linear-light EV spread threshold so same-exposure bursts are never misclassified.

use std::cmp::Ordering;
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::imaging::perceptual_hash::{fingerprint_hamming_distance, PerceptualFingerprint};

const DEFAULT_BRACKET_MAX_HAMMING: u32 = 14;
const DEFAULT_BRACKET_MAX_GAP_SECS: i64 = 15;
const DEFAULT_BRACKET_MIN_EV_SPREAD: f32 = 1.2;
const DEFAULT_BRACKET_MIN_FRAME_COUNT: usize = 2;
const MAX_ASPECT_RATIO_FACTOR: f32 = 1.25;

/// Configuration for [`Catalog::detect_exposure_brackets`](crate::sdk::Catalog::detect_exposure_brackets).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct BracketConfig {
    /// Maximum perceptual dHash Hamming distance (`0..=64`) to link bracketed exposures (default `14`).
    pub max_hamming_distance: u32,
    /// Maximum capture timestamp gap in seconds between linked bracket frames (default `15`).
    pub max_gap_secs: i64,
    /// When `true`, frames without parseable capture timestamps are excluded from grouping (default `false`).
    pub require_timestamps: bool,
    /// Minimum total `max_ev - min_ev` spread in photographic stops required to classify a
    /// cluster as an AEB bracket rather than a same-exposure burst (default `1.2`).
    pub min_ev_spread: f32,
    /// Minimum number of frames required to form an exposure bracket group (default `2`).
    pub min_frame_count: usize,
}

impl Default for BracketConfig {
    fn default() -> Self {
        Self {
            max_hamming_distance: DEFAULT_BRACKET_MAX_HAMMING,
            max_gap_secs: DEFAULT_BRACKET_MAX_GAP_SECS,
            require_timestamps: false,
            min_ev_spread: DEFAULT_BRACKET_MIN_EV_SPREAD,
            min_frame_count: DEFAULT_BRACKET_MIN_FRAME_COUNT,
        }
    }
}

/// A single exposure frame within a detected [`ExposureBracketGroup`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BracketFrame {
    pub photo_id: String,
    pub file_name: String,
    pub global_exposure_ev: f32,
    pub ev_offset_from_base: f32,
    pub is_base_frame: bool,
}

/// A detected Auto-Exposure-Bracketing (AEB) group sorted dark-to-bright by `global_exposure_ev`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExposureBracketGroup {
    pub frames: Vec<BracketFrame>,
    pub base_photo_id: String,
    pub ev_spread: f32,
    pub max_internal_hamming: u32,
}

/// Precomputed per-photo inputs consumed by [`detect_brackets_from_entries`].
#[derive(Debug, Clone)]
pub(crate) struct BracketEntry {
    pub photo_id: String,
    pub file_name: String,
    pub fingerprint: PerceptualFingerprint,
    pub global_exposure_ev: f32,
    pub capture_epoch_secs: Option<i64>,
}

struct DisjointSet {
    parent: Vec<usize>,
}

impl DisjointSet {
    fn new(len: usize) -> Self {
        Self {
            parent: (0..len).collect(),
        }
    }

    fn find(&mut self, mut x: usize) -> usize {
        while self.parent[x] != x {
            let p = self.parent[x];
            self.parent[x] = self.parent[p];
            x = p;
        }
        x
    }

    fn union(&mut self, a: usize, b: usize) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra != rb {
            let (dst, src) = (ra.min(rb), ra.max(rb));
            self.parent[src] = dst;
        }
    }
}

#[inline]
fn sanitize_ev(ev: f32) -> f32 {
    if ev.is_finite() {
        ev
    } else {
        0.0
    }
}

#[inline]
fn aspect_compatible(a: &PerceptualFingerprint, b: &PerceptualFingerprint) -> bool {
    let ar_a = a.aspect_ratio.max(1e-3);
    let ar_b = b.aspect_ratio.max(1e-3);
    (ar_a.max(ar_b) / ar_a.min(ar_b)) <= MAX_ASPECT_RATIO_FACTOR
}

#[inline]
fn timestamps_compatible(a: Option<i64>, b: Option<i64>, max_gap: u64, require_ts: bool) -> bool {
    match (a, b) {
        (Some(ta), Some(tb)) => ta.abs_diff(tb) <= max_gap,
        _ => !require_ts,
    }
}

fn pick_base_index(entries: &[BracketEntry], sorted_members: &[usize]) -> usize {
    let len = sorted_members.len();
    let median_ev = if len % 2 == 1 {
        sanitize_ev(entries[sorted_members[len / 2]].global_exposure_ev)
    } else {
        let lo = sanitize_ev(entries[sorted_members[len / 2 - 1]].global_exposure_ev);
        let hi = sanitize_ev(entries[sorted_members[len / 2]].global_exposure_ev);
        0.5 * (lo + hi)
    };

    let mut best_pos = 0usize;
    for (pos, &idx) in sorted_members.iter().enumerate().skip(1) {
        let best_idx = sorted_members[best_pos];
        let cand_ev = sanitize_ev(entries[idx].global_exposure_ev);
        let best_ev = sanitize_ev(entries[best_idx].global_exposure_ev);
        let ord = (cand_ev - median_ev)
            .abs()
            .total_cmp(&(best_ev - median_ev).abs())
            .then_with(|| cand_ev.abs().total_cmp(&best_ev.abs()))
            .then_with(|| entries[idx].photo_id.cmp(&entries[best_idx].photo_id));
        if ord == Ordering::Less {
            best_pos = pos;
        }
    }
    best_pos
}

/// Clusters precomputed catalog entries into Auto-Exposure-Bracketing groups using single-linkage
/// structural `dHash` clustering (without chroma veto) + temporal adjacency + EV-spread gating.
pub(crate) fn detect_brackets_from_entries(
    entries: &[BracketEntry],
    config: BracketConfig,
) -> Vec<ExposureBracketGroup> {
    let min_frames = config.min_frame_count.max(2);
    let n = entries.len();
    if n < min_frames {
        return Vec::new();
    }

    let max_hamming = config.max_hamming_distance.min(64);
    let max_gap = config.max_gap_secs.max(0) as u64;
    let min_spread = if config.min_ev_spread.is_finite() {
        config.min_ev_spread.max(0.0)
    } else {
        DEFAULT_BRACKET_MIN_EV_SPREAD
    };

    let mut hamming_mat = vec![64u32; n * n];
    let mut dsu = DisjointSet::new(n);

    for (i, entry_i) in entries.iter().enumerate() {
        hamming_mat[i * n + i] = 0;
        for (offset, entry_j) in entries[(i + 1)..].iter().enumerate() {
            let j = i + 1 + offset;
            let h = if aspect_compatible(&entry_i.fingerprint, &entry_j.fingerprint) {
                fingerprint_hamming_distance(&entry_i.fingerprint, &entry_j.fingerprint)
            } else {
                64
            };
            hamming_mat[i * n + j] = h;
            hamming_mat[j * n + i] = h;

            if h <= max_hamming
                && timestamps_compatible(
                    entry_i.capture_epoch_secs,
                    entry_j.capture_epoch_secs,
                    max_gap,
                    config.require_timestamps,
                )
            {
                dsu.union(i, j);
            }
        }
    }

    let mut clusters: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for idx in 0..n {
        let root = dsu.find(idx);
        clusters.entry(root).or_default().push(idx);
    }

    let mut groups: Vec<ExposureBracketGroup> = Vec::new();
    for mut members in clusters.into_values() {
        if members.len() < min_frames {
            continue;
        }
        members.sort_by(|&a, &b| {
            let ev_a = sanitize_ev(entries[a].global_exposure_ev);
            let ev_b = sanitize_ev(entries[b].global_exposure_ev);
            ev_a.total_cmp(&ev_b)
                .then_with(|| entries[a].photo_id.cmp(&entries[b].photo_id))
        });

        let min_ev = sanitize_ev(entries[members[0]].global_exposure_ev);
        let max_ev = sanitize_ev(entries[members[members.len() - 1]].global_exposure_ev);
        let ev_spread = (max_ev - min_ev).max(0.0);
        if ev_spread < min_spread {
            continue;
        }

        let mut max_internal_hamming = 0u32;
        for (a_pos, &ma) in members.iter().enumerate() {
            for &mb in &members[(a_pos + 1)..] {
                max_internal_hamming = max_internal_hamming.max(hamming_mat[ma * n + mb]);
            }
        }

        let base_pos = pick_base_index(entries, &members);
        let base_idx = members[base_pos];
        let base_ev = sanitize_ev(entries[base_idx].global_exposure_ev);
        let base_photo_id = entries[base_idx].photo_id.clone();

        let frames: Vec<BracketFrame> = members
            .iter()
            .enumerate()
            .map(|(pos, &idx)| {
                let ev = sanitize_ev(entries[idx].global_exposure_ev);
                BracketFrame {
                    photo_id: entries[idx].photo_id.clone(),
                    file_name: entries[idx].file_name.clone(),
                    global_exposure_ev: ev,
                    ev_offset_from_base: if pos == base_pos { 0.0 } else { ev - base_ev },
                    is_base_frame: pos == base_pos,
                }
            })
            .collect();

        groups.push(ExposureBracketGroup {
            frames,
            base_photo_id,
            ev_spread,
            max_internal_hamming,
        });
    }

    groups.sort_by(|a, b| a.base_photo_id.cmp(&b.base_photo_id));
    groups
}
