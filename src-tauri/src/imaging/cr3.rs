use std::fs::File;
use std::io::{BufReader, Cursor, Read, Seek, SeekFrom};
use std::path::Path;

use image::ImageReader;

use crate::imaging::cr3_boxes::{
    build_tiff_ifd, e16, e32, find_embedded_jpeg, ftyp_declares_crx, parse_cmt3_lens_model,
    parse_tiff_ifd, read_box_header, read_span_bytes, read_uuid_header, wrap_box, ScanOptions,
    ScanResult, MAX_CMT_BYTES, MAX_FTYP_BYTES, MAX_PRVW_BYTES, MAX_THMB_BYTES, MAX_XMP_BYTES,
};
use crate::imaging::exif::parse_exif_datetime_to_iso8601;
use crate::models::ExifData;

pub use crate::imaging::cr3_boxes::{Cr3Metadata, CANON_META_UUID, CANON_PRVW_UUID, XMP_UUID};

fn decode_xmp_bytes(raw: &[u8]) -> Option<String> {
    let trimmed = raw
        .iter()
        .rposition(|&b| b != 0)
        .map(|i| &raw[..=i])
        .unwrap_or(&[]);
    if trimmed.is_empty() {
        return None;
    }
    std::str::from_utf8(trimmed)
        .ok()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn scan_canon_meta_uuid<R: Read + Seek>(
    r: &mut R,
    start: u64,
    end: u64,
    opts: ScanOptions,
    res: &mut ScanResult,
    dts: &mut [Option<String>; 4],
    cmt3_lens: &mut Option<String>,
) {
    let mut pos = start;
    while let Some(child) = read_box_header(r, pos, end) {
        match &child.kind {
            b"CMT1" | b"CMT2" if opts.want_meta => {
                if let Some(payload) =
                    read_span_bytes(r, child.payload_start, child.payload_end, MAX_CMT_BYTES)
                {
                    let _ = parse_tiff_ifd(&payload, &mut res.meta, dts);
                }
            }
            b"CMT3" if opts.want_meta && cmt3_lens.is_none() => {
                if let Some(payload) =
                    read_span_bytes(r, child.payload_start, child.payload_end, MAX_CMT_BYTES)
                {
                    *cmt3_lens = parse_cmt3_lens_model(&payload);
                }
            }
            b"CMT4" if opts.want_meta && res.meta.cmt4_gps.is_none() => {
                if let Some(payload) =
                    read_span_bytes(r, child.payload_start, child.payload_end, MAX_CMT_BYTES)
                {
                    if payload.len() >= 10 {
                        res.meta.cmt4_gps = Some(payload);
                    }
                }
            }
            b"THMB" if opts.want_thumb && res.thumb_jpeg.is_none() => {
                if let Some(payload) =
                    read_span_bytes(r, child.payload_start, child.payload_end, MAX_THMB_BYTES)
                {
                    res.thumb_jpeg = find_embedded_jpeg(&payload).map(Vec::from);
                }
            }
            _ => {}
        }
        pos = child.payload_end;
    }
}

fn scan_moov_box<R: Read + Seek>(
    r: &mut R,
    start: u64,
    end: u64,
    opts: ScanOptions,
    res: &mut ScanResult,
    dts: &mut [Option<String>; 4],
    cmt3_lens: &mut Option<String>,
) {
    let mut pos = start;
    while let Some(child) = read_box_header(r, pos, end) {
        if &child.kind == b"uuid" {
            match read_uuid_header(r, child.payload_start, child.payload_end) {
                Some(CANON_META_UUID) => {
                    scan_canon_meta_uuid(
                        r,
                        child.payload_start + 16,
                        child.payload_end,
                        opts,
                        res,
                        dts,
                        cmt3_lens,
                    );
                }
                Some(XMP_UUID) if opts.want_meta && res.meta.xmp_xml.is_none() => {
                    if let Some(payload) = read_span_bytes(
                        r,
                        child.payload_start + 16,
                        child.payload_end,
                        MAX_XMP_BYTES,
                    ) {
                        res.meta.xmp_xml = decode_xmp_bytes(&payload);
                    }
                }
                _ => {}
            }
        }
        pos = child.payload_end;
    }
}

fn scan_prvw_children<R: Read + Seek>(r: &mut R, start: u64, end: u64) -> Option<Vec<u8>> {
    let mut pos = start;
    while let Some(child) = read_box_header(r, pos, end) {
        if &child.kind == b"PRVW" {
            let payload =
                read_span_bytes(r, child.payload_start, child.payload_end, MAX_PRVW_BYTES)?;
            if let Some(jpeg) = find_embedded_jpeg(&payload) {
                return Some(jpeg.to_vec());
            }
        }
        pos = child.payload_end;
    }
    None
}

fn scan_prvw_uuid<R: Read + Seek>(r: &mut R, start: u64, end: u64) -> Option<Vec<u8>> {
    if let Some(jpeg) = scan_prvw_children(r, start, end) {
        return Some(jpeg);
    }
    if start.checked_add(8).is_some_and(|off| off < end) {
        if let Some(jpeg) = scan_prvw_children(r, start + 8, end) {
            return Some(jpeg);
        }
    }
    let payload = read_span_bytes(r, start, end, MAX_PRVW_BYTES)?;
    find_embedded_jpeg(&payload).map(Vec::from)
}

/// Streaming `Seek` ISOBMFF box walker that skips `mdat` and unrecognized boxes in O(1)
/// without reading their payload bytes into memory.
fn scan_cr3_stream<R: Read + Seek>(r: &mut R, opts: ScanOptions) -> ScanResult {
    let Ok(file_len) = r.seek(SeekFrom::End(0)) else {
        return ScanResult::default();
    };
    if r.seek(SeekFrom::Start(0)).is_err() {
        return ScanResult::default();
    }

    let mut res = ScanResult::default();
    res.meta.orientation = 1;
    let mut dts: [Option<String>; 4] = [None, None, None, None];
    let mut cmt3_lens: Option<String> = None;
    let mut seen_ftyp = false;
    let mut prvw_uuid_span: Option<(u64, u64)> = None;

    let mut pos = 0u64;
    while let Some(top) = read_box_header(r, pos, file_len) {
        match &top.kind {
            b"ftyp" => {
                seen_ftyp = true;
                if let Some(payload) =
                    read_span_bytes(r, top.payload_start, top.payload_end, MAX_FTYP_BYTES)
                {
                    res.meta.is_cr3 = ftyp_declares_crx(&payload);
                }
                if !res.meta.is_cr3 {
                    return ScanResult::default();
                }
            }
            b"moov" if opts.want_meta || opts.want_thumb => {
                scan_moov_box(
                    r,
                    top.payload_start,
                    top.payload_end,
                    opts,
                    &mut res,
                    &mut dts,
                    &mut cmt3_lens,
                );
            }
            b"uuid" => {
                if let Some(uuid) = read_uuid_header(r, top.payload_start, top.payload_end) {
                    if uuid == CANON_PRVW_UUID && prvw_uuid_span.is_none() {
                        prvw_uuid_span = Some((top.payload_start + 16, top.payload_end));
                    } else if uuid == XMP_UUID && opts.want_meta && res.meta.xmp_xml.is_none() {
                        if let Some(payload) = read_span_bytes(
                            r,
                            top.payload_start + 16,
                            top.payload_end,
                            MAX_XMP_BYTES,
                        ) {
                            res.meta.xmp_xml = decode_xmp_bytes(&payload);
                        }
                    }
                }
            }
            // `mdat` and all other boxes are skipped in O(1) via `SeekFrom::Start(top.payload_end)`
            _ => {}
        }
        pos = top.payload_end;
    }

    if !seen_ftyp || !res.meta.is_cr3 {
        return ScanResult::default();
    }

    if opts.want_meta {
        if res.meta.exif.lens.is_none() {
            res.meta.exif.lens = cmt3_lens;
        }
        res.meta.captured_at = dts[0]
            .as_ref()
            .or(dts[1].as_ref())
            .or(dts[2].as_ref())
            .and_then(|dt| parse_exif_datetime_to_iso8601(dt, dts[3].as_deref()));
    }

    let need_prvw_for_dims = opts.want_meta && (res.meta.width == 0 || res.meta.height == 0);
    let need_prvw_for_thumb = opts.want_thumb && res.thumb_jpeg.is_none();
    if opts.want_preview || need_prvw_for_thumb || need_prvw_for_dims {
        if let Some((start, end)) = prvw_uuid_span {
            res.preview_jpeg = scan_prvw_uuid(r, start, end);
        }
    }

    if need_prvw_for_dims {
        if let Some((w, h)) = res.preview_jpeg.as_deref().and_then(|j| {
            ImageReader::new(Cursor::new(j))
                .with_guessed_format()
                .ok()?
                .into_dimensions()
                .ok()
        }) {
            res.meta.width = w;
            res.meta.height = h;
        }
    }

    res
}

fn scan_cr3_bytes(bytes: &[u8], opts: ScanOptions) -> ScanResult {
    let mut cursor = Cursor::new(bytes);
    scan_cr3_stream(&mut cursor, opts)
}

fn scan_cr3_path(path: &Path, opts: ScanOptions) -> Option<ScanResult> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    Some(scan_cr3_stream(&mut reader, opts))
}

