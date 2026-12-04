//! Smart Relink & JPEG XMP Provenance Stamp (`v0.63.0`).
//!
//! Embeds a compact standard XMP APP1 packet (`dk:MasterUid`) into published JPEGs while keeping
//! ISO 21496-1 Ultra HDR MPF (`MPEntry[0].IndividualImageSize`) byte-exact, and implements
//! 3-Tier Smart Relink:
//! - Tier 1: `dk:MasterUid` XMP packet or JPEG COM -> exact `photo_publish_state` match
//! - Tier 2: EXIF `(DateTimeOriginal + CameraModel + filename stem)` -> RAW-preferred catalog match
//! - Tier 3: 64-bit perceptual `dHash` (`<= 6` Hamming distance) -> RAW-preferred match via cache

use std::path::Path;

use crate::db::CatalogDb;
use crate::imaging::perceptual_hash::{compute_dhash_image, hamming_distance};
use crate::models::PhotoRecord;
use crate::raw::is_raw_extension;

use super::SmartRelinkResult;

const XMP_APP1_PREFIX: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";
const MPF_APP2_PREFIX: &[u8] = b"MPF\0";
const HEADER_SCAN_LIMIT: usize = 65_536;

/// Patches `MPEntry[0].IndividualImageSize` inside any `APP2 "MPF\0"` header segment by
/// `+inserted_len` so ISO 21496-1 Ultra HDR JPEGs remain 100% CIPA DC-007 byte-exact
/// (primary JPEG ends right on `FF D9`, zero gap before secondary gain-map `FF D8`).
fn patch_mpf_primary_size(jpeg: &mut [u8], inserted_len: u32) {
    if inserted_len == 0 || jpeg.len() < 16 || jpeg[0] != 0xFF || jpeg[1] != 0xD8 {
        return;
    }
    let mut pos = 2usize;
    while pos + 4 <= jpeg.len() {
        if jpeg[pos] != 0xFF {
            break;
        }
        let marker = jpeg[pos + 1];
        if marker == 0xDA || marker == 0xD9 {
            break;
        }
        if matches!(marker, 0x00 | 0x01 | 0xD0..=0xD8) {
            pos += 2;
            continue;
        }
        let seg_len = u16::from_be_bytes([jpeg[pos + 2], jpeg[pos + 3]]) as usize;
        if seg_len < 2 || pos + 2 + seg_len > jpeg.len() {
            break;
        }
        let payload_start = pos + 4;
        let payload_end = pos + 2 + seg_len;
        if marker == 0xE2
            && payload_end >= payload_start + MPF_APP2_PREFIX.len() + 10
            && &jpeg[payload_start..payload_start + MPF_APP2_PREFIX.len()] == MPF_APP2_PREFIX
        {
            let tiff_start = payload_start + MPF_APP2_PREFIX.len();
            let be = match &jpeg[tiff_start..tiff_start + 2] {
                b"MM" => true,
                b"II" => false,
                _ => return,
            };
            let rd16 = |b: &[u8], o: usize| -> u16 {
                if be {
                    u16::from_be_bytes([b[o], b[o + 1]])
                } else {
                    u16::from_le_bytes([b[o], b[o + 1]])
                }
            };
            let rd32 = |b: &[u8], o: usize| -> u32 {
                if be {
                    u32::from_be_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
                } else {
                    u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
                }
            };
            let wr32 = |b: &mut [u8], o: usize, v: u32| {
                let bytes = if be { v.to_be_bytes() } else { v.to_le_bytes() };
                b[o..o + 4].copy_from_slice(&bytes);
            };
            let ifd_rel = rd32(jpeg, tiff_start + 4) as usize;
            let ifd_pos = tiff_start.saturating_add(ifd_rel);
            if ifd_pos + 2 > payload_end {
                return;
            }
            let entry_count = rd16(jpeg, ifd_pos) as usize;
            for i in 0..entry_count {
                let e = ifd_pos + 2 + i * 12;
                if e + 12 > payload_end {
                    break;
                }
                let tag = rd16(jpeg, e);
                let count = rd32(jpeg, e + 4) as usize;
                if tag == 0xB002 && count >= 16 {
                    let table_rel = rd32(jpeg, e + 8) as usize;
                    let size_pos = tiff_start.saturating_add(table_rel).saturating_add(4);
                    if size_pos + 4 <= payload_end {
                        let old_size = rd32(jpeg, size_pos);
                        wr32(jpeg, size_pos, old_size.saturating_add(inserted_len));
                    }
                    return;
                }
            }
            return;
        }
        pos = payload_end;
    }
}

