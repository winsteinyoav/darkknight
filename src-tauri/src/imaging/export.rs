use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use image::imageops::FilterType;
use image::{DynamicImage, ImageBuffer, Rgb};
use rayon::prelude::*;

use crate::imaging::cache::write_bytes_atomically;
use crate::imaging::color_space::{convert_dynamic_image_color_space, convert_rgb16_color_space};
use crate::imaging::export_sharpen::{
    apply_output_sharpening_dynamic, apply_watermark_rgb16, deduplicate_batch_filename,
};
pub use crate::imaging::export_sharpen::{
    apply_output_sharpening_rgb16, apply_output_sharpening_rgb8, format_export_filename,
    output_sharpen_gain,
};
use crate::imaging::frame_border::{apply_frame_border_dynamic, apply_frame_border_u16};
use crate::imaging::metadata_inject::{
    encode_tiff16_bytes_with_metadata, inject_jpeg_metadata_with_iptc,
    inject_png_metadata_with_iptc,
};
use crate::imaging::pipeline::apply_edits_to_image_owned;
use crate::imaging::pipeline_hdr16::{apply_edits_to_dynamic_image_u16, rgb16_to_rgb8_dithered};
use crate::imaging::watermark::apply_watermark_in_place;
use crate::imaging::{
    encode_avif_bytes, encode_jpeg_bytes, encode_png_bytes, encode_webp_bytes, normalize_path,
    open_dynamic_image_hdr, resize_down_only_owned,
};
use crate::models::{
    BatchExportItemResult, BatchExportOptions, BatchExportResult, ExportBorderOptions,
    ExportColorSpace, ExportFormat, ExportOptions, ExportResult, ExportWatermark,
    OutputSharpeningOptions, PhotoRecord,
};

struct RenderExportParams<'a> {
    format: ExportFormat,
    quality: u8,
    max_edge: Option<u32>,
    watermark: Option<&'a ExportWatermark>,
    output_sharpening: Option<&'a OutputSharpeningOptions>,
    include_exif: bool,
    color_space: ExportColorSpace,
    border: Option<&'a ExportBorderOptions>,
}