const OPTS_IS_CR3: ScanOptions = ScanOptions {
    want_meta: false,
    want_thumb: false,
    want_preview: false,
};
const OPTS_META: ScanOptions = ScanOptions {
    want_meta: true,
    want_thumb: false,
    want_preview: false,
};
const OPTS_THUMB: ScanOptions = ScanOptions {
    want_meta: false,
    want_thumb: true,
    want_preview: false,
};
const OPTS_PREVIEW: ScanOptions = ScanOptions {
    want_meta: false,
    want_thumb: false,
    want_preview: true,
};

/// Returns `true` if `bytes` contains an ISOBMFF `ftyp` box declaring brand `"crx "`.
pub fn is_cr3_bytes(bytes: &[u8]) -> bool {
    scan_cr3_bytes(bytes, OPTS_IS_CR3).meta.is_cr3
}

/// Streaming parser for Canon CR3 `CMT1` (IFD0), `CMT2` (ExifIFD), and `PRVW` dimensions.
/// Skips `mdat` in O(1) via `Seek`.
pub fn parse_cr3_metadata_reader<R: Read + Seek>(reader: &mut R) -> Cr3Metadata {
    scan_cr3_stream(reader, OPTS_META).meta
}

/// Parses Canon CR3 ISOBMFF `CMT1` (IFD0), `CMT2` (ExifIFD), and `PRVW` dimensions from bytes.
pub fn parse_cr3_metadata(bytes: &[u8]) -> Cr3Metadata {
    scan_cr3_bytes(bytes, OPTS_META).meta
}

