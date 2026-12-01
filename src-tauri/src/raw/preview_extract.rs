use std::collections::{HashSet, VecDeque};
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

use image::DynamicImage;

/// Fujifilm `.RAF` 16-byte header signature.
pub const RAF_MAGIC: &[u8; 16] = b"FUJIFILMCCD-RAW ";

const RAF_HEADER_MIN_BYTES: u64 = 92;
const MIN_PREVIEW_JPEG_BYTES: u64 = 128;
const MAX_PREVIEW_JPEG_BYTES: u64 = 32 * 1024 * 1024;
const MAX_IFD_VISITS: usize = 64;
const MAX_IFD_ENTRIES: usize = 2048;
const MAX_SUBIFDS_PER_IFD: usize = 32;

const TIFF_MAGIC_STANDARD: u16 = 42;
const TIFF_MAGIC_ORF_RO: u16 = 0x4F52;
const TIFF_MAGIC_ORF_RS: u16 = 0x5352;
const TIFF_MAGIC_RW2: u16 = 0x0055;

const TAG_RW2_JPG_FROM_RAW: u16 = 0x002E;
const TAG_COMPRESSION: u16 = 0x0103;
const TAG_PHOTOMETRIC: u16 = 0x0106;
const TAG_STRIP_OFFSETS: u16 = 0x0111;
const TAG_ORIENTATION: u16 = 0x0112;
const TAG_STRIP_BYTE_COUNTS: u16 = 0x0117;
const TAG_SUB_IFDS: u16 = 0x014A;
const TAG_JPEG_INTERCHANGE_FORMAT: u16 = 0x0201;
const TAG_JPEG_INTERCHANGE_LENGTH: u16 = 0x0202;

const PHOTOMETRIC_CFA: u32 = 32_803;
const PHOTOMETRIC_LINEAR_RAW: u32 = 34_892;

/// Non-CR3 camera RAW extensions supported by the O(1) embedded JPEG preview extractor.
pub const WORLDWIDE_RAW_PREVIEW_EXTENSIONS: &[&str] = &[
    "raf", "cr2", "arw", "nef", "dng", "orf", "rw2", "pef", "srw",
];

/// Returns `true` when `path` has a supported worldwide RAW preview extension.
pub fn is_worldwide_raw_preview_path(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|e| {
        WORLDWIDE_RAW_PREVIEW_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str())
    })
}

fn read_u16_slice(b: &[u8], off: usize, be: bool) -> Option<u16> {
    let arr: [u8; 2] = b.get(off..off + 2)?.try_into().ok()?;
    Some(if be {
        u16::from_be_bytes(arr)
    } else {
        u16::from_le_bytes(arr)
    })
}

fn read_u32_slice(b: &[u8], off: usize, be: bool) -> Option<u32> {
    let arr: [u8; 4] = b.get(off..off + 4)?.try_into().ok()?;
    Some(if be {
        u32::from_be_bytes(arr)
    } else {
        u32::from_le_bytes(arr)
    })
}

fn read_inline_scalar(val: &[u8; 4], ty: u16, be: bool) -> Option<u32> {
    match ty {
        3 => read_u16_slice(val, 0, be).map(u32::from),
        4 | 13 => read_u32_slice(val, 0, be),
        _ => None,
    }
}

fn is_valid_jpeg_span(offset: u64, length: u64, file_len: u64) -> bool {
    (MIN_PREVIEW_JPEG_BYTES..=MAX_PREVIEW_JPEG_BYTES).contains(&length)
        && offset
            .checked_add(length)
            .is_some_and(|end| end <= file_len)
}

fn has_jpeg_soi(bytes: &[u8]) -> bool {
    bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF
}

