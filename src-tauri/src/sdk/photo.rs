//! Per-photo inspection, cached quality metrics, culling, non-destructive editing, and export.

use std::path::{Path, PathBuf};

use image::imageops::FilterType;
use image::DynamicImage;

use crate::imaging::auto_adjust::{
    compute_auto_adjust_styled_dynamic, compute_auto_tone, AutoStyle,
};
use crate::imaging::exposure_analysis::{ExposureAnalysis, ExposureVerdict};
use crate::imaging::focus_analysis::{FocusAnalysis, FocusVerdict};
use crate::imaging::lens_profiles::{match_lens_profile_with_options, ResolvedLensCorrection};
use crate::imaging::lensfun::parse_lensfun_xml;
use crate::imaging::photo_metrics::{
    analyze_dynamic_image_metrics, PhotoHistogram, PhotoMetrics, SceneClass,
};
use crate::imaging::{
    compute_fingerprint_image, dhash_to_hex, encode_jpeg_bytes, export_photo_file,
    fingerprint_chroma_distance, fingerprint_hamming_distance, is_cache_entry_fresh,
    open_analysis_image, open_dynamic_image, preview_cache_paths, resize_down_only_owned,
    resolve_builtin_lens_profile_with_options, similarity_pct_from_hamming, PerceptualFingerprint,
    PREVIEW_MAX_EDGE,
};
use crate::models::{
    ColorLabel, EditSettings, ExifData, ExportBorderOptions, ExportColorSpace, ExportFormat,
    ExportOptions, ExportResult, ExportWatermark, Flag, IptcMetadata, Lut3dSettings,
    OutputSharpeningOptions, PhotoMetadataPatch, PhotoRecord,
};
use crate::sdk::auto_straighten::detect_auto_straighten_angle;
use crate::sdk::reports::AutoStraightenResult;

#[inline]
fn clamp_slider(value: f64, min: f64, max: f64) -> f64 {
    if value.is_finite() {
        value.clamp(min, max)
    } else {
        0.0
    }
}

fn diff_keywords(source: &[String], baseline: &[String]) -> Vec<String> {
    source
        .iter()
        .filter(|kw| !baseline.iter().any(|b| b.eq_ignore_ascii_case(kw)))
        .cloned()
        .collect()
}

/// Configuration for [`Photo::export`].
#[derive(Debug, Clone, PartialEq)]
pub struct ExportConfig {
    pub output_path: PathBuf,
    pub format: ExportFormat,
    pub quality: u8,
    pub max_edge: Option<u32>,
    pub include_exif: bool,
    pub color_space: ExportColorSpace,
    pub output_sharpening: Option<OutputSharpeningOptions>,
    pub watermark: Option<ExportWatermark>,
    pub border: Option<ExportBorderOptions>,
}

impl Default for ExportConfig {
    fn default() -> Self {
        Self {
            output_path: PathBuf::new(),
            format: ExportFormat::Jpeg,
            quality: 92,
            max_edge: None,
            include_exif: true,
            color_space: ExportColorSpace::Srgb,
            output_sharpening: None,
            watermark: None,
            border: None,
        }
    }
}

macro_rules! impl_export_builders {
    (ctors: $([$n:ident, $fmt:expr]),*; opts: $([$on:ident, $of:ident, $ot:ty]),*; vals: $([$vn:ident, $vf:ident, $vt:ty]),*) => {
        $(pub fn $n(output_path: impl Into<PathBuf>) -> Self {
            Self { output_path: output_path.into(), format: $fmt, ..Self::default() }
        })*
        $(pub fn $on(mut self, value: $ot) -> Self { self.$of = Some(value); self })*
        $(pub fn $vn(mut self, value: $vt) -> Self { self.$vf = value; self })*
    };
}

impl ExportConfig {
    impl_export_builders!(
        ctors: [jpeg, ExportFormat::Jpeg], [png, ExportFormat::Png], [webp, ExportFormat::Webp], [avif, ExportFormat::Avif], [tiff16, ExportFormat::Tiff16], [tiff32f, ExportFormat::Tiff32f], [ultrahdr_jpeg, ExportFormat::UltraHdrJpeg], [hdr_avif, ExportFormat::HdrAvif];
        opts: [with_output_sharpening, output_sharpening, OutputSharpeningOptions], [with_watermark, watermark, ExportWatermark], [with_border, border, ExportBorderOptions];
        vals: [with_color_space, color_space, ExportColorSpace], [with_include_exif, include_exif, bool]
    );
    pub fn with_quality(mut self, quality: u8) -> Self {
        self.quality = quality.clamp(1, 100);
        self
    }
    pub fn with_max_edge(mut self, max_edge: u32) -> Self {
        self.max_edge = (max_edge > 0).then(|| max_edge.max(16));
        self
    }
}