/// Streaming parser for a `.CR3` file on disk that skips `mdat` in O(1) via `Seek`.
pub fn parse_cr3_metadata_from_path(path: &Path) -> Cr3Metadata {
    scan_cr3_path(path, OPTS_META)
        .map(|r| r.meta)
        .unwrap_or_default()
}

/// Extracts Canon CR3 EXIF metadata and ISO-8601 capture timestamp from raw bytes.
pub fn extract_cr3_exif(bytes: &[u8]) -> (ExifData, Option<String>) {
    let m = parse_cr3_metadata(bytes);
    (m.exif, m.captured_at)
}

/// Streams a `.CR3` file from disk (skipping `mdat` in O(1)) and extracts `CMT1`/`CMT2` EXIF.
pub fn extract_cr3_exif_from_path(path: &Path) -> (ExifData, Option<String>) {
    let m = parse_cr3_metadata_from_path(path);
    (m.exif, m.captured_at)
}

/// Extracts the embedded large `PRVW` JPEG preview from a Canon `.CR3` byte slice.
pub fn extract_cr3_preview_jpeg(bytes: &[u8]) -> Option<Vec<u8>> {
    scan_cr3_bytes(bytes, OPTS_PREVIEW).preview_jpeg
}

/// Extracts the embedded `THMB` JPEG thumbnail (falling back to `PRVW`) from a Canon `.CR3` slice.
pub fn extract_cr3_thumbnail_jpeg(bytes: &[u8]) -> Option<Vec<u8>> {
    let res = scan_cr3_bytes(bytes, OPTS_THUMB);
    res.thumb_jpeg.or(res.preview_jpeg)
}

/// Streams a `.CR3` file from disk (skipping `mdat` in O(1)) and extracts its embedded `PRVW` JPEG.
pub fn extract_cr3_preview_jpeg_from_path(path: &Path) -> Option<Vec<u8>> {
    scan_cr3_path(path, OPTS_PREVIEW)?.preview_jpeg
}

/// Streams a `.CR3` file once (skipping `mdat` in O(1)) and extracts its embedded `PRVW` JPEG
/// alongside its `CMT1` EXIF orientation tag (`1..=8`).
pub fn extract_cr3_preview_jpeg_with_orientation_from_path(path: &Path) -> Option<(Vec<u8>, u16)> {
    let res = scan_cr3_path(
        path,
        ScanOptions {
            want_meta: true,
            want_thumb: false,
            want_preview: true,
        },
    )?;
    res.preview_jpeg.map(|jpeg| (jpeg, res.meta.orientation))
}

/// Streams a `.CR3` file from disk (skipping `mdat` in O(1)) and extracts its embedded `THMB` JPEG
/// (falling back to `PRVW` when `THMB` is absent).
pub fn extract_cr3_thumbnail_jpeg_from_path(path: &Path) -> Option<Vec<u8>> {
    let res = scan_cr3_path(path, OPTS_THUMB)?;
    res.thumb_jpeg.or(res.preview_jpeg)
}

/// Streams a `.CR3` file from disk (skipping `mdat` in O(1)) and returns its embedded `PRVW` or `THMB` JPEG.
pub fn extract_cr3_embedded_jpeg_from_path(path: &Path, prefer_preview: bool) -> Option<Vec<u8>> {
    let res = scan_cr3_path(
        path,
        ScanOptions {
            want_meta: false,
            want_thumb: true,
            want_preview: prefer_preview,
        },
    )?;
    if prefer_preview {
        res.preview_jpeg.or(res.thumb_jpeg)
    } else {
        res.thumb_jpeg.or(res.preview_jpeg)
    }
}