/// Inserts a lightweight DarkKnight provenance segment right after the JPEG SOI (`FF D8`),
/// preserving EXIF/ICC and updating ISO 21496-1 Ultra HDR `MPF` primary length atomically.
pub fn stamp_jpeg_master_uid(jpeg: &[u8], master_uid: &str, original_file_name: &str) -> Vec<u8> {
    if jpeg.len() < 4 || jpeg[0] != 0xFF || jpeg[1] != 0xD8 {
        return jpeg.to_vec();
    }
    let clean_uid: String = master_uid
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == ':' || *c == '-' || *c == '_')
        .collect();
    let clean_name: String = original_file_name
        .chars()
        .filter(|c| !matches!(c, '<' | '>' | '"' | '\'' | '&') && !c.is_control())
        .take(200)
        .collect();
    if clean_uid.is_empty() {
        return jpeg.to_vec();
    }

    let header_slice = &jpeg[..jpeg.len().min(HEADER_SCAN_LIMIT)];
    let has_xmp = header_slice
        .windows(XMP_APP1_PREFIX.len())
        .any(|w| w == XMP_APP1_PREFIX);

    let mut out = Vec::with_capacity(jpeg.len() + 256);
    out.extend_from_slice(&jpeg[..2]);
    let mut inserted_len = 0usize;
    if has_xmp {
        let comment = format!("DK_MASTER_UID={};ORIG={}", clean_uid, clean_name);
        if comment.len() + 2 <= u16::MAX as usize {
            let seg_len = (comment.len() + 2) as u16;
            out.extend_from_slice(&[0xFF, 0xFE]);
            out.extend_from_slice(&seg_len.to_be_bytes());
            out.extend_from_slice(comment.as_bytes());
            inserted_len = 4 + comment.len();
        }
    } else {
        let xml = format!(
            r#"<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dk="https://darkknight.app/ns/1.0/" dk:MasterUid="{}" dk:OriginalFile="{}"/></rdf:RDF></x:xmpmeta><?xpacket end="w"?>"#,
            clean_uid, clean_name
        );
        let payload_len = XMP_APP1_PREFIX.len() + xml.len();
        if payload_len + 2 <= u16::MAX as usize {
            out.extend_from_slice(&[0xFF, 0xE1]);
            out.extend_from_slice(&((payload_len + 2) as u16).to_be_bytes());
            out.extend_from_slice(XMP_APP1_PREFIX);
            out.extend_from_slice(xml.as_bytes());
            inserted_len = 4 + payload_len;
        }
    }
    out.extend_from_slice(&jpeg[2..]);
    if inserted_len > 0 {
        patch_mpf_primary_size(&mut out, inserted_len as u32);
    }
    out
}

/// Extracts `dk:<hex>` provenance UID from JPEG comment or XMP `dk:MasterUid` header packets.
pub fn extract_master_uid_from_bytes(bytes: &[u8]) -> Option<String> {
    let head = &bytes[..bytes.len().min(HEADER_SCAN_LIMIT)];
    let text = String::from_utf8_lossy(head);
    for needle in ["DK_MASTER_UID=", "dk:MasterUid=\""] {
        if let Some(pos) = text.find(needle) {
            let rest = &text[pos + needle.len()..];
            let uid: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == ':' || *c == '-' || *c == '_')
                .collect();
            if uid.starts_with("dk:") && uid.len() >= 10 {
                return Some(uid);
            }
        }
    }
    None
}

