use crate::models::{
    PhotoRecord, SmartCollectionRule, SmartMatchMode, SmartRuleField, SmartRuleOp,
};
use crate::raw::is_raw_extension;

/// Evaluates a single `SmartCollectionRule` against a `PhotoRecord`.
pub fn photo_matches_rule(photo: &PhotoRecord, rule: &SmartCollectionRule) -> bool {
    let val_trimmed = rule.value.trim();
    let val_lower = val_trimmed.to_ascii_lowercase();

    match rule.field {
        SmartRuleField::Rating => {
            let rating = photo.rating as i32;
            match rule.op {
                SmartRuleOp::Eq => val_trimmed.parse::<i32>().is_ok_and(|v| rating == v),
                SmartRuleOp::Neq => val_trimmed.parse::<i32>().is_ok_and(|v| rating != v),
                SmartRuleOp::Gte => val_trimmed.parse::<i32>().is_ok_and(|v| rating >= v),
                SmartRuleOp::Lte => val_trimmed.parse::<i32>().is_ok_and(|v| rating <= v),
                SmartRuleOp::Contains => {
                    !val_trimmed.is_empty() && rating.to_string().contains(val_trimmed)
                }
            }
        }
        SmartRuleField::Flag => match_string_field(photo.flag.as_str(), rule.op, &val_lower),
        SmartRuleField::ColorLabel => {
            match_string_field(photo.color_label.as_str(), rule.op, &val_lower)
        }
        SmartRuleField::Format => {
            let fmt_lower = photo.format.to_ascii_lowercase();
            if val_lower == "raw" {
                let is_raw = is_raw_extension(&fmt_lower);
                match rule.op {
                    SmartRuleOp::Eq | SmartRuleOp::Contains => is_raw,
                    SmartRuleOp::Neq => !is_raw,
                    SmartRuleOp::Gte | SmartRuleOp::Lte => false,
                }
            } else {
                match_string_field(&fmt_lower, rule.op, &val_lower)
            }
        }
        SmartRuleField::HasEdits => {
            let actual = photo.edits.has_edits();
            let target = match val_lower.as_str() {
                "true" | "1" | "yes" => true,
                "false" | "0" | "no" => false,
                _ => return false,
            };
            match rule.op {
                SmartRuleOp::Eq | SmartRuleOp::Contains => actual == target,
                SmartRuleOp::Neq => actual != target,
                SmartRuleOp::Gte | SmartRuleOp::Lte => false,
            }
        }
        SmartRuleField::Keyword => {
            if val_lower.is_empty() {
                return match rule.op {
                    SmartRuleOp::Eq => photo.keywords.is_empty(),
                    SmartRuleOp::Neq => !photo.keywords.is_empty(),
                    _ => false,
                };
            }
            let needle = val_trimmed.to_lowercase();
            match rule.op {
                SmartRuleOp::Eq => photo.keywords.iter().any(|kw| kw.to_lowercase() == needle),
                SmartRuleOp::Neq => !photo.keywords.iter().any(|kw| kw.to_lowercase() == needle),
                SmartRuleOp::Contains => photo
                    .keywords
                    .iter()
                    .any(|kw| kw.to_lowercase().contains(&needle)),
                SmartRuleOp::Gte | SmartRuleOp::Lte => false,
            }
        }
        SmartRuleField::CameraModel => {
            let model = photo
                .exif
                .camera_model
                .as_deref()
                .unwrap_or("")
                .to_lowercase();
            match_string_field(&model, rule.op, &val_trimmed.to_lowercase())
        }
        SmartRuleField::FileName => {
            let name = photo.file_name.to_lowercase();
            match_string_field(&name, rule.op, &val_trimmed.to_lowercase())
        }
    }
}

/// Evaluates all rules of a Smart Collection against a `PhotoRecord` using `match_mode`.
pub fn photo_matches_smart_collection(
    photo: &PhotoRecord,
    match_mode: SmartMatchMode,
    rules: &[SmartCollectionRule],
) -> bool {
    if rules.is_empty() {
        return false;
    }
    match match_mode {
        SmartMatchMode::All => rules.iter().all(|r| photo_matches_rule(photo, r)),
        SmartMatchMode::Any => rules.iter().any(|r| photo_matches_rule(photo, r)),
    }
}

fn match_string_field(actual_lower: &str, op: SmartRuleOp, target_lower: &str) -> bool {
    match op {
        SmartRuleOp::Eq => actual_lower == target_lower,
        SmartRuleOp::Neq => actual_lower != target_lower,
        SmartRuleOp::Contains => !target_lower.is_empty() && actual_lower.contains(target_lower),
        SmartRuleOp::Gte => actual_lower >= target_lower,
        SmartRuleOp::Lte => actual_lower <= target_lower,
    }
}