fn parse_tiff_slice_orientation(tiff: &[u8]) -> Option<u16> {
    let be = match tiff.get(0..2)? {
        b"II" => false,
        b"MM" => true,
        _ => return None,
    };
    if read_u16_slice(tiff, 2, be) != Some(TIFF_MAGIC_STANDARD) {
        return None;
    }
    let ifd0 = read_u32_slice(tiff, 4, be)? as usize;
    if ifd0 < 8 {
        return None;
    }
    let count = (read_u16_slice(tiff, ifd0, be)? as usize).min(MAX_IFD_ENTRIES);
    for idx in 0..count {
        let entry = ifd0.checked_add(2)?.checked_add(idx.checked_mul(12)?)?;
        if entry.checked_add(12)? > tiff.len() {
            break;
        }
        if read_u16_slice(tiff, entry, be)? == TAG_ORIENTATION {
            let ty = read_u16_slice(tiff, entry + 2, be)?;
            let num = read_u32_slice(tiff, entry + 4, be)?;
            if num >= 1 {
                let raw: [u8; 4] = tiff.get(entry + 8..entry + 12)?.try_into().ok()?;
                if let Some(v) = read_inline_scalar(&raw, ty, be).filter(|v| (1..=8).contains(v)) {
                    return Some(v as u16);
                }
            }
        }
    }
    None
}