fn file_stem_lower(name: &str) -> String {
    let base = Path::new(name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(name)
        .to_lowercase();
    base.trim_end_matches("_edited")
        .trim_end_matches("_uhdr")
        .trim_end_matches("_hdr")
        .to_string()
}

fn is_photo_raw(p: &PhotoRecord) -> bool {
    is_raw_extension(&p.format)
        || Path::new(&p.file_name)
            .extension()
            .and_then(|e| e.to_str())
            .map(is_raw_extension)
            .unwrap_or(false)
}

/// 3-Tier Smart Relink: resolves an exported/downloaded JPEG back to its original 14-bit RAW
/// master inside DarkKnight's catalog so the user never edits a lossy JPEG by mistake.
pub fn relink_exported_file_to_master(
    db: &CatalogDb,
    photos: &[PhotoRecord],
    file_path: &Path,
) -> Result<SmartRelinkResult, String> {
    if !file_path.is_file() {
        return Err(format!("File not found: '{}'", file_path.display()));
    }
    let bytes = std::fs::read(file_path)
        .map_err(|e| format!("Failed to read '{}': {}", file_path.display(), e))?;

    // Tier 1: Embedded DarkKnight Master UID (`dk:...`)
    if let Some(uid) = extract_master_uid_from_bytes(&bytes) {
        if let Ok(Some(pid)) = db.find_photo_id_by_master_uid(&uid) {
            if let Some(master) = photos.iter().find(|p| p.id == pid) {
                return Ok(SmartRelinkResult {
                    matched: true,
                    matched_photo_id: Some(master.id.clone()),
                    matched_file_name: Some(master.file_name.clone()),
                    matched_is_raw: is_photo_raw(master),
                    match_tier: "provenance_uid".to_string(),
                    detail: format!("Exact DarkKnight provenance match ({})", uid),
                });
            }
        }
    }

    // Tier 2: EXIF Capture Time + Camera Model + Filename Stem (preferring exact stem + RAW master!)
    let (probe_exif, probe_cap) = crate::imaging::extract_exif(file_path);
    let probe_stem = file_stem_lower(
        file_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or_default(),
    );
    let mut tier2_candidates: Vec<(&PhotoRecord, bool)> = photos
        .iter()
        .filter(|p| !p.is_virtual_copy)
        .filter_map(|p| {
            let cap_match = match (&probe_cap, &p.captured_at) {
                (Some(a), Some(b)) => {
                    matches!((a.get(..19), b.get(..19)), (Some(x), Some(y)) if x == y)
                }
                _ => false,
            };
            let stem_match = !probe_stem.is_empty() && file_stem_lower(&p.file_name) == probe_stem;
            let model_ok = match (&probe_exif.camera_model, &p.exif.camera_model) {
                (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
                _ => true,
            };
            if (cap_match && model_ok) || (stem_match && model_ok && is_photo_raw(p)) {
                Some((p, stem_match))
            } else {
                None
            }
        })
        .collect();
    tier2_candidates
        .sort_by_key(|(p, stem_match)| (!*stem_match, !is_photo_raw(p), p.file_name.clone()));
    if let Some((master, _)) = tier2_candidates.first() {
        return Ok(SmartRelinkResult {
            matched: true,
            matched_photo_id: Some(master.id.clone()),
            matched_file_name: Some(master.file_name.clone()),
            matched_is_raw: is_photo_raw(master),
            match_tier: "exif_metadata".to_string(),
            detail: format!(
                "Matched via capture EXIF & filename to {}",
                master.file_name
            ),
        });
    }

    // Tier 3: Perceptual 64-bit dHash against SQLite photo_analysis_cache (preferring RAW master)
    if let Ok(img) = crate::imaging::open_dynamic_image(file_path) {
        let target_hash = compute_dhash_image(&img);
        if let Ok(cache_map) = db.load_analysis_cache() {
            let mut best: Option<(&PhotoRecord, u32)> = None;
            for p in photos.iter().filter(|p| !p.is_virtual_copy) {
                let Some(dhash) = cache_map.get(&p.id).and_then(|c| c.dhash) else {
                    continue;
                };
                let dist = hamming_distance(target_hash, dhash);
                if dist <= 6 {
                    let better = match best {
                        None => true,
                        Some((bp, bd)) => {
                            (dist < bd) || (dist == bd && is_photo_raw(p) && !is_photo_raw(bp))
                        }
                    };
                    if better {
                        best = Some((p, dist));
                    }
                }
            }
            if let Some((master, dist)) = best {
                return Ok(SmartRelinkResult {
                    matched: true,
                    matched_photo_id: Some(master.id.clone()),
                    matched_file_name: Some(master.file_name.clone()),
                    matched_is_raw: is_photo_raw(master),
                    match_tier: "perceptual_dhash".to_string(),
                    detail: format!(
                        "Matched visually (distance {}) to {}",
                        dist, master.file_name
                    ),
                });
            }
        }
    }

    Ok(SmartRelinkResult {
        matched: false,
        matched_photo_id: None,
        matched_file_name: None,
        matched_is_raw: false,
        match_tier: "none".to_string(),
        detail: "No matching master photo found in this catalog".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::imaging::hdr_export::encode_ultrahdr_jpeg_bytes;
    use image::{Rgb, RgbImage};

    #[test]
    fn test_jpeg_master_uid_roundtrip_and_ultra_hdr_mpf_integrity() {
        let fake_jpeg = [0xFF, 0xD8, 0xFF, 0xD9];
        let stamped = stamp_jpeg_master_uid(&fake_jpeg, "dk:0123456789abcdef", "IMG_3464.CR3");
        assert_eq!(
            extract_master_uid_from_bytes(&stamped).as_deref(),
            Some("dk:0123456789abcdef")
        );

        // Real ISO 21496-1 Ultra HDR JPEG roundtrip: MPF primary size MUST end on FF D9 and
        // secondary gain-map offset MUST start on FF D8 with zero gap!
        let (w, h) = (32u32, 24u32);
        let mut sdr = RgbImage::new(w, h);
        let mut hdr = vec![0.0_f32; (w * h * 3) as usize];
        for y in 0..h {
            for x in 0..w {
                sdr.put_pixel(x, y, Rgb([(x * 7) as u8, (y * 9) as u8, 128]));
                let idx = ((y * w + x) * 3) as usize;
                hdr[idx] = 0.5 + (x as f32 / w as f32) * 1.5;
                hdr[idx + 1] = 0.4;
                hdr[idx + 2] = 0.3;
            }
        }
        let uhdr = encode_ultrahdr_jpeg_bytes(&hdr, &sdr, w, h, 90).unwrap();
        let stamped_uhdr = stamp_jpeg_master_uid(&uhdr, "dk:fedcba9876543210", "IMG_4200.CR3");
        assert_eq!(
            extract_master_uid_from_bytes(&stamped_uhdr).as_deref(),
            Some("dk:fedcba9876543210")
        );

        // Parse APP2 "MPF\0" and verify primary_size & secondary offset are byte-exact
        let mpf_idx = stamped_uhdr
            .windows(4)
            .position(|win| win == MPF_APP2_PREFIX)
            .expect("MPF APP2 must remain intact");
        let tiff_start = mpf_idx + 4;
        assert_eq!(&stamped_uhdr[tiff_start..tiff_start + 2], b"MM");
        let ifd_pos = tiff_start
            + u32::from_be_bytes(
                stamped_uhdr[tiff_start + 4..tiff_start + 8]
                    .try_into()
                    .unwrap(),
            ) as usize;
        let entry_count =
            u16::from_be_bytes(stamped_uhdr[ifd_pos..ifd_pos + 2].try_into().unwrap()) as usize;
        let mut found_mp_entry = false;
        for i in 0..entry_count {
            let e = ifd_pos + 2 + i * 12;
            let tag = u16::from_be_bytes(stamped_uhdr[e..e + 2].try_into().unwrap());
            if tag == 0xB002 {
                let table_rel =
                    u32::from_be_bytes(stamped_uhdr[e + 8..e + 12].try_into().unwrap()) as usize;
                let t = tiff_start + table_rel;
                let primary_size =
                    u32::from_be_bytes(stamped_uhdr[t + 4..t + 8].try_into().unwrap()) as usize;
                let gain_size =
                    u32::from_be_bytes(stamped_uhdr[t + 20..t + 24].try_into().unwrap()) as usize;
                let gain_rel_off =
                    u32::from_be_bytes(stamped_uhdr[t + 24..t + 28].try_into().unwrap()) as usize;
                let gain_abs = tiff_start + gain_rel_off;
                assert_eq!(
                    primary_size, gain_abs,
                    "primary JPEG must end right at gain-map SOI"
                );
                assert_eq!(
                    &stamped_uhdr[primary_size - 2..primary_size],
                    &[0xFF, 0xD9],
                    "MPEntry[0].IndividualImageSize must end on FF D9"
                );
                assert_eq!(
                    &stamped_uhdr[gain_abs..gain_abs + 2],
                    &[0xFF, 0xD8],
                    "MPEntry[1].DataOffset must start on gain-map FF D8"
                );
                assert_eq!(gain_abs + gain_size, stamped_uhdr.len());
                found_mp_entry = true;
            }
        }
        assert!(found_mp_entry, "MPF must contain MPEntry tag 0xB002");
    }
}
