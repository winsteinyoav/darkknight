use std::io::{Read, Seek, SeekFrom};

use crate::imaging::exif::format_shutter_speed;
use crate::models::ExifData;

/// Canon CR3 `moov` metadata UUID (`85c0b687-820f-11e0-8111-f4ce462b6a48`).
pub const CANON_META_UUID: [u8; 16] = [
    0x85, 0xc0, 0xb6, 0x87, 0x82, 0x0f, 0x11, 0xe0, 0x81, 0x11, 0xf4, 0xce, 0x46, 0x2b, 0x6a, 0x48,
];

/// Canon CR3 top-level preview UUID (`eaf42b5e-1c98-4b88-b9fb-b7dc406e4d16`).
pub const CANON_PRVW_UUID: [u8; 16] = [
    0xea, 0xf4, 0x2b, 0x5e, 0x1c, 0x98, 0x4b, 0x88, 0xb9, 0xfb, 0xb7, 0xdc, 0x40, 0x6e, 0x4d, 0x16,
];

/// Adobe XMP UUID in ISOBMFF / Canon CR3 (`be7acfcb-97a9-42e8-9c71-999491e3afac`).
pub const XMP_UUID: [u8; 16] = [
    0xbe, 0x7a, 0xcf, 0xcb, 0x97, 0xa9, 0x42, 0xe8, 0x9c, 0x71, 0x99, 0x94, 0x91, 0xe3, 0xaf, 0xac,
];

pub(crate) const MAX_FTYP_BYTES: u64 = 4 * 1024;
pub(crate) const MAX_CMT_BYTES: u64 = 4 * 1024 * 1024;
pub(crate) const MAX_XMP_BYTES: u64 = 4 * 1024 * 1024;
pub(crate) const MAX_THMB_BYTES: u64 = 8 * 1024 * 1024;
pub(crate) const MAX_PRVW_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Cr3Metadata {
    pub is_cr3: bool,
    pub width: u32,
    pub height: u32,
    pub orientation: u16,
    pub exif: ExifData,
    pub captured_at: Option<String>,
    pub cmt4_gps: Option<Vec<u8>>,
    pub xmp_xml: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct BoxSpan {
    pub(crate) kind: [u8; 4],
    pub(crate) payload_start: u64,
    pub(crate) payload_end: u64,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ScanOptions {
    pub(crate) want_meta: bool,
    pub(crate) want_thumb: bool,
    pub(crate) want_preview: bool,
}

#[derive(Debug, Default)]
pub(crate) struct ScanResult {
    pub(crate) meta: Cr3Metadata,
    pub(crate) thumb_jpeg: Option<Vec<u8>>,
    pub(crate) preview_jpeg: Option<Vec<u8>>,
}

pub(crate) fn u16_at(b: &[u8], o: usize, be: bool) -> Option<u16> {
    let a: [u8; 2] = b.get(o..o + 2)?.try_into().ok()?;
    Some(if be {
        u16::from_be_bytes(a)
    } else {
        u16::from_le_bytes(a)
    })
}

pub(crate) fn u32_at(b: &[u8], o: usize, be: bool) -> Option<u32> {
    let a: [u8; 4] = b.get(o..o + 4)?.try_into().ok()?;
    Some(if be {
        u32::from_be_bytes(a)
    } else {
        u32::from_le_bytes(a)
    })
}

pub(crate) fn e16(be: bool, v: u16) -> [u8; 2] {
    if be {
        v.to_be_bytes()
    } else {
        v.to_le_bytes()
    }
}

pub(crate) fn e32(be: bool, v: u32) -> [u8; 4] {
    if be {
        v.to_be_bytes()
    } else {
        v.to_le_bytes()
    }
}

/// Reads the next ISOBMFF box header at `pos` within `[pos, container_end)`.
/// Supports 32-bit sizes, `size == 0` (to container end), and 64-bit `size == 1` extended sizes.
pub(crate) fn read_box_header<R: Read + Seek>(
    r: &mut R,
    pos: u64,
    container_end: u64,
) -> Option<BoxSpan> {
    if pos.checked_add(8)? > container_end {
        return None;
    }
    r.seek(SeekFrom::Start(pos)).ok()?;
    let mut hdr = [0u8; 8];
    r.read_exact(&mut hdr).ok()?;
    let size32 = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]);
    let kind = [hdr[4], hdr[5], hdr[6], hdr[7]];
    let (hdr_len, box_size) = match size32 {
        0 => (8u64, container_end - pos),
        1 => {
            if pos.checked_add(16)? > container_end {
                return None;
            }
            let mut ext = [0u8; 8];
            r.read_exact(&mut ext).ok()?;
            (16u64, u64::from_be_bytes(ext))
        }
        n => (8u64, n as u64),
    };
    if box_size < hdr_len {
        return None;
    }
    let payload_end = pos.checked_add(box_size)?;
    if payload_end > container_end {
        return None;
    }
    Some(BoxSpan {
        kind,
        payload_start: pos + hdr_len,
        payload_end,
    })
}