/// Handle to a single catalog photo supporting lazy quality metrics, culling, and non-destructive edits.
#[derive(Debug, Clone)]
pub struct Photo {
    record: PhotoRecord,
    original: PhotoRecord,
    cache_dir: PathBuf,
    cached_metrics: Option<PhotoMetrics>,
    cached_fingerprint: Option<PerceptualFingerprint>,
    removed: bool,
}

macro_rules! impl_photo_accessors {
    (
        ref: $([$rn:ident, $rf:ident, $rt:ty]),*;
        opt_str: $([$on:ident, $of:ident]),*;
        exif_str: $([$esn:ident, $esf:ident]),*;
        exif_copy: $([$ecn:ident, $ecf:ident, $ect:ty]),*;
        copy: $([$cn:ident, $cf:ident, $ct:ty]),*;
        metric: $([$mn:ident, $mf:ident]),*;
        sub_metric: $([$smn:ident, $sg1:ident, $sg2:ident, $smt:ty]),*;
        slider: $([$sg:ident, $ss:ident, $sf:ident, $lo:expr, $hi:expr]),*;
        flag_fn: $([$fn_name:ident, $flag_val:expr]),*;
        rec_set: $([$rsn:ident, $rsf:ident, $rst:ty]),*
    ) => {
        $(pub fn $rn(&self) -> $rt { &self.record.$rf })*
        $(pub fn $on(&self) -> Option<&str> { self.record.$of.as_deref() })*
        $(pub fn $esn(&self) -> Option<&str> { self.record.exif.$esf.as_deref() })*
        $(pub fn $ecn(&self) -> Option<$ect> { self.record.exif.$ecf })*
        $(pub fn $cn(&self) -> $ct { self.record.$cf })*
        $(pub fn $mn(&mut self) -> Result<f64, String> { Ok(self.metrics()?.$mf) })*
        $(pub fn $smn(&mut self) -> Result<$smt, String> { Ok(self.metrics()?.$sg1.$sg2) })*
        $(
            pub fn $sg(&self) -> f64 { self.record.edits.$sf }
            pub fn $ss(&mut self, value: f64) -> &mut Self {
                self.record.edits.$sf = clamp_slider(value, $lo, $hi);
                self
            }
        )*
        $(pub fn $fn_name(&mut self) -> &mut Self { self.set_flag($flag_val) })*
        $(pub fn $rsn(&mut self, value: $rst) -> &mut Self { self.record.$rsf = value; self })*
    };
}

impl Photo {
    pub(crate) fn from_record(record: PhotoRecord, cache_dir: PathBuf) -> Self {
        Self {
            original: record.clone(),
            record,
            cache_dir,
            cached_metrics: None,
            cached_fingerprint: None,
            removed: false,
        }
    }