/// Fast header-only dimension lookup for `.CR3` files from `CMT2` / `PRVW` SOF (orientation-aware,
/// skipping `mdat` in O(1)).
pub fn read_cr3_metadata_dimensions(path: &Path) -> Option<(u32, u32)> {
    let m = parse_cr3_metadata_from_path(path);
    (m.is_cr3 && m.width > 0 && m.height > 0).then_some(if matches!(m.orientation, 5..=8) {
        (m.height, m.width)
    } else {
        (m.width, m.height)
    })
}

/// Builds a spec-compliant synthetic Canon EOS R50 `.CR3` ISOBMFF binary containing
/// `ftyp crx `, `moov -> uuid -> CMT1/CMT2/THMB`, and top-level `uuid -> PRVW` JPEG.
pub fn build_synthetic_cr3_fixture(
    be: bool,
    preview_jpeg: &[u8],
    thumb_jpeg: &[u8],
    width: u32,
    height: u32,
) -> Vec<u8> {
    build_synthetic_cr3_fixture_with_mdat(be, preview_jpeg, thumb_jpeg, width, height, 0)
}

/// Builds a synthetic Canon EOS R50 `.CR3` ISOBMFF binary with an optional `mdat` box of
/// `mdat_payload_bytes` placed between `moov` and `uuid(PRVW)` to exercise O(1) `Seek` skipping.
pub fn build_synthetic_cr3_fixture_with_mdat(
    be: bool,
    preview_jpeg: &[u8],
    thumb_jpeg: &[u8],
    width: u32,
    height: u32,
    mdat_payload_bytes: usize,
) -> Vec<u8> {
    let asc = |t, s: &str| {
        let mut b = Vec::with_capacity(s.len() + 1);
        b.extend_from_slice(s.as_bytes());
        b.push(0);
        (t, 2u16, b.len() as u32, b)
    };
    let rat = |t, n, d| {
        let mut b = Vec::with_capacity(8);
        b.extend_from_slice(&e32(be, n));
        b.extend_from_slice(&e32(be, d));
        (t, 5u16, 1u32, b)
    };
    let cmt1 = build_tiff_ifd(
        be,
        &[
            asc(0x010F, "Canon"),
            asc(0x0110, "Canon EOS R50"),
            (0x0112, 3, 1, e16(be, 1).to_vec()),
            asc(0x0132, "2026:05:14 16:42:10"),
        ],
    );
    let cmt2 = build_tiff_ifd(
        be,
        &[
            rat(0x829A, 1, 500),
            rat(0x829D, 56, 10),
            (0x8827, 3, 1, e16(be, 200).to_vec()),
            asc(0x9003, "2026:05:14 16:42:10"),
            rat(0x920A, 35, 1),
            (0xA002, 4, 1, e32(be, width).to_vec()),
            (0xA003, 4, 1, e32(be, height).to_vec()),
            asc(0xA434, "RF-S18-45mm F4.5-6.3 IS STM"),
        ],
    );

    let mut thmb_payload = Vec::with_capacity(16 + thumb_jpeg.len());
    thmb_payload.extend_from_slice(&[0u8; 16]);
    thmb_payload.extend_from_slice(thumb_jpeg);

    let mut meta = Vec::new();
    meta.extend_from_slice(&CANON_META_UUID);
    meta.extend_from_slice(&wrap_box(b"CMT1", &cmt1));
    meta.extend_from_slice(&wrap_box(b"CMT2", &cmt2));
    meta.extend_from_slice(&wrap_box(b"THMB", &thmb_payload));

    let mut prvw_payload = Vec::with_capacity(16 + preview_jpeg.len());
    prvw_payload.extend_from_slice(&[0u8; 16]);
    prvw_payload.extend_from_slice(preview_jpeg);

    let mut prvw = Vec::new();
    prvw.extend_from_slice(&CANON_PRVW_UUID);
    prvw.extend_from_slice(&wrap_box(b"PRVW", &prvw_payload));

    let mut out = wrap_box(b"ftyp", b"crx \x00\x00\x00\x01crx isom");
    out.extend_from_slice(&wrap_box(b"moov", &wrap_box(b"uuid", &meta)));
    if mdat_payload_bytes > 0 {
        let mdat_payload = vec![0xAAu8; mdat_payload_bytes];
        out.extend_from_slice(&wrap_box(b"mdat", &mdat_payload));
    }
    out.extend_from_slice(&wrap_box(b"uuid", &prvw));
    out
}