fn render_and_encode_photo(
    photo: &PhotoRecord,
    source_path: &Path,
    params: &RenderExportParams<'_>,
) -> Result<(Vec<u8>, u32, u32), String> {
    let original = open_dynamic_image_hdr(source_path)?;

    // Next-Gen Linear Rec.2020 HDR Export path (v0.52.0 / hardened v0.55.0):
    // Edits & crop run BEFORE `max_edge` downscale, and Ultra HDR preserves EXIF/IPTC + sharpening + watermark!
    if matches!(
        params.format,
        ExportFormat::Tiff32f | ExportFormat::UltraHdrJpeg | ExportFormat::HdrAvif
    ) {
        let (hdr_raw, sdr_raw, rw, rh) =
            crate::imaging::hdr_raw::render_linear_rec2020_hdr_from_path(
                source_path,
                original,
                &photo.edits,
            );
        let (hdr_rec2020, mut sdr_rgb8, width, height) = if let Some(edge) = params.max_edge {
            if edge > 0 && rw.max(rh) > edge {
                let (hdr_ds, nw, nh) =
                    crate::imaging::hdr_export::resize_hdr_f32_down_only(hdr_raw, rw, rh, edge);
                let sdr_ds = resize_down_only_owned(
                    DynamicImage::ImageRgb8(sdr_raw),
                    edge,
                    FilterType::Lanczos3,
                )
                .into_rgb8();
                (hdr_ds, sdr_ds, nw, nh)
            } else {
                (hdr_raw, sdr_raw, rw, rh)
            }
        } else {
            (hdr_raw, sdr_raw, rw, rh)
        };
        let encoded = match params.format {
            ExportFormat::Tiff32f => {
                crate::imaging::hdr_export::encode_tiff32f_bytes(&hdr_rec2020, width, height)?
            }
            ExportFormat::UltraHdrJpeg => {
                let mut dyn_sdr = DynamicImage::ImageRgb8(sdr_rgb8);
                if let Some(sharpen) = params.output_sharpening {
                    apply_output_sharpening_dynamic(&mut dyn_sdr, sharpen);
                }
                if let Some(wm) = params.watermark {
                    apply_watermark_in_place(&mut dyn_sdr, wm);
                }
                sdr_rgb8 = dyn_sdr.into_rgb8();
                let mut base_jpeg = encode_jpeg_bytes(
                    &DynamicImage::ImageRgb8(sdr_rgb8.clone()),
                    params.quality.clamp(1, 100),
                )?;
                if params.include_exif {
                    base_jpeg = inject_jpeg_metadata_with_iptc(
                        &base_jpeg,
                        Some(&photo.exif),
                        photo.captured_at.as_deref(),
                        photo.iptc.as_ref(),
                        true,
                        ExportColorSpace::Srgb,
                    );
                }
                crate::imaging::hdr_export::encode_ultrahdr_jpeg_bytes_with_base(
                    &hdr_rec2020,
                    &sdr_rgb8,
                    &base_jpeg,
                    width,
                    height,
                )?
            }
            ExportFormat::HdrAvif => crate::imaging::hdr_export::encode_hdr_avif_10bit_bytes(
                &hdr_rec2020,
                width,
                height,
                params.quality.clamp(1, 100),
            )?,
            _ => unreachable!(),
        };
        return Ok((encoded, width, height));
    }

    // End-to-end 16-bit / f32 HDR pipeline (v0.48.0):
    // Used for ALL Tiff16 exports AND all high-bit-depth sources (RAW .CR3/.DNG/.ARW/.NEF/.RAF/...
    // and 16-bit TIFF/PNG), ensuring ZERO 8-bit quantization until final JPEG/PNG/WebP encode!
    let is_high_bit_depth_source = matches!(
        original,
        DynamicImage::ImageRgb16(_) | DynamicImage::ImageRgba16(_) | DynamicImage::ImageLuma16(_)
    );
    let preserve_alpha_8bit = matches!(
        original,
        DynamicImage::ImageRgba8(_) | DynamicImage::ImageLumaA8(_)
    ) && matches!(params.format, ExportFormat::Png | ExportFormat::Webp);

    if params.format == ExportFormat::Tiff16 || (is_high_bit_depth_source && !preserve_alpha_8bit) {
        let (mut rgb16, mut width, mut height) =
            apply_edits_to_dynamic_image_u16(original, &photo.edits);
        if let Some(edge) = params.max_edge {
            if edge > 0 && width.max(height) > edge {
                if let Some(buf) = ImageBuffer::<Rgb<u16>, Vec<u16>>::from_raw(width, height, rgb16)
                {
                    let resized = resize_down_only_owned(
                        DynamicImage::ImageRgb16(buf),
                        edge,
                        FilterType::Lanczos3,
                    )
                    .into_rgb16();
                    width = resized.width();
                    height = resized.height();
                    rgb16 = resized.into_raw();
                } else {
                    return Err("HDR16 resize buffer size mismatch".to_string());
                }
            }
        }
        if let Some(sharpen) = params.output_sharpening {
            apply_output_sharpening_rgb16(&mut rgb16, width, height, sharpen);
        }
        if let Some(wm) = params.watermark {
            apply_watermark_rgb16(&mut rgb16, width, height, wm);
        }
        if let Some(b) = params.border {
            let ex = Some(&photo.exif);
            (rgb16, width, height) =
                apply_frame_border_u16(&rgb16, width, height, b, ex, photo.iptc.as_ref());
        }
        convert_rgb16_color_space(&mut rgb16, params.color_space);
        if params.format == ExportFormat::Tiff16 {
            let encoded = encode_tiff16_bytes_with_metadata(
                &rgb16,
                width,
                height,
                Some(&photo.exif),
                photo.captured_at.as_deref(),
                photo.iptc.as_ref(),
                params.include_exif,
                params.color_space,
            )?;
            return Ok((encoded, width, height));
        }

        // Final-stage TPDF-dithered quantization to 8-bit ONLY at final JPEG/PNG/WebP encode!
        let final_8bit = DynamicImage::ImageRgb8(rgb16_to_rgb8_dithered(&rgb16, width, height));
        drop(rgb16);
        let encoded_bytes = match params.format {
            ExportFormat::Jpeg => {
                let raw = encode_jpeg_bytes(&final_8bit, params.quality.clamp(1, 100))?;
                inject_jpeg_metadata_with_iptc(
                    &raw,
                    Some(&photo.exif),
                    photo.captured_at.as_deref(),
                    photo.iptc.as_ref(),
                    params.include_exif,
                    params.color_space,
                )
            }
            ExportFormat::Png => {
                let raw = encode_png_bytes(&final_8bit)?;
                inject_png_metadata_with_iptc(
                    &raw,
                    Some(&photo.exif),
                    photo.captured_at.as_deref(),
                    photo.iptc.as_ref(),
                    params.include_exif,
                    params.color_space,
                )
            }
            ExportFormat::Webp => encode_webp_bytes(&final_8bit)?,
            ExportFormat::Avif => encode_avif_bytes(&final_8bit, params.quality.clamp(1, 100))?,
            ExportFormat::Tiff16
            | ExportFormat::Tiff32f
            | ExportFormat::UltraHdrJpeg
            | ExportFormat::HdrAvif => unreachable!("HDR formats handled above"),
        };
        return Ok((encoded_bytes, width, height));
    }

    let mut edited = apply_edits_to_image_owned(original, &photo.edits);
    if let Some(edge) = params.max_edge {
        if edge > 0 {
            edited = resize_down_only_owned(edited, edge, FilterType::Lanczos3);
        }
    }
    if let Some(sharpen) = params.output_sharpening {
        apply_output_sharpening_dynamic(&mut edited, sharpen);
    }
    if let Some(wm) = params.watermark {
        apply_watermark_in_place(&mut edited, wm);
    }
    if let Some(b) = params.border {
        edited = apply_frame_border_dynamic(edited, b, Some(&photo.exif), photo.iptc.as_ref());
    }
    convert_dynamic_image_color_space(&mut edited, params.color_space);
    let width = edited.width();
    let height = edited.height();

    let encoded_bytes = match params.format {
        ExportFormat::Jpeg => {
            let raw = encode_jpeg_bytes(&edited, params.quality.clamp(1, 100))?;
            inject_jpeg_metadata_with_iptc(
                &raw,
                Some(&photo.exif),
                photo.captured_at.as_deref(),
                photo.iptc.as_ref(),
                params.include_exif,
                params.color_space,
            )
        }
        ExportFormat::Png => {
            let raw = encode_png_bytes(&edited)?;
            inject_png_metadata_with_iptc(
                &raw,
                Some(&photo.exif),
                photo.captured_at.as_deref(),
                photo.iptc.as_ref(),
                params.include_exif,
                params.color_space,
            )
        }
        ExportFormat::Webp => encode_webp_bytes(&edited)?,
        ExportFormat::Avif => encode_avif_bytes(&edited, params.quality.clamp(1, 100))?,
        ExportFormat::Tiff16
        | ExportFormat::Tiff32f
        | ExportFormat::UltraHdrJpeg
        | ExportFormat::HdrAvif => unreachable!("HDR formats handled above"),
    };
    drop(edited);
    Ok((encoded_bytes, width, height))
}