    impl_photo_accessors!(
        ref: [id, id, &str], [file_path, file_path, &str], [file_name, file_name, &str],
             [format, format, &str], [exif, exif, &ExifData], [keywords, keywords, &[String]],
             [edits, edits, &EditSettings];
        opt_str: [captured_at, captured_at], [stack_id, stack_id];
        exif_str: [camera_make, camera_make], [camera_model, camera_model],
                  [lens_model, lens], [shutter_speed, shutter_speed];
        exif_copy: [focal_length_mm, focal_length, f64], [aperture, aperture, f64], [iso, iso, u32];
        copy: [width, width, u32], [height, height, u32], [flag, flag, Flag],
              [rating, rating, u8], [color_label, color_label, ColorLabel];
        metric: [sharpness, sharpness], [blurriness, blurriness], [overexposed, overexposed_pct],
                [underexposed, underexposed_pct], [brightness, brightness],
                [contrast_score, contrast_score], [noise_level, noise_level];
        sub_metric: [subject_sharpness, focus, subject_sharpness, f64],
                    [native_patch_sharpness, focus, native_patch_sharpness, f64],
                    [focus_confidence, focus, focus_confidence, f64],
                    [focus_verdict, focus, verdict, FocusVerdict],
                    [back_focus_suspect, focus, back_focus_suspect, bool],
                    [motion_blur, focus, motion_blur_score, f64],
                    [blown_highlights, exposure, blown_highlights_pct, f64],
                    [subject_blown_highlights, exposure, subject_blown_pct, f64],
                    [saturated_channel_clip, exposure, saturated_channel_clip_pct, f64],
                    [subject_exposure_ev, exposure, subject_exposure_ev, f64],
                    [exposure_verdict, exposure, verdict, ExposureVerdict],
                    [crushed_shadows, exposure, crushed_shadows_pct, f64],
                    [dynamic_range_stops, exposure, dynamic_range_stops, f64];
        slider: [exposure, set_exposure, exposure, -5.0, 5.0], [contrast, set_contrast, contrast, -100.0, 100.0],
                [highlights, set_highlights, highlights, -100.0, 100.0], [shadows, set_shadows, shadows, -100.0, 100.0],
                [whites, set_whites, whites, -100.0, 100.0], [blacks, set_blacks, blacks, -100.0, 100.0],
                [temperature, set_temperature, temperature, -100.0, 100.0], [tint, set_tint, tint, -100.0, 100.0],
                [vibrance, set_vibrance, vibrance, -100.0, 100.0], [saturation, set_saturation, saturation, -100.0, 100.0],
                [texture, set_texture, texture, -100.0, 100.0], [clarity, set_clarity, clarity, -100.0, 100.0],
                [dehaze, set_dehaze, dehaze, -100.0, 100.0], [noise_reduction, set_noise_reduction, nr_luminance, 0.0, 100.0],
                [sharpness_edit, set_sharpness_edit, sharpness, 0.0, 100.0], [halation_amount, set_halation_amount, halation_amount, 0.0, 100.0],
                [straighten, set_straighten, straighten, -45.0, 45.0];
        flag_fn: [pick, Flag::Pick], [reject, Flag::Reject], [unflag, Flag::None];
        rec_set: [set_flag, flag, Flag], [set_color_label, color_label, ColorLabel]
    );

    pub fn iptc(&self) -> Option<&IptcMetadata> {
        self.record.iptc.as_ref()
    }
    pub fn is_edited(&self) -> bool {
        self.record.edits.has_edits()
    }
    pub fn is_removed(&self) -> bool {
        self.removed
    }
    pub fn record(&self) -> &PhotoRecord {
        &self.record
    }
    pub fn edits_mut(&mut self) -> &mut EditSettings {
        &mut self.record.edits
    }
    pub fn rate(&mut self, stars: u8) -> &mut Self {
        self.record.rating = stars.min(5);
        self
    }
    pub fn remove_from_catalog(&mut self) -> &mut Self {
        self.removed = true;
        self
    }
    pub fn night_denoise(&self) -> bool {
        self.record.edits.nr_night_mode
    }
    pub fn set_night_denoise(&mut self, enabled: bool) -> &mut Self {
        self.record.edits.nr_night_mode = enabled;
        self
    }
    pub fn reset_edits(&mut self) -> &mut Self {
        self.record.edits = EditSettings::default();
        self
    }

    fn load_analysis_image(&self) -> Result<DynamicImage, String> {
        let source = Path::new(&self.record.file_path);
        let (jpg_preview, png_preview) = preview_cache_paths(&self.cache_dir, &self.record.id);
        for candidate in [&jpg_preview, &png_preview] {
            if is_cache_entry_fresh(candidate, source) {
                if let Ok(img) = open_dynamic_image(candidate) {
                    return Ok(img);
                }
            }
        }
        open_analysis_image(source)
    }

    pub(crate) fn precompute_analysis(&mut self) -> bool {
        if self.cached_metrics.is_some() && self.cached_fingerprint.is_some() {
            return true;
        }
        let Ok(img) = self.load_analysis_image() else {
            return false;
        };
        self.cached_metrics
            .get_or_insert_with(|| analyze_dynamic_image_metrics(&img));
        self.cached_fingerprint
            .get_or_insert_with(|| compute_fingerprint_image(&img));
        true
    }

    pub(crate) fn cached_fingerprint(&self) -> Option<PerceptualFingerprint> {
        self.cached_fingerprint
    }

    pub(crate) fn set_cached_fingerprint(&mut self, fp: PerceptualFingerprint) {
        self.cached_fingerprint = Some(fp);
    }