/// Walks JPEG header segments once to detect lossless SOF (`0xC3`/`0xC7`/`0xCB`/`0xCF`)
/// and extract APP1 EXIF IFD0 orientation (`1..=8`).
fn inspect_jpeg_header(jpeg: &[u8]) -> (bool, Option<u16>) {
    if !has_jpeg_soi(jpeg) {
        return (false, None);
    }
    let mut pos = 2usize;
    let len = jpeg.len();
    let mut lossless = false;
    let mut orientation = None;
    while pos + 1 < len {
        if jpeg[pos] != 0xFF {
            pos += 1;
            continue;
        }
        while pos < len && jpeg[pos] == 0xFF {
            pos += 1;
        }
        if pos >= len {
            break;
        }
        let marker = jpeg[pos];
        pos += 1;
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if marker == 0x00 || marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
            continue;
        }
        if matches!(marker, 0xC3 | 0xC7 | 0xCB | 0xCF) {
            lossless = true;
        }
        if pos + 2 > len {
            break;
        }
        let seg_len = u16::from_be_bytes([jpeg[pos], jpeg[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > len {
            break;
        }
        if marker == 0xE1 && seg_len >= 16 && orientation.is_none() {
            orientation = jpeg[pos + 2..pos + seg_len]
                .strip_prefix(b"Exif\0\0")
                .and_then(parse_tiff_slice_orientation);
        }
        pos += seg_len;
    }
    (lossless, orientation)
}

/// Parses EXIF IFD0 `Orientation` (`0x0112`, values `1..=8`) from a JPEG APP1 (`Exif\0\0`) segment.
pub fn parse_jpeg_app1_orientation(jpeg: &[u8]) -> Option<u16> {
    inspect_jpeg_header(jpeg).1
}

fn read_exact_at<R: Read + Seek>(r: &mut R, offset: u64, len: usize) -> Option<Vec<u8>> {
    r.seek(SeekFrom::Start(offset)).ok()?;
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf).ok()?;
    Some(buf)
}

fn read_first_u32_at<R: Read + Seek>(
    r: &mut R,
    offset: u64,
    file_len: u64,
    be: bool,
) -> Option<u32> {
    if offset.checked_add(4)? > file_len {
        return None;
    }
    r.seek(SeekFrom::Start(offset)).ok()?;
    let mut b = [0u8; 4];
    r.read_exact(&mut b).ok()?;
    read_u32_slice(&b, 0, be)
}

fn extract_raf_preview<R: Read + Seek>(r: &mut R, file_len: u64) -> Option<(Vec<u8>, u16)> {
    if file_len < RAF_HEADER_MIN_BYTES {
        return None;
    }
    let hdr = read_exact_at(r, 0, RAF_HEADER_MIN_BYTES as usize)?;
    if !hdr.starts_with(RAF_MAGIC) {
        return None;
    }
    let jpeg_offset = u32::from_be_bytes(hdr[84..88].try_into().ok()?) as u64;
    let jpeg_length = u32::from_be_bytes(hdr[88..92].try_into().ok()?) as u64;
    if jpeg_offset < RAF_HEADER_MIN_BYTES || !is_valid_jpeg_span(jpeg_offset, jpeg_length, file_len)
    {
        return None;
    }
    let jpeg = read_exact_at(r, jpeg_offset, usize::try_from(jpeg_length).ok()?)?;
    if !has_jpeg_soi(&jpeg) {
        return None;
    }
    let (lossless, app1_ori) = inspect_jpeg_header(&jpeg);
    if lossless {
        return None;
    }
    Some((jpeg, app1_ori.unwrap_or(1)))
}

#[derive(Default)]
struct IfdScanSummary {
    orientation: Option<u16>,
    compression: Option<u32>,
    photometric: Option<u32>,
    jpeg_offset: Option<u64>,
    jpeg_length: Option<u64>,
    strip_offset: Option<u64>,
    strip_length: Option<u64>,
    rw2_jpeg: Option<(u64, u64)>,
    sub_ifds: Vec<u64>,
    next_ifd: Option<u64>,
}

fn scan_tiff_ifd_stream<R: Read + Seek>(
    r: &mut R,
    ifd_offset: u64,
    file_len: u64,
    be: bool,
    is_rw2: bool,
) -> Option<IfdScanSummary> {
    if ifd_offset < 8 || ifd_offset.checked_add(2)? > file_len {
        return None;
    }
    r.seek(SeekFrom::Start(ifd_offset)).ok()?;
    let mut cnt_buf = [0u8; 2];
    r.read_exact(&mut cnt_buf).ok()?;
    let entry_count = read_u16_slice(&cnt_buf, 0, be)? as usize;
    if entry_count == 0 || entry_count > MAX_IFD_ENTRIES {
        return None;
    }

    let entries_len = entry_count.checked_mul(12)?;
    let entries_end = ifd_offset.checked_add(2)?.checked_add(entries_len as u64)?;
    if entries_end > file_len {
        return None;
    }
    let mut entries_buf = vec![0u8; entries_len];
    r.read_exact(&mut entries_buf).ok()?;

    let next_ifd = if entries_end.checked_add(4).is_some_and(|e| e <= file_len) {
        let mut next_buf = [0u8; 4];
        r.read_exact(&mut next_buf).ok().and_then(|()| {
            let off = read_u32_slice(&next_buf, 0, be)? as u64;
            (off >= 8 && off < file_len).then_some(off)
        })
    } else {
        None
    };

    let mut summary = IfdScanSummary {
        next_ifd,
        ..Default::default()
    };
    let mut deferred_subifd_arrays: Vec<(u64, usize)> = Vec::new();
    let mut deferred_jpeg_off_ptr: Option<u64> = None;
    let mut deferred_jpeg_len_ptr: Option<u64> = None;

    for idx in 0..entry_count {
        let base = idx * 12;
        let tag = read_u16_slice(&entries_buf, base, be)?;
        let ty = read_u16_slice(&entries_buf, base + 2, be)?;
        let count = read_u32_slice(&entries_buf, base + 4, be)?;
        if count == 0 {
            continue;
        }
        let val: [u8; 4] = entries_buf[base + 8..base + 12].try_into().ok()?;
        match tag {
            TAG_ORIENTATION => {
                if let Some(v) = read_inline_scalar(&val, ty, be).filter(|v| (1..=8).contains(v)) {
                    summary.orientation = Some(v as u16);
                }
            }
            TAG_COMPRESSION => summary.compression = read_inline_scalar(&val, ty, be),
            TAG_PHOTOMETRIC => summary.photometric = read_inline_scalar(&val, ty, be),
            TAG_JPEG_INTERCHANGE_FORMAT if count == 1 => {
                summary.jpeg_offset = read_inline_scalar(&val, ty, be).map(u64::from);
            }
            TAG_JPEG_INTERCHANGE_FORMAT if ty == 4 || ty == 13 => {
                deferred_jpeg_off_ptr = read_u32_slice(&val, 0, be).map(u64::from);
            }
            TAG_JPEG_INTERCHANGE_LENGTH if count == 1 => {
                summary.jpeg_length = read_inline_scalar(&val, ty, be).map(u64::from);
            }
            TAG_JPEG_INTERCHANGE_LENGTH if ty == 4 => {
                deferred_jpeg_len_ptr = read_u32_slice(&val, 0, be).map(u64::from);
            }
            TAG_STRIP_OFFSETS if count == 1 => {
                summary.strip_offset = read_inline_scalar(&val, ty, be).map(u64::from);
            }
            TAG_STRIP_BYTE_COUNTS if count == 1 => {
                summary.strip_length = read_inline_scalar(&val, ty, be).map(u64::from);
            }
            TAG_RW2_JPG_FROM_RAW if is_rw2 && (ty == 1 || ty == 7) => {
                if let Some(off) = read_u32_slice(&val, 0, be).map(u64::from) {
                    summary.rw2_jpeg = Some((off, u64::from(count)));
                }
            }
            TAG_SUB_IFDS if ty == 4 || ty == 13 => {
                if count == 1 {
                    if let Some(o) = read_u32_slice(&val, 0, be)
                        .map(u64::from)
                        .filter(|&o| o >= 8 && o < file_len)
                    {
                        summary.sub_ifds.push(o);
                    }
                } else if let Some(arr_off) = read_u32_slice(&val, 0, be).map(u64::from) {
                    deferred_subifd_arrays
                        .push((arr_off, (count as usize).min(MAX_SUBIFDS_PER_IFD)));
                }
            }
            _ => {}
        }
    }

    if summary.jpeg_offset.is_none() {
        summary.jpeg_offset = deferred_jpeg_off_ptr
            .and_then(|p| read_first_u32_at(r, p, file_len, be))
            .map(u64::from);
    }
    if summary.jpeg_length.is_none() {
        summary.jpeg_length = deferred_jpeg_len_ptr
            .and_then(|p| read_first_u32_at(r, p, file_len, be))
            .map(u64::from);
    }
    for (arr_off, n) in deferred_subifd_arrays {
        let byte_len = n.saturating_mul(4);
        if arr_off < 8
            || !arr_off
                .checked_add(byte_len as u64)
                .is_some_and(|e| e <= file_len)
        {
            continue;
        }
        let Some(raw) = read_exact_at(r, arr_off, byte_len) else {
            continue;
        };
        for i in 0..n {
            if let Some(o) = read_u32_slice(&raw, i * 4, be)
                .map(u64::from)
                .filter(|&o| o >= 8 && o < file_len)
            {
                summary.sub_ifds.push(o);
            }
        }
    }
    Some(summary)
}

fn extract_tiff_raw_preview<R: Read + Seek>(r: &mut R, file_len: u64) -> Option<(Vec<u8>, u16)> {
    if file_len < 16 {
        return None;
    }
    let hdr = read_exact_at(r, 0, 8)?;
    let be = match &hdr[0..2] {
        b"II" => false,
        b"MM" => true,
        _ => return None,
    };
    let magic = read_u16_slice(&hdr, 2, be)?;
    let is_rw2 = !be && magic == TIFF_MAGIC_RW2;
    if magic != TIFF_MAGIC_STANDARD
        && !(!be
            && matches!(
                magic,
                TIFF_MAGIC_ORF_RO | TIFF_MAGIC_ORF_RS | TIFF_MAGIC_RW2
            ))
    {
        return None;
    }
    let ifd0_offset = read_u32_slice(&hdr, 4, be)? as u64;
    if ifd0_offset < 8 || ifd0_offset >= file_len {
        return None;
    }

    let mut queue: VecDeque<(u64, bool)> = VecDeque::from([(ifd0_offset, true)]);
    let mut visited: HashSet<u64> = HashSet::new();
    let mut candidates: Vec<(u64, u64)> = Vec::new();
    let mut ifd0_orientation: Option<u16> = None;

    while let Some((offset, is_ifd0)) = queue.pop_front() {
        if visited.len() >= MAX_IFD_VISITS || !visited.insert(offset) {
            continue;
        }
        let Some(s) = scan_tiff_ifd_stream(r, offset, file_len, be, is_rw2) else {
            continue;
        };
        if is_ifd0 {
            ifd0_orientation = s.orientation;
        }
        if let Some(pair) = s
            .jpeg_offset
            .zip(s.jpeg_length)
            .filter(|&(o, l)| is_valid_jpeg_span(o, l, file_len))
        {
            candidates.push(pair);
        }
        let strip_ok = matches!(s.compression, Some(6 | 7))
            && !matches!(
                s.photometric,
                Some(PHOTOMETRIC_CFA | PHOTOMETRIC_LINEAR_RAW)
            );
        if let Some(pair) = s
            .strip_offset
            .zip(s.strip_length)
            .filter(|&(o, l)| strip_ok && is_valid_jpeg_span(o, l, file_len))
        {
            candidates.push(pair);
        }
        if let Some(pair) = s
            .rw2_jpeg
            .filter(|&(o, l)| is_valid_jpeg_span(o, l, file_len))
        {
            candidates.push(pair);
        }
        for sub_off in s.sub_ifds {
            if !visited.contains(&sub_off) {
                queue.push_back((sub_off, false));
            }
        }
        if let Some(next_off) = s.next_ifd.filter(|o| !visited.contains(o)) {
            queue.push_back((next_off, false));
        }
    }

    candidates.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    candidates.dedup();

    for (off, len) in candidates {
        let mut soi = [0u8; 3];
        if r.seek(SeekFrom::Start(off)).is_err()
            || r.read_exact(&mut soi).is_err()
            || !has_jpeg_soi(&soi)
        {
            continue;
        }
        let Ok(len_usize) = usize::try_from(len) else {
            continue;
        };
        let Some(jpeg) = read_exact_at(r, off, len_usize) else {
            continue;
        };
        let (lossless, app1_ori) = inspect_jpeg_header(&jpeg);
        if lossless {
            continue;
        }
        return Some((jpeg, ifd0_orientation.or(app1_ori).unwrap_or(1)));
    }
    None
}

/// Streaming O(1) `Seek` embedded preview extractor for Fujifilm `.RAF` and TIFF-based RAWs
/// (`.CR2`, `.ARW`, `.NEF`, `.DNG`, `.ORF`, `.RW2`, `.PEF`, `.SRW`).
pub fn extract_raw_preview_jpeg_with_orientation_from_reader<R: Read + Seek>(
    reader: &mut R,
) -> Option<(Vec<u8>, u16)> {
    let file_len = reader.seek(SeekFrom::End(0)).ok()?;
    if file_len < 16 {
        return None;
    }
    let probe = read_exact_at(reader, 0, 16)?;
    if probe.as_slice() == RAF_MAGIC {
        extract_raf_preview(reader, file_len)
    } else {
        extract_tiff_raw_preview(reader, file_len)
    }
}

/// Extracts the largest valid embedded JPEG preview and EXIF orientation (`1..=8`) from a
/// worldwide RAW file on disk using O(1) `Seek` I/O (skipping full sensor payloads).
pub fn extract_raw_preview_jpeg_with_orientation_from_path(path: &Path) -> Option<(Vec<u8>, u16)> {
    if !is_worldwide_raw_preview_path(path) {
        return None;
    }
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    extract_raw_preview_jpeg_with_orientation_from_reader(&mut reader)
}

/// Applies standard EXIF orientation (`1..=8`) to return an upright `DynamicImage`.
pub fn apply_exif_orientation(img: DynamicImage, orientation: u16) -> DynamicImage {
    match orientation {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate270().fliph(),
        8 => img.rotate270(),
        _ => img,
    }
}

/// Fast O(1) embedded JPEG preview loader for worldwide RAW formats
/// (`.RAF`, `.CR2`, `.ARW`, `.NEF`, `.DNG`, `.ORF`, `.RW2`, `.PEF`, `.SRW`).
/// Decodes only the embedded preview JPEG and applies EXIF orientation (`1..=8`) upright.
pub fn decode_worldwide_raw_preview_image(path: &Path) -> Option<DynamicImage> {
    let (jpeg, orientation) = extract_raw_preview_jpeg_with_orientation_from_path(path)?;
    let img = image::load_from_memory(&jpeg).ok()?;
    Some(apply_exif_orientation(img, orientation))
}
