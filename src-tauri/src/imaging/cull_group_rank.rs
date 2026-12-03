//! Within-Group Relative Ranking & Annotation for Duplicate/Burst Culling (`v0.62.0`).
//!
//! Because siblings in a duplicate or burst group share the same scene, lens, and lighting,
//! ranking frames relative to the group median cancels out bokeh and foliage bias cleanly and
//! avoids manufacturing fake winners on ties or penalizing unsharpened 14-bit RAWs against JPEGs.

use std::collections::HashMap;

use crate::models::catalog_tools::{
    DuplicateGroup, DuplicatePhotoAssessment, PhotoQualityTag, QualityTagSeverity,
};
use crate::models::{Flag, PhotoRecord};

fn push_relative_tag(
    tags: &mut Vec<PhotoQualityTag>,
    id: &str,
    label: &str,
    severity: QualityTagSeverity,
    detail: Option<String>,
) {
    if tags.iter().any(|t| t.id == id) {
        return;
    }
    tags.push(PhotoQualityTag {
        id: id.to_string(),
        label: label.to_string(),
        severity,
        detail,
    });
}

#[inline]
fn effective_group_sharpness(a: &DuplicatePhotoAssessment, mixed_raw_jpeg: bool) -> u8 {
    // In mixed RAW+JPEG pairs, camera JPEGs carry baked-in sharpening while 14-bit linear
    // Bayer RAWs are unsharpened; apply +16 compensation consistently across median, lead,
    // and drop calculations so RAW masters are never unfairly penalized against their JPEGs.
    if mixed_raw_jpeg && a.is_raw && a.sensor_verified {
        a.sharpness_score.saturating_add(16).min(100)
    } else {
        a.sharpness_score
    }
}