    /// Computes (or returns cached) multi-axis [`PerceptualFingerprint`] for this photo.
    pub fn fingerprint(&mut self) -> Result<PerceptualFingerprint, String> {
        if let Some(fp) = self.cached_fingerprint {
            return Ok(fp);
        }
        let fp = compute_fingerprint_image(&self.load_analysis_image()?);
        self.cached_fingerprint = Some(fp);
        Ok(fp)
    }

    pub(crate) fn ensure_dhash(&mut self) -> Result<u64, String> {
        Ok(self.fingerprint()?.h_hash)
    }

    /// Computes (or returns cached) technical quality metrics and histogram for this photo.
    pub fn metrics(&mut self) -> Result<&PhotoMetrics, String> {
        if self.cached_metrics.is_none() {
            let img = self.load_analysis_image()?;
            self.cached_fingerprint
                .get_or_insert_with(|| compute_fingerprint_image(&img));
            self.cached_metrics = Some(analyze_dynamic_image_metrics(&img));
        }
        Ok(self.cached_metrics.as_ref().expect("metrics populated"))
    }

    pub fn focus_analysis(&mut self) -> Result<FocusAnalysis, String> {
        Ok(self.metrics()?.focus.clone())
    }
    pub fn exposure_analysis(&mut self) -> Result<ExposureAnalysis, String> {
        Ok(self.metrics()?.exposure.clone())
    }
    pub fn is_blurry(&mut self, threshold: f64) -> Result<bool, String> {
        let focus = &self.metrics()?.focus;
        Ok(focus.focus_confidence >= 0.30 && focus.blurriness >= threshold)
    }
    pub fn has_shallow_dof(&mut self) -> Result<bool, String> {
        let focus = &self.metrics()?.focus;
        Ok(focus.bokeh_fraction >= 0.35 && focus.subject_sharpness >= 55.0)
    }
    pub fn is_overexposed(&mut self, threshold_pct: f64) -> Result<bool, String> {
        Ok(self.overexposed()? >= threshold_pct)
    }
    pub fn is_underexposed(&mut self, threshold_pct: f64) -> Result<bool, String> {
        let m = self.metrics()?;
        let verdict = m.exposure.verdict;
        Ok(verdict == ExposureVerdict::Underexposed
            || (!matches!(
                verdict,
                ExposureVerdict::IntentionalLowKey | ExposureVerdict::Silhouette
            ) && m.underexposed_pct >= threshold_pct))
    }
    pub fn scene_class(&mut self) -> Result<SceneClass, String> {
        Ok(self.metrics()?.scene)
    }
    pub fn histogram(&mut self) -> Result<PhotoHistogram, String> {
        Ok(self.metrics()?.histogram.clone())
    }
    pub fn dhash(&mut self) -> Result<u64, String> {
        self.ensure_dhash()
    }
    pub fn dhash_hex(&mut self) -> Result<String, String> {
        Ok(dhash_to_hex(self.dhash()?))
    }

    /// Returns perceptual similarity percentage (`0..=100`) using multi-axis fingerprint
    /// Hamming distance with spatial `(Cb, Cr)` chroma veto (`> 0.22` returns `0`).
    pub fn similarity_to(&mut self, other: &mut Photo) -> Result<u8, String> {
        let a = self.fingerprint()?;
        let b = other.fingerprint()?;
        if fingerprint_chroma_distance(&a, &b) > 0.22 {
            return Ok(0);
        }
        Ok(similarity_pct_from_hamming(fingerprint_hamming_distance(
            &a, &b,
        )))
    }

    /// Renders a downscaled in-memory JPEG of this photo (`max_edge` px, `quality` `1..=100`).
    pub fn preview_jpeg_bytes(&self, max_edge: u32, quality: u8) -> Result<Vec<u8>, String> {
        let edge = max_edge.max(16);
        let img = if edge <= PREVIEW_MAX_EDGE {
            self.load_analysis_image()?
        } else {
            open_dynamic_image(Path::new(&self.record.file_path))?
        };
        let resized = resize_down_only_owned(img, edge, FilterType::Triangle);
        encode_jpeg_bytes(&resized, quality.clamp(1, 100))
    }

    pub fn tag(&mut self, keyword: &str) -> &mut Self {
        let kw = keyword.trim();
        if !kw.is_empty()
            && !self
                .record
                .keywords
                .iter()
                .any(|k| k.eq_ignore_ascii_case(kw))
        {
            self.record.keywords.push(kw.to_string());
        }
        self
    }
    pub fn untag(&mut self, keyword: &str) -> &mut Self {
        let kw = keyword.trim();
        if !kw.is_empty() {
            self.record.keywords.retain(|k| !k.eq_ignore_ascii_case(kw));
        }
        self
    }