/// Decodes full-resolution original, applies persisted `EditSettings` in-place via rayon,
/// encodes JPEG/PNG/WebP/16-bit TIFF with embedded sRGB ICC & optional EXIF, and writes
/// atomically without ever modifying the source file.
pub fn export_photo_file(
    photo: &PhotoRecord,
    options: &ExportOptions,
) -> Result<ExportResult, String> {
    let output_trimmed = options.output_path.trim();
    if output_trimmed.is_empty() {
        return Err("Export outputPath cannot be empty".to_string());
    }

    let source_path = Path::new(&photo.file_path);
    let dest_path = Path::new(output_trimmed);

    // Prevent accidental overwrite of the original source photo (100% non-destructive guarantee).
    let norm_src = normalize_path(source_path);
    let norm_dest = normalize_path(dest_path);
    if norm_src.eq_ignore_ascii_case(&norm_dest) {
        return Err("Export destination cannot overwrite the original source photo".to_string());
    }

    let (encoded_bytes, width, height) = render_and_encode_photo(
        photo,
        source_path,
        &RenderExportParams {
            format: options.format,
            quality: options.quality,
            max_edge: options.max_edge,
            watermark: options.watermark.as_ref(),
            output_sharpening: options.output_sharpening.as_ref(),
            include_exif: options.include_exif,
            color_space: options.color_space,
            border: options.border.as_ref(),
        },
    )?;

    write_bytes_atomically(dest_path, &encoded_bytes)?;

    let file_size = fs::metadata(dest_path)
        .map(|m| m.len())
        .unwrap_or(encoded_bytes.len() as u64);

    Ok(ExportResult {
        photo_id: photo.id.clone(),
        output_path: output_trimmed.to_string(),
        width,
        height,
        file_size,
        format: options.format,
    })
}

fn failed_batch_item(
    photo_id: String,
    file_name: String,
    output_path: String,
    error: String,
) -> BatchExportItemResult {
    BatchExportItemResult {
        photo_id,
        file_name,
        output_path,
        width: 0,
        height: 0,
        file_size: 0,
        success: false,
        error: Some(error),
    }
}