pub(crate) fn read_span_bytes<R: Read + Seek>(
    r: &mut R,
    start: u64,
    end: u64,
    max_bytes: u64,
) -> Option<Vec<u8>> {
    let len = end.checked_sub(start)?;
    if len > max_bytes {
        return None;
    }
    let len_usize = usize::try_from(len).ok()?;
    r.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = vec![0u8; len_usize];
    r.read_exact(&mut buf).ok()?;
    Some(buf)
}

pub(crate) fn read_uuid_header<R: Read + Seek>(
    r: &mut R,
    start: u64,
    end: u64,
) -> Option<[u8; 16]> {
    if end.checked_sub(start)? < 16 {
        return None;
    }
    r.seek(SeekFrom::Start(start)).ok()?;
    let mut uuid = [0u8; 16];
    r.read_exact(&mut uuid).ok()?;
    Some(uuid)
}

pub(crate) fn ftyp_declares_crx(payload: &[u8]) -> bool {
    payload.starts_with(b"crx ")
        || (payload.len() >= 12 && payload[8..].chunks_exact(4).any(|c| c == b"crx "))
}

/// Extracts the first marker-delimited JPEG image (`SOI`..=`EOI`) embedded inside `payload`.
/// Walks JPEG segment headers and SOS entropy-coded scans so false `0xFF 0xD8`/`0xFF 0xD9`
/// byte sequences in container headers or trailing boxes do not corrupt the slice.
pub(crate) fn find_embedded_jpeg(payload: &[u8]) -> Option<&[u8]> {
    let soi = payload.windows(4).position(|w| {
        w[0] == 0xFF && w[1] == 0xD8 && w[2] == 0xFF && w[3] >= 0xC0 && w[3] != 0xFF
    })?;

    let mut pos = soi + 2;
    let end = payload.len();
    while pos + 1 < end {
        if payload[pos] != 0xFF {
            pos += 1;
            continue;
        }
        while pos < end && payload[pos] == 0xFF {
            pos += 1;
        }
        if pos >= end {
            break;
        }
        let marker = payload[pos];
        pos += 1;
        if marker == 0xD9 {
            return Some(&payload[soi..pos]);
        }
        if marker == 0x00 || marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
            continue;
        }
        if pos + 2 > end {
            break;
        }
        let seg_len = u16::from_be_bytes([payload[pos], payload[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > end {
            break;
        }
        pos += seg_len;
        if marker == 0xDA {
            while pos + 1 < end {
                if payload[pos] == 0xFF {
                    let next = payload[pos + 1];
                    if next == 0x00 || (0xD0..=0xD7).contains(&next) {
                        pos += 2;
                        continue;
                    }
                    if next == 0xFF {
                        pos += 1;
                        continue;
                    }
                    break;
                }
                pos += 1;
            }
        }
    }

    let rest = &payload[soi..];
    let eoi = rest.windows(2).rposition(|w| w == [0xFF, 0xD9])?;
    (eoi >= 2).then(|| &rest[..eoi + 2])
}

pub(crate) fn parse_tiff_ifd(
    tiff: &[u8],
    meta: &mut Cr3Metadata,
    dts: &mut [Option<String>; 4],
) -> Option<()> {
    let be = match tiff.get(0..2)? {
        b"II" => false,
        b"MM" => true,
        _ => return None,
    };
    if u16_at(tiff, 2, be) != Some(42) {
        return None;
    }
    let ifd = u32_at(tiff, 4, be)? as usize;
    let entry_count = u16_at(tiff, ifd, be)? as usize;
    for idx in 0..entry_count {
        let e = ifd.checked_add(2)?.checked_add(idx.checked_mul(12)?)?;
        if e.checked_add(12)? > tiff.len() {
            break;
        }
        let tag = u16_at(tiff, e, be)?;
        let ty = u16_at(tiff, e + 2, be)?;
        let n = u32_at(tiff, e + 4, be)? as usize;
        let tsz = match ty {
            1 | 2 | 6 | 7 => 1usize,
            3 | 8 => 2,
            4 | 9 | 11 => 4,
            5 | 10 | 12 => 8,
            _ => continue,
        };
        let Some(blen) = n.checked_mul(tsz) else {
            continue;
        };
        let Some(val) = (if blen <= 4 {
            tiff.get(e + 8..e + 8 + blen)
        } else {
            u32_at(tiff, e + 8, be).and_then(|o| {
                let start = o as usize;
                start.checked_add(blen).and_then(|end| tiff.get(start..end))
            })
        }) else {
            continue;
        };

        let ascii = || {
            std::str::from_utf8(val)
                .ok()
                .map(|s| s.trim_matches(|c: char| c == '\0' || c.is_whitespace()))
                .filter(|s| !s.is_empty())
                .map(String::from)
        };
        let int_v = || match ty {
            3 => u16_at(val, 0, be).map(u32::from),
            4 => u32_at(val, 0, be),
            _ => None,
        };
        let rat_v = || {
            (ty == 5)
                .then(|| Some((u32_at(val, 0, be)?, u32_at(val, 4, be)?)))
                .flatten()
                .filter(|&(_, b)| b > 0)
        };

        match tag {
            0x010F => meta.exif.camera_make = ascii(),
            0x0110 => meta.exif.camera_model = ascii(),
            0x0112 => meta.orientation = int_v().map_or(meta.orientation, |o| o as u16),
            0x0132 => dts[2] = ascii(),
            0x829A => {
                meta.exif.shutter_speed = rat_v().and_then(|(a, b)| format_shutter_speed(a, b));
            }
            0x829D => {
                meta.exif.aperture =
                    rat_v().map(|(a, b)| ((a as f64 / b as f64) * 100.0).round() / 100.0);
            }
            0x8827 => {
                if let Some(v) = int_v().filter(|&v| v > 0) {
                    if v != 65_535 || meta.exif.iso.is_none() {
                        meta.exif.iso = Some(v);
                    }
                }
            }
            0x8832 => {
                if let Some(rei) = int_v().filter(|&v| v > 0) {
                    if meta.exif.iso.is_none() || meta.exif.iso == Some(65_535) {
                        meta.exif.iso = Some(rei);
                    }
                }
            }
            0x9003 => dts[0] = ascii(),
            0x9004 => dts[1] = ascii(),
            0x9011 => dts[3] = ascii(),
            0x920A => {
                meta.exif.focal_length =
                    rat_v().map(|(a, b)| ((a as f64 / b as f64) * 10.0).round() / 10.0);
            }
            0xA002 => meta.width = int_v().unwrap_or(meta.width),
            0xA003 => meta.height = int_v().unwrap_or(meta.height),
            0xA434 => meta.exif.lens = ascii(),
            _ => {}
        }
    }
    Some(())
}

/// Reads Canon `CMT3` MakerNote tag `0x0095` (`LensModel` ASCII fallback).
pub(crate) fn parse_cmt3_lens_model(tiff: &[u8]) -> Option<String> {
    let be = match tiff.get(0..2)? {
        b"II" => false,
        b"MM" => true,
        _ => return None,
    };
    if u16_at(tiff, 2, be) != Some(42) {
        return None;
    }
    let ifd = u32_at(tiff, 4, be)? as usize;
    let entry_count = u16_at(tiff, ifd, be)? as usize;
    for idx in 0..entry_count.min(4096) {
        let e = ifd.checked_add(2)?.checked_add(idx.checked_mul(12)?)?;
        if e.checked_add(12)? > tiff.len() {
            break;
        }
        let tag = u16_at(tiff, e, be)?;
        if tag != 0x0095 {
            continue;
        }
        let ty = u16_at(tiff, e + 2, be)?;
        if ty != 2 {
            continue;
        }
        let n = u32_at(tiff, e + 4, be)? as usize;
        let val = if n <= 4 {
            tiff.get(e + 8..e + 8 + n)?
        } else {
            let start = u32_at(tiff, e + 8, be)? as usize;
            tiff.get(start..start.checked_add(n)?)?
        };
        let trimmed = std::str::from_utf8(val)
            .ok()?
            .trim_matches(|c: char| c == '\0' || c.is_whitespace());
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    None
}

pub(crate) fn wrap_box(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(8 + payload.len());
    out.extend_from_slice(&((8 + payload.len()) as u32).to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(payload);
    out
}

pub(crate) fn build_tiff_ifd(be: bool, entries: &[(u16, u16, u32, Vec<u8>)]) -> Vec<u8> {
    let mut out = if be { b"MM".to_vec() } else { b"II".to_vec() };
    let mut ext = Vec::new();
    let base = 14 + entries.len() * 12;
    out.extend_from_slice(&e16(be, 42));
    out.extend_from_slice(&e32(be, 8));
    out.extend_from_slice(&e16(be, entries.len() as u16));
    for (tag, ty, cnt, raw) in entries {
        out.extend_from_slice(&e16(be, *tag));
        out.extend_from_slice(&e16(be, *ty));
        out.extend_from_slice(&e32(be, *cnt));
        if raw.len() <= 4 {
            out.extend_from_slice(raw);
            out.resize(out.len() + (4 - raw.len()), 0);
        } else {
            out.extend_from_slice(&e32(be, (base + ext.len()) as u32));
            ext.extend_from_slice(raw);
        }
    }
    out.extend_from_slice(&e32(be, 0));
    out.extend_from_slice(&ext);
    out
}