    /// Runs scene-aware auto-adjust (`strength` `0.0..=1.5`, [`AutoStyle::Balanced`]) and returns the detected [`SceneClass`].
    pub fn auto_adjust(&mut self, strength: f64) -> Result<SceneClass, String> {
        self.auto_adjust_with_style(strength, AutoStyle::Balanced)
    }

    /// Runs scene-aware auto-adjust with a photographic [`AutoStyle`] (`Balanced`, `Natural`, `Vivid`, `Filmic`, `Portrait`).
    pub fn auto_adjust_with_style(
        &mut self,
        strength: f64,
        style: AutoStyle,
    ) -> Result<SceneClass, String> {
        let img = self.load_analysis_image()?;
        self.cached_fingerprint
            .get_or_insert_with(|| compute_fingerprint_image(&img));
        let output = compute_auto_adjust_styled_dynamic(&img, &self.record.edits, strength, style);
        self.record.edits = output.edits.clamped();
        self.cached_metrics = Some(output.metrics);
        Ok(output.scene)
    }

    /// Runs histogram-driven Auto Tone preserving white balance and color presence sliders.
    pub fn auto_tone(&mut self) -> Result<&mut Self, String> {
        let metrics = self.metrics()?.clone();
        self.record.edits = compute_auto_tone(&metrics, &self.record.edits).clamped();
        Ok(self)
    }

    /// Detects dominant horizon / vertical tilt via 3×3 Sobel orientation histogram.
    /// When `apply` is `true` and `|angle_deg| >= 0.25`, stages `edits.straighten` for [`crate::sdk::Catalog::commit`].
    pub fn auto_straighten(&mut self, apply: bool) -> Result<AutoStraightenResult, String> {
        let img = self.load_analysis_image()?;
        let mut res = detect_auto_straighten_angle(&img);
        if apply && res.angle_deg.abs() >= 0.25 {
            self.record.edits.straighten = clamp_slider(f64::from(res.angle_deg), -15.0, 15.0);
            res.applied = true;
        }
        Ok(res)
    }

    fn aspect_ratio(&self) -> Option<f64> {
        (self.record.width > 0 && self.record.height > 0)
            .then(|| self.record.width as f64 / self.record.height as f64)
    }

    fn apply_resolved_lens(&mut self, resolved: ResolvedLensCorrection) -> ResolvedLensCorrection {
        self.record.edits.lens_distortion = resolved.lens_distortion;
        self.record.edits.lens_distortion_k2 = resolved.lens_distortion_k2;
        self.record.edits.lens_vignette = resolved.lens_vignette;
        self.record.edits.lens_chromatic_aberration = resolved.lens_chromatic_aberration;
        self.record.edits.lens_constrain_crop = true;
        resolved
    }

    /// Matches EXIF lens + focal length + aperture + aspect ratio against DarkKnight's curated + worldwide Lensfun DB and applies corrections.
    pub fn auto_lens_profile(&mut self) -> Option<ResolvedLensCorrection> {
        let resolved = resolve_builtin_lens_profile_with_options(
            self.record.exif.lens.as_deref()?,
            self.record.exif.focal_length,
            self.record.exif.aperture,
            self.aspect_ratio(),
        )?;
        Some(self.apply_resolved_lens(resolved))
    }

    /// Parses a custom Lensfun `.xml` calibration payload, matches this photo's EXIF lens,
    /// and applies the resolved optical corrections (`k1`, `k2`, vignette, CA, constrain crop).
    pub fn apply_lensfun_xml(
        &mut self,
        xml: &str,
    ) -> Result<Option<ResolvedLensCorrection>, String> {
        let profiles = parse_lensfun_xml(xml)?;
        if profiles.is_empty() {
            return Err("Lensfun XML contains zero valid calibrated lens profiles".to_string());
        }
        let Some(lens_name) = self.record.exif.lens.as_deref() else {
            return Ok(None);
        };
        let resolved = match_lens_profile_with_options(
            &profiles,
            lens_name,
            self.record.exif.focal_length,
            self.record.exif.aperture,
            self.aspect_ratio(),
        );
        Ok(resolved.map(|r| self.apply_resolved_lens(r)))
    }