/// Sorts a duplicate/burst group by within-group relative quality (`v0.62.0`), updates
/// `group.best_photo_id`, populates `group.assessments` in matching order, and adds calm
/// relative badges (`Best`, `Sharpest`, `Softer`, `RAW` only in mixed groups) plus concise
/// `relative_note` explanations.
pub fn sort_and_annotate_group(
    group: &mut DuplicateGroup,
    photo_by_id: &HashMap<&str, &PhotoRecord>,
    assessed: &HashMap<String, DuplicatePhotoAssessment>,
) {
    if group.photo_ids.is_empty() {
        return;
    }
    let flag_rank = |f: Flag| -> u8 {
        match f {
            Flag::Pick => 2,
            Flag::None => 1,
            Flag::Reject => 0,
        }
    };

    let has_raw = group
        .photo_ids
        .iter()
        .any(|pid| assessed.get(pid).map(|a| a.is_raw).unwrap_or(false));
    let has_non_raw = group
        .photo_ids
        .iter()
        .any(|pid| assessed.get(pid).map(|a| !a.is_raw).unwrap_or(false));
    let mixed_raw_jpeg = has_raw && has_non_raw;

    let mut sharp_vals: Vec<u8> = group
        .photo_ids
        .iter()
        .filter_map(|pid| {
            assessed
                .get(pid)
                .map(|a| effective_group_sharpness(a, mixed_raw_jpeg))
        })
        .collect();
    sharp_vals.sort_unstable();
    let med_sharp = if sharp_vals.is_empty() {
        0
    } else {
        sharp_vals[sharp_vals.len() / 2]
    };

    // Unassessed/corrupt photos get i32::MIN so they NEVER outrank assessed photos (P0-6).
    let rank_key = |pid: &str| -> i32 {
        let Some(a) = assessed.get(pid) else {
            return i32::MIN;
        };
        let eff_sharp = effective_group_sharpness(a, mixed_raw_jpeg) as i32;
        let sharp_rel = (eff_sharp - med_sharp as i32).clamp(-25, 25);
        let raw_bonus = if mixed_raw_jpeg && a.is_raw { 8 } else { 0 };
        (a.quality_score as i32) * 2 + sharp_rel + raw_bonus
    };

    group.photo_ids.sort_by(|a, b| {
        let aa = assessed.get(a);
        let ab = assessed.get(b);
        let ka = rank_key(a);
        let kb = rank_key(b);
        let pa = photo_by_id.get(a.as_str()).copied();
        let pb = photo_by_id.get(b.as_str()).copied();

        let qa = aa.map(|x| x.quality_score).unwrap_or(0);
        let qb = ab.map(|x| x.quality_score).unwrap_or(0);
        let sa = aa
            .map(|x| effective_group_sharpness(x, mixed_raw_jpeg))
            .unwrap_or(0);
        let sb = ab
            .map(|x| effective_group_sharpness(x, mixed_raw_jpeg))
            .unwrap_or(0);
        let ra = aa.map(|x| u8::from(x.is_raw)).unwrap_or(0);
        let rb = ab.map(|x| u8::from(x.is_raw)).unwrap_or(0);
        let vca = pa.map(|p| u8::from(p.is_virtual_copy)).unwrap_or(0);
        let vcb = pb.map(|p| u8::from(p.is_virtual_copy)).unwrap_or(0);
        let mpa = pa
            .map(|p| (p.width as u64) * (p.height as u64))
            .unwrap_or(0);
        let mpb = pb
            .map(|p| (p.width as u64) * (p.height as u64))
            .unwrap_or(0);
        let fa = pa.map(|p| flag_rank(p.flag)).unwrap_or(1);
        let fb = pb.map(|p| flag_rank(p.flag)).unwrap_or(1);
        let rata = pa.map(|p| p.rating).unwrap_or(0);
        let ratb = pb.map(|p| p.rating).unwrap_or(0);

        u8::from(ab.is_some())
            .cmp(&u8::from(aa.is_some()))
            .then_with(|| kb.cmp(&ka))
            .then_with(|| qb.cmp(&qa))
            .then_with(|| sb.cmp(&sa))
            .then_with(|| rb.cmp(&ra))
            .then_with(|| vca.cmp(&vcb))
            .then_with(|| mpb.cmp(&mpa))
            .then_with(|| fb.cmp(&fa))
            .then_with(|| ratb.cmp(&rata))
            .then_with(|| a.cmp(b))
    });

    group.best_photo_id = group.photo_ids[0].clone();
    let best_ass = assessed.get(&group.photo_ids[0]);
    let best_viable = best_ass
        .map(|b| {
            b.quality_score >= 55 && !matches!(b.focus_verdict.as_str(), "blurry" | "motionBlurred")
        })
        .unwrap_or(false);
    let best_eff_sharp = best_ass
        .map(|b| effective_group_sharpness(b, mixed_raw_jpeg))
        .unwrap_or(0);
    let runner_up = group.photo_ids.get(1).and_then(|pid| assessed.get(pid));

    let mut ordered_assessments = Vec::with_capacity(group.photo_ids.len());
    for (idx, pid) in group.photo_ids.iter().enumerate() {
        let Some(mut item) = assessed.get(pid).cloned() else {
            continue;
        };
        item.tags.retain(|t| {
            !matches!(
                t.id.as_str(),
                "top_pick" | "sharpest" | "softer" | "raw_master"
            )
        });
        item.relative_note = None;

        let item_eff_sharp = effective_group_sharpness(&item, mixed_raw_jpeg);

        if idx == 0 && best_viable {
            let lead_q = runner_up
                .map(|r| item.quality_score as i32 - r.quality_score as i32)
                .unwrap_or(10);
            let lead_sharp = runner_up
                .map(|r| {
                    item_eff_sharp as i32 - effective_group_sharpness(r, mixed_raw_jpeg) as i32
                })
                .unwrap_or(0);
            let raw_beats_jpeg_pair = runner_up
                .map(|r| mixed_raw_jpeg && item.is_raw && !r.is_raw)
                .unwrap_or(false);
            let is_tie = runner_up.is_some()
                && lead_q.abs() <= 2
                && lead_sharp.abs() <= 4
                && !raw_beats_jpeg_pair;

            if is_tie {
                item.relative_note = Some("Close tie — pick expression".to_string());
                item.tags.insert(
                    0,
                    PhotoQualityTag {
                        id: "top_pick".to_string(),
                        label: "Best".to_string(),
                        severity: QualityTagSeverity::Positive,
                        detail: Some(
                            "Tied for highest technical quality in this group".to_string(),
                        ),
                    },
                );
            } else if lead_sharp >= 5 && item_eff_sharp >= 58 {
                item.relative_note = Some(format!("+{} sharper than #2", lead_sharp));
                item.tags.insert(
                    0,
                    PhotoQualityTag {
                        id: "sharpest".to_string(),
                        label: "Sharpest".to_string(),
                        severity: QualityTagSeverity::Positive,
                        detail: Some(format!(
                            "Clearly sharpest frame in group (+{} vs #2)",
                            lead_sharp
                        )),
                    },
                );
            } else {
                item.relative_note = Some("Best in group".to_string());
                item.tags.insert(
                    0,
                    PhotoQualityTag {
                        id: "top_pick".to_string(),
                        label: "Best".to_string(),
                        severity: QualityTagSeverity::Positive,
                        detail: Some("Highest technical quality in this group".to_string()),
                    },
                );
            }
        } else if idx > 0 && best_viable && best_eff_sharp >= 45 {
            // Compare strictly against #1 Best (never an unrelated #2 frame!)
            let drop = best_eff_sharp.saturating_sub(item_eff_sharp);
            if drop >= 12 {
                item.relative_note = Some(format!("-{} softer than Best", drop));
                if !item
                    .tags
                    .iter()
                    .any(|t| t.id == "blurry" || t.id == "motion_blur")
                {
                    push_relative_tag(
                        &mut item.tags,
                        "softer",
                        "Softer",
                        QualityTagSeverity::Warn,
                        Some(format!(
                            "Sharpness {} vs group best {}",
                            item_eff_sharp, best_eff_sharp
                        )),
                    );
                }
            }
        }

        if mixed_raw_jpeg && item.is_raw {
            push_relative_tag(
                &mut item.tags,
                "raw_master",
                "RAW",
                QualityTagSeverity::Neutral,
                Some("Camera RAW master (paired with JPEG in group)".to_string()),
            );
        }

        ordered_assessments.push(item);
    }
    group.assessments = ordered_assessments;
}