/// Batch exports multiple photos into `options.output_dir` with naming templates, optional
/// longest-edge resizing (never upscaling), JPEG/PNG/WebP encoding, and atomic writes.
pub fn export_batch_files(
    resolved_items: &[(String, Option<PhotoRecord>)],
    options: &BatchExportOptions,
) -> Result<BatchExportResult, String> {
    if resolved_items.is_empty() {
        return Err("Batch export requires at least one photoId".to_string());
    }

    let output_dir_trimmed = options.output_dir.trim();
    if output_dir_trimmed.is_empty() {
        return Err("Batch export outputDir cannot be empty".to_string());
    }

    let output_dir = Path::new(output_dir_trimmed);
    fs::create_dir_all(output_dir).map_err(|e| {
        format!(
            "Failed to create batch export directory '{}': {}",
            output_dir.display(),
            e
        )
    })?;

    enum PlannedBatchJob<'a> {
        Failed(BatchExportItemResult),
        Render {
            photo: &'a PhotoRecord,
            file_name: String,
            dest_path: PathBuf,
            dest_path_str: String,
        },
    }

    let mut used_names: HashSet<String> = HashSet::with_capacity(resolved_items.len());
    let planned: Vec<PlannedBatchJob<'_>> = resolved_items
        .iter()
        .enumerate()
        .map(|(idx, (photo_id, maybe_photo))| {
            let seq = idx + 1;
            let Some(photo) = maybe_photo else {
                return PlannedBatchJob::Failed(failed_batch_item(
                    photo_id.clone(),
                    String::new(),
                    String::new(),
                    format!("Photo '{}' not found in catalog", photo_id),
                ));
            };

            let raw_name = format_export_filename(
                &options.naming_template,
                &photo.file_name,
                photo.captured_at.as_deref(),
                &photo.imported_at,
                seq,
                options.format,
            );
            let file_name = deduplicate_batch_filename(raw_name, options.format, &mut used_names);
            let dest_path = output_dir.join(&file_name);
            let dest_path_str = dest_path.to_string_lossy().to_string();

            let norm_src = normalize_path(Path::new(&photo.file_path));
            let norm_dest = normalize_path(&dest_path);
            if norm_src.eq_ignore_ascii_case(&norm_dest) {
                return PlannedBatchJob::Failed(failed_batch_item(
                    photo.id.clone(),
                    file_name,
                    dest_path_str,
                    "Export destination cannot overwrite the original source photo".to_string(),
                ));
            }

            PlannedBatchJob::Render {
                photo,
                file_name,
                dest_path,
                dest_path_str,
            }
        })
        .collect();

    let items: Vec<BatchExportItemResult> = planned
        .into_par_iter()
        .map(|job| match job {
            PlannedBatchJob::Failed(item) => item,
            PlannedBatchJob::Render {
                photo,
                file_name,
                dest_path,
                dest_path_str,
            } => {
                let source_path = Path::new(&photo.file_path);
                let item_result = (|| -> Result<(u32, u32, u64), String> {
                    let (encoded, width, height) = render_and_encode_photo(
                        photo,
                        source_path,
                        &RenderExportParams {
                            format: options.format,
                            quality: options.quality,
                            max_edge: options.max_edge,
                            watermark: options.watermark.as_ref(),
                            output_sharpening: options.output_sharpening.as_ref(),
                            include_exif: options.include_exif,
                            color_space: options.color_space,
                            border: options.border.as_ref(),
                        },
                    )?;
                    write_bytes_atomically(&dest_path, &encoded)?;
                    let file_size = fs::metadata(&dest_path)
                        .map(|m| m.len())
                        .unwrap_or(encoded.len() as u64);
                    Ok((width, height, file_size))
                })();

                match item_result {
                    Ok((width, height, file_size)) => BatchExportItemResult {
                        photo_id: photo.id.clone(),
                        file_name,
                        output_path: dest_path_str,
                        width,
                        height,
                        file_size,
                        success: true,
                        error: None,
                    },
                    Err(err) => failed_batch_item(photo.id.clone(), file_name, dest_path_str, err),
                }
            }
        })
        .collect();

    let succeeded_count = items.iter().filter(|item| item.success).count();
    let failed_count = items.len() - succeeded_count;

    Ok(BatchExportResult {
        total_count: resolved_items.len(),
        succeeded_count,
        failed_count,
        output_dir: output_dir_trimmed.to_string(),
        items,
    })
}