    pub fn lens_distortion(&self) -> f64 {
        self.record.edits.lens_distortion
    }
    pub fn set_lens_distortion(&mut self, value: f64) -> &mut Self {
        self.record.edits.lens_distortion = clamp_slider(value, -100.0, 100.0);
        self
    }
    pub fn lens_distortion_k2(&self) -> f64 {
        self.record.edits.lens_distortion_k2
    }
    pub fn set_lens_distortion_k2(&mut self, value: f64) -> &mut Self {
        self.record.edits.lens_distortion_k2 = clamp_slider(value, -100.0, 100.0);
        self
    }
    pub fn lens_constrain_crop(&self) -> bool {
        self.record.edits.lens_constrain_crop
    }
    pub fn set_lens_constrain_crop(&mut self, enabled: bool) -> &mut Self {
        self.record.edits.lens_constrain_crop = enabled;
        self
    }

    pub fn apply_lut(&mut self, lut_id: &str, intensity: f64) -> &mut Self {
        let trimmed = lut_id.trim();
        self.record.edits.lut3d = if trimmed.is_empty() {
            Lut3dSettings::default()
        } else {
            Lut3dSettings {
                id: Some(trimmed.to_string()),
                intensity: clamp_slider(intensity, 0.0, 100.0),
                ..Lut3dSettings::default()
            }
        };
        self
    }

    /// Renders this photo's full non-destructive edit pipeline to disk.
    pub fn export(&self, config: ExportConfig) -> Result<ExportResult, String> {
        let options = ExportOptions {
            format: config.format,
            quality: config.quality.clamp(1, 100),
            output_path: config.output_path.to_string_lossy().to_string(),
            max_edge: config.max_edge,
            watermark: config.watermark,
            include_exif: config.include_exif,
            output_sharpening: config.output_sharpening,
            color_space: config.color_space,
            border: config.border,
        };
        export_photo_file(&self.record, &options)
    }

    pub(crate) fn has_metadata_changes(&self) -> bool {
        self.record.flag != self.original.flag
            || self.record.rating != self.original.rating
            || self.record.color_label != self.original.color_label
    }
    pub(crate) fn metadata_patch(&self) -> Option<PhotoMetadataPatch> {
        self.has_metadata_changes().then(|| PhotoMetadataPatch {
            rating: (self.record.rating != self.original.rating)
                .then_some(self.record.rating as i32),
            flag: (self.record.flag != self.original.flag).then_some(self.record.flag),
            color_label: (self.record.color_label != self.original.color_label)
                .then_some(self.record.color_label),
        })
    }
    pub(crate) fn has_edit_changes(&self) -> bool {
        self.record.edits.clamped() != self.original.edits.clamped()
    }
    pub(crate) fn added_keywords(&self) -> Vec<String> {
        diff_keywords(&self.record.keywords, &self.original.keywords)
    }
    pub(crate) fn removed_keywords(&self) -> Vec<String> {
        diff_keywords(&self.original.keywords, &self.record.keywords)
    }
    pub(crate) fn diff_summary(&self) -> Option<String> {
        if self.removed {
            return Some("remove-from-catalog".to_string());
        }
        let mut p = Vec::new();
        let (r, o) = (&self.record, &self.original);
        if r.flag != o.flag {
            p.push(format!("flag:{}->{}", o.flag.as_str(), r.flag.as_str()));
        }
        if r.rating != o.rating {
            p.push(format!("rating:{}->{}", o.rating, r.rating));
        }
        if r.color_label != o.color_label {
            p.push(format!(
                "label:{}->{}",
                o.color_label.as_str(),
                r.color_label.as_str()
            ));
        }
        if self.has_edit_changes() {
            p.push("edits:modified".to_string());
        }
        let (added, removed) = (self.added_keywords(), self.removed_keywords());
        if !added.is_empty() {
            p.push(format!("+tags:[{}]", added.join(",")));
        }
        if !removed.is_empty() {
            p.push(format!("-tags:[{}]", removed.join(",")));
        }
        (!p.is_empty()).then(|| p.join(", "))
    }
    pub(crate) fn sync_from_persisted(&mut self, updated: PhotoRecord) {
        self.original = updated.clone();
        self.record = updated;
        self.removed = false;
    }
    pub(crate) fn mark_baseline_clean(&mut self) {
        self.record.edits = self.record.edits.clamped();
        self.original = self.record.clone();
    }
}
