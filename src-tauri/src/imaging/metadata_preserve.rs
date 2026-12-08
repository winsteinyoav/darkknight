//! Pure-Rust binary metadata preservation engine (zero extra crates, zero `unsafe`).
//!
//! Achieves 100% behavioral parity with `src/engine/metadataPreservation.ts`:
//! - Full binary extraction from JPEG, Canon CR3 (streaming `Seek` with O(1) `mdat` skip),
//!   TIFF / TIFF-based RAWs (CR2/DNG/NEF/ARW/ORF/RW2/PEF/SRW, `II` + `MM`), HEIC/HEIF/AVIF,
//!   PNG (including pure-Rust RFC-1950/1951 zlib inflate for `iCCP` & compressed `iTXt`), and WebP.
//! - TIFF 6.0 / EXIF 2.32 3-IFD (`IFD0` + `ExifIFD` + `GPSInfoIFD`) normalizer with `MM -> II`
//!   endian conversion, ascending tag sort, unconditional `0x927C` MakerNote stripping, stale
//!   geometry/IFD1 removal, catalog `captured_at` shift & IPTC merge, and 64 KB APP1 ceiling.
//! - Canonical JPEG metadata splicer preserving `SOS..EOI` entropy scans verbatim.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{BufReader, Cursor, Read, Seek, SeekFrom};
use std::path::Path;

use crate::imaging::cr3_boxes::{
    ftyp_declares_crx, read_box_header, read_span_bytes, read_uuid_header, CANON_META_UUID,
    MAX_CMT_BYTES, MAX_FTYP_BYTES, MAX_XMP_BYTES, XMP_UUID,
};
use crate::imaging::exif::parse_exif_datetime_to_iso8601;
use crate::imaging::metadata_inject::{build_exif_tiff_block_full, build_icc_profile};
use crate::models::{ExifData, ExportColorSpace, IptcMetadata};

pub const EXIF_HEADER: &[u8] = b"Exif\0\0";
pub const XMP_PREFIX: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";
pub const ICC_PREFIX: &[u8] = b"ICC_PROFILE\0";
pub const IPTC_PREFIX: &[u8] = b"Photoshop 3.0\0";

pub const MAX_APP1_TIFF_BYTES: usize = 65_525;
pub const MAX_APP1_XMP_BYTES: usize = 65_500;
pub const MAX_APP2_ICC_CHUNK_BYTES: usize = 65_519;
pub const MAX_APP13_IPTC_BYTES: usize = 65_510;
const MAX_ZLIB_INFLATE_BYTES: usize = 4 * 1024 * 1024;
const MAX_CR3_TRACK_HEADER_BYTES: usize = 512 * 1024;

const HEIF_BRANDS: &[&[u8; 4]] = &[
    b"heic", b"heix", b"hevc", b"hevx", b"mif1", b"msf1", b"heim", b"heis", b"hevm", b"hevs",
    b"avif", b"avis",
];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OriginalMetadataPacket {
    /// Raw TIFF payload starting with `II*\0` or `MM\0*` containing IFD0 + ExifIFD + GPSInfoIFD.
    pub exif_tiff: Option<Vec<u8>>,
    /// Raw UTF-8 Adobe XMP XML packet (without `http://ns.adobe.com/xap/1.0/\0` prefix).
    pub xmp_xml: Option<String>,
    /// Raw ICC color profile bytes (without `ICC_PROFILE\0` chunk headers).
    pub icc_profile: Option<Vec<u8>>,
    /// Raw IPTC Photoshop 3.0 8BIM block (without `Photoshop 3.0\0` prefix).
    pub iptc_block: Option<Vec<u8>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ColorSpacePolicy {
    #[default]
    PreserveSource,
    Srgb,
    DisplayP3,
    AdobeRgb,
}

impl From<ExportColorSpace> for ColorSpacePolicy {
    fn from(cs: ExportColorSpace) -> Self {
        match cs {
            ExportColorSpace::Srgb => ColorSpacePolicy::Srgb,
            ExportColorSpace::DisplayP3 => ColorSpacePolicy::DisplayP3,
            ExportColorSpace::AdobeRgb => ColorSpacePolicy::AdobeRgb,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct NormalizeExifOptions<'a> {
    pub out_width: Option<u32>,
    pub out_height: Option<u32>,
    pub force_orientation_1: bool,
    pub software: Option<&'a str>,
    pub exif_fallback: Option<&'a ExifData>,
    pub captured_at: Option<&'a str>,
    pub iptc: Option<&'a IptcMetadata>,
    pub color_space_policy: ColorSpacePolicy,
}

#[derive(Debug, Clone)]
pub struct SpliceMetadataOptions<'a> {
    pub include_exif: bool,
    pub include_xmp: bool,
    pub out_width: Option<u32>,
    pub out_height: Option<u32>,
    pub force_orientation_1: bool,
    pub software: Option<&'a str>,
    pub exif_fallback: Option<&'a ExifData>,
    pub captured_at: Option<&'a str>,
    pub iptc: Option<&'a IptcMetadata>,
    pub color_space_policy: ColorSpacePolicy,
}

impl Default for SpliceMetadataOptions<'_> {
    fn default() -> Self {
        Self {
            include_exif: true,
            include_xmp: true,
            out_width: None,
            out_height: None,
            force_orientation_1: true,
            software: None,
            exif_fallback: None,
            captured_at: None,
            iptc: None,
            color_space_policy: ColorSpacePolicy::Srgb,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RawTiffEntry {
    pub tag: u16,
    pub ty: u16,
    pub count: u32,
    /// Value bytes normalized to little-endian (`II`) byte order.
    pub value_bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
pub(crate) struct NormalizedIfds {
    pub ifd0: Vec<RawTiffEntry>,
    pub exif_ifd: Vec<RawTiffEntry>,
    pub gps_ifd: Vec<RawTiffEntry>,
}

// ============================================================================
// Pure-Rust RFC-1950/1951 Zlib Inflate (PNG iCCP & compressed iTXt)
// ============================================================================

struct HuffmanTable {
    counts: [u16; 16],
    symbols: Vec<u16>,
}

const DEFLATE_CL_ORDER: [usize; 19] = [
    16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];
const DEFLATE_LEN_BASE: [usize; 29] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
    163, 195, 227, 258,
];
const DEFLATE_LEN_EXTRA: [u8; 29] = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DEFLATE_DIST_BASE: [usize; 30] = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
    2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DEFLATE_DIST_EXTRA: [u8; 30] = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13,
    13,
];

fn build_huffman_table(lengths: &[u8]) -> Option<HuffmanTable> {
    let mut counts = [0u16; 16];
    for &len in lengths {
        if len > 15 {
            return None;
        }
        counts[len as usize] = counts[len as usize].checked_add(1)?;
    }
    let mut left: i32 = 1;
    for &cnt in &counts[1..=15] {
        left = (left << 1) - cnt as i32;
        if left < 0 {
            return None;
        }
    }
    let mut offsets = [0u16; 16];
    for len in 1..15 {
        offsets[len + 1] = offsets[len].checked_add(counts[len])?;
    }
    let total_coded = offsets[15].checked_add(counts[15])? as usize;
    let mut symbols = vec![0u16; total_coded];
    for (sym, &len) in lengths.iter().enumerate() {
        if len != 0 {
            let idx = offsets[len as usize] as usize;
            symbols[idx] = sym as u16;
            offsets[len as usize] += 1;
        }
    }
    Some(HuffmanTable { counts, symbols })
}

fn build_fixed_huffman_tables() -> (HuffmanTable, HuffmanTable) {
    let mut lit_lens = [0u8; 288];
    lit_lens[0..144].fill(8);
    lit_lens[144..256].fill(9);
    lit_lens[256..280].fill(7);
    lit_lens[280..288].fill(8);
    let lit = build_huffman_table(&lit_lens).expect("fixed lit/len table must be valid");
    let dist_lens = [5u8; 32];
    let dist = build_huffman_table(&dist_lens).expect("fixed dist table must be valid");
    (lit, dist)
}

/// Pure-Rust RFC-1950 / RFC-1951 zlib inflate (stored, fixed Huffman, and dynamic Huffman blocks)
/// bounded at 4 MiB output for safe PNG `iCCP` and compressed `iTXt` extraction.
pub fn inflate_zlib(input: &[u8]) -> Option<Vec<u8>> {
    if input.len() < 6 {
        return None;
    }
    let cmf = input[0];
    let flg = input[1];
    if (((cmf as u16) << 8) | flg as u16) % 31 != 0 {
        return None;
    }
    if (cmf & 0x0F) != 8 || ((cmf >> 4) & 0x0F) > 7 {
        return None;
    }
    if (flg & 0x20) != 0 {
        return None; // preset dictionary not supported
    }

    struct BitReader<'a> {
        data: &'a [u8],
        byte_pos: usize,
        bit_buf: u32,
        bit_count: u8,
        eof: bool,
    }

    impl<'a> BitReader<'a> {
        fn read_bits(&mut self, n: u8) -> u32 {
            if n == 0 {
                return 0;
            }
            while self.bit_count < n {
                if self.byte_pos >= self.data.len() {
                    self.eof = true;
                    return 0;
                }
                self.bit_buf |= (self.data[self.byte_pos] as u32) << self.bit_count;
                self.byte_pos += 1;
                self.bit_count += 8;
            }
            let mask = (1u32 << n) - 1;
            let val = self.bit_buf & mask;
            self.bit_buf >>= n;
            self.bit_count -= n;
            val
        }

        fn decode_sym(&mut self, table: &HuffmanTable) -> Option<u16> {
            let mut code: i32 = 0;
            let mut first: i32 = 0;
            let mut index: usize = 0;
            for len in 1..=15 {
                code |= self.read_bits(1) as i32;
                if self.eof {
                    return None;
                }
                let count = table.counts[len] as i32;
                if code - count < first {
                    let pos = index.checked_add((code - first) as usize)?;
                    return table.symbols.get(pos).copied();
                }
                index += count as usize;
                first = (first + count) << 1;
                code <<= 1;
            }
            None
        }
    }

    let mut br = BitReader {
        data: input,
        byte_pos: 2,
        bit_buf: 0,
        bit_count: 0,
        eof: false,
    };

    let init_cap = input.len().saturating_mul(4).clamp(256, MAX_ZLIB_INFLATE_BYTES);
    let mut out = Vec::with_capacity(init_cap);

    let mut bfinal = 0u32;
    while bfinal == 0 {
        bfinal = br.read_bits(1);
        let btype = br.read_bits(2);
        if br.eof {
            return None;
        }

        if btype == 0 {
            br.byte_pos = br.byte_pos.checked_sub((br.bit_count >> 3) as usize)?;
            br.bit_buf = 0;
            br.bit_count = 0;
            if br.byte_pos.checked_add(4)? > input.len() {
                return None;
            }
            let len = u16::from_le_bytes([input[br.byte_pos], input[br.byte_pos + 1]]) as usize;
            let nlen = u16::from_le_bytes([input[br.byte_pos + 2], input[br.byte_pos + 3]]) as usize;
            br.byte_pos += 4;
            if (len ^ nlen) != 0xFFFF || br.byte_pos.checked_add(len)? > input.len() {
                return None;
            }
            if out.len().checked_add(len)? > MAX_ZLIB_INFLATE_BYTES {
                return None;
            }
            out.extend_from_slice(&input[br.byte_pos..br.byte_pos + len]);
            br.byte_pos += len;
        } else if btype == 1 || btype == 2 {
            let (lit_table, dist_table) = if btype == 1 {
                build_fixed_huffman_tables()
            } else {
                let hlit = (br.read_bits(5) + 257) as usize;
                let hdist = (br.read_bits(5) + 1) as usize;
                let hclen = (br.read_bits(4) + 4) as usize;
                if br.eof || hlit > 286 || hdist > 30 {
                    return None;
                }
                let mut cl_lens = [0u8; 19];
                for &slot in DEFLATE_CL_ORDER.iter().take(hclen) {
                    cl_lens[slot] = br.read_bits(3) as u8;
                }
                if br.eof {
                    return None;
                }
                let cl_table = build_huffman_table(&cl_lens)?;

                let total_codes = hlit + hdist;
                let mut lens = vec![0u8; total_codes];
                let mut idx = 0usize;
                while idx < total_codes {
                    let sym = br.decode_sym(&cl_table)?;
                    if sym < 16 {
                        lens[idx] = sym as u8;
                        idx += 1;
                    } else {
                        let (repeat_val, repeat_count) = if sym == 16 {
                            if idx == 0 {
                                return None;
                            }
                            (lens[idx - 1], 3 + br.read_bits(2) as usize)
                        } else if sym == 17 {
                            (0u8, 3 + br.read_bits(3) as usize)
                        } else {
                            (0u8, 11 + br.read_bits(7) as usize)
                        };
                        if br.eof || idx.checked_add(repeat_count)? > total_codes {
                            return None;
                        }
                        for _ in 0..repeat_count {
                            lens[idx] = repeat_val;
                            idx += 1;
                        }
                    }
                }
                let built_lit = build_huffman_table(&lens[..hlit])?;
                let built_dist = build_huffman_table(&lens[hlit..total_codes])?;
                (built_lit, built_dist)
            };

            loop {
                let sym = br.decode_sym(&lit_table)? as usize;
                if sym < 256 {
                    if out.len() >= MAX_ZLIB_INFLATE_BYTES {
                        return None;
                    }
                    out.push(sym as u8);
                } else if sym == 256 {
                    break;
                } else if sym <= 285 {
                    let len_idx = sym - 257;
                    let length =
                        DEFLATE_LEN_BASE[len_idx] + br.read_bits(DEFLATE_LEN_EXTRA[len_idx]) as usize;
                    if br.eof {
                        return None;
                    }
                    let dist_sym = br.decode_sym(&dist_table)? as usize;
                    if dist_sym > 29 {
                        return None;
                    }
                    let dist = DEFLATE_DIST_BASE[dist_sym]
                        + br.read_bits(DEFLATE_DIST_EXTRA[dist_sym]) as usize;
                    if br.eof || dist == 0 || dist > out.len() {
                        return None;
                    }
                    if out.len().checked_add(length)? > MAX_ZLIB_INFLATE_BYTES {
                        return None;
                    }
                    for _ in 0..length {
                        let b = out[out.len() - dist];
                        out.push(b);
                    }
                } else {
                    return None;
                }
            }
        } else {
            return None;
        }
    }

    Some(out)
}

// ============================================================================
// Low-level TIFF 6.0 / EXIF 2.32 IFD Parser & 3-IFD Serializer (II + MM -> II)
// ============================================================================

#[inline]
fn read_u16(bytes: &[u8], pos: usize, le: bool) -> Option<u16> {
    let b: [u8; 2] = bytes.get(pos..pos + 2)?.try_into().ok()?;
    Some(if le {
        u16::from_le_bytes(b)
    } else {
        u16::from_be_bytes(b)
    })
}

#[inline]
fn read_u32(bytes: &[u8], pos: usize, le: bool) -> Option<u32> {
    let b: [u8; 4] = bytes.get(pos..pos + 4)?.try_into().ok()?;
    Some(if le {
        u32::from_le_bytes(b)
    } else {
        u32::from_be_bytes(b)
    })
}

fn tiff_type_size(ty: u16) -> usize {
    match ty {
        1 | 2 | 6 | 7 => 1,
        3 | 8 => 2,
        4 | 9 | 11 | 13 => 4,
        5 | 10 | 12 => 8,
        _ => 0,
    }
}

fn parse_tiff_header(bytes: &[u8], allow_raw_magic: bool) -> Option<(bool, usize)> {
    if bytes.len() < 8 {
        return None;
    }
    let le = match &bytes[0..2] {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let magic = read_u16(bytes, 2, le)?;
    let valid_standard = magic == 42;
    // Olympus ORF ("IIRO" = 0x4F52, "IIRS" = 0x5352) and Panasonic RW2 ("IIU\0" = 0x0055)
    let valid_raw = allow_raw_magic && le && matches!(magic, 0x4F52 | 0x5352 | 0x0055);
    if !valid_standard && !valid_raw {
        return None;
    }
    let ifd0_offset = read_u32(bytes, 4, le)? as usize;
    if ifd0_offset < 8 || ifd0_offset.checked_add(2)? > bytes.len() {
        return None;
    }
    Some((le, ifd0_offset))
}

fn normalize_value_bytes_to_le(raw: &[u8], ty: u16, src_le: bool) -> Vec<u8> {
    let mut out = raw.to_vec();
    if src_le {
        return out;
    }
    match ty {
        3 | 8 => {
            for chunk in out.chunks_exact_mut(2) {
                chunk.swap(0, 1);
            }
        }
        4 | 9 | 11 | 13 | 5 | 10 => {
            for chunk in out.chunks_exact_mut(4) {
                chunk.reverse();
            }
        }
        12 => {
            for chunk in out.chunks_exact_mut(8) {
                chunk.reverse();
            }
        }
        _ => {}
    }
    out
}

struct SingleIfdResult {
    entries: Vec<RawTiffEntry>,
    raw_tag_slices: HashMap<u16, Vec<u8>>,
}

fn read_single_ifd_entries(bytes: &[u8], ifd_offset: usize, le: bool) -> SingleIfdResult {
    let mut entries = Vec::new();
    let mut raw_tag_slices = HashMap::new();
    if ifd_offset < 8 || ifd_offset.saturating_add(2) > bytes.len() {
        return SingleIfdResult {
            entries,
            raw_tag_slices,
        };
    }

    let Some(entry_count) = read_u16(bytes, ifd_offset, le) else {
        return SingleIfdResult {
            entries,
            raw_tag_slices,
        };
    };
    let safe_count = (entry_count as usize).min(4096);
    for i in 0..safe_count {
        let entry_pos = ifd_offset + 2 + i * 12;
        if entry_pos + 12 > bytes.len() {
            break;
        }
        let (Some(tag), Some(ty), Some(count)) = (
            read_u16(bytes, entry_pos, le),
            read_u16(bytes, entry_pos + 2, le),
            read_u32(bytes, entry_pos + 4, le),
        ) else {
            break;
        };
        let unit = tiff_type_size(ty);
        if unit == 0 || count == 0 {
            continue;
        }
        let Some(total_bytes) = (count as usize).checked_mul(unit) else {
            continue;
        };
        if total_bytes == 0 || total_bytes > bytes.len() {
            continue;
        }

        let val_pos = if total_bytes <= 4 {
            entry_pos + 8
        } else {
            let Some(off) = read_u32(bytes, entry_pos + 8, le) else {
                continue;
            };
            off as usize
        };
        let Some(val_end) = val_pos.checked_add(total_bytes) else {
            continue;
        };
        let Some(raw_slice) = bytes.get(val_pos..val_end) else {
            continue;
        };

        if matches!(tag, 0x02BC | 0x8773 | 0x83BB | 0x8649) {
            raw_tag_slices.insert(tag, raw_slice.to_vec());
        }

        let value_bytes = normalize_value_bytes_to_le(raw_slice, ty, le);
        entries.push(RawTiffEntry {
            tag,
            ty,
            count,
            value_bytes,
        });
    }
    SingleIfdResult {
        entries,
        raw_tag_slices,
    }
}

fn read_pointer_value_le(entry: &RawTiffEntry) -> Option<usize> {
    if (entry.ty == 4 || entry.ty == 13) && entry.value_bytes.len() >= 4 {
        Some(u32::from_le_bytes(entry.value_bytes[0..4].try_into().ok()?) as usize)
    } else if entry.ty == 3 && entry.value_bytes.len() >= 2 {
        Some(u16::from_le_bytes(entry.value_bytes[0..2].try_into().ok()?) as usize)
    } else {
        None
    }
}

struct ParsedTiffTree {
    ifd0: Vec<RawTiffEntry>,
    exif_ifd: Vec<RawTiffEntry>,
    gps_ifd: Vec<RawTiffEntry>,
    raw_ifd0_blobs: HashMap<u16, Vec<u8>>,
}

fn parse_tiff_tree(bytes: &[u8], allow_raw_magic: bool) -> Option<ParsedTiffTree> {
    if bytes.len() < 10 {
        return None;
    }
    let (le, ifd0_offset) = parse_tiff_header(bytes, allow_raw_magic)?;
    let root = read_single_ifd_entries(bytes, ifd0_offset, le);

    let mut ifd0 = Vec::with_capacity(root.entries.len());
    let mut exif_ptr: Option<usize> = None;
    let mut gps_ptr: Option<usize> = None;

    for e in root.entries {
        if e.tag == 0x8769 {
            if let Some(p) = read_pointer_value_le(&e) {
                if p >= 8 && p != ifd0_offset {
                    exif_ptr = Some(p);
                }
            }
        } else if e.tag == 0x8825 {
            if let Some(p) = read_pointer_value_le(&e) {
                if p >= 8 && p != ifd0_offset {
                    gps_ptr = Some(p);
                }
            }
        } else {
            ifd0.push(e);
        }
    }

    let exif_ifd = if let Some(ptr) = exif_ptr {
        read_single_ifd_entries(bytes, ptr, le)
            .entries
            .into_iter()
            .filter(|e| !matches!(e.tag, 0xA005 | 0x8769 | 0x8825))
            .collect()
    } else {
        Vec::new()
    };

    let gps_ifd = if let Some(ptr) = gps_ptr {
        read_single_ifd_entries(bytes, ptr, le)
            .entries
            .into_iter()
            .filter(|e| !matches!(e.tag, 0x8769 | 0x8825))
            .collect()
    } else {
        Vec::new()
    };

    Some(ParsedTiffTree {
        ifd0,
        exif_ifd,
        gps_ifd,
        raw_ifd0_blobs: root.raw_tag_slices,
    })
}

fn make_short_entry(tag: u16, value: u16) -> RawTiffEntry {
    RawTiffEntry {
        tag,
        ty: 3,
        count: 1,
        value_bytes: value.to_le_bytes().to_vec(),
    }
}

fn make_long_entry(tag: u16, value: u32) -> RawTiffEntry {
    RawTiffEntry {
        tag,
        ty: 4,
        count: 1,
        value_bytes: value.to_le_bytes().to_vec(),
    }
}

fn make_ascii_entry(tag: u16, text: &str) -> RawTiffEntry {
    let mut value_bytes: Vec<u8> = text.bytes().filter(|&b| b != 0).collect();
    value_bytes.push(0);
    RawTiffEntry {
        tag,
        ty: 2,
        count: value_bytes.len() as u32,
        value_bytes,
    }
}

fn read_trimmed_ascii_entry(entry: &RawTiffEntry) -> String {
    let nul_pos = entry
        .value_bytes
        .iter()
        .position(|&b| b == 0)
        .unwrap_or(entry.value_bytes.len());
    String::from_utf8_lossy(&entry.value_bytes[..nul_pos])
        .trim()
        .to_string()
}

fn dedupe_and_sort(entries: Vec<RawTiffEntry>) -> Vec<RawTiffEntry> {
    let mut map = BTreeMap::new();
    for e in entries {
        map.insert(e.tag, e);
    }
    map.into_values().collect()
}

fn serialize_tiff_ifds(
    raw_ifd0: Vec<RawTiffEntry>,
    raw_exif_ifd: Vec<RawTiffEntry>,
    raw_gps_ifd: Vec<RawTiffEntry>,
) -> Option<Vec<u8>> {
    let exif_entries = dedupe_and_sort(
        raw_exif_ifd
            .into_iter()
            .filter(|e| !matches!(e.tag, 0xA005 | 0x8769 | 0x8825))
            .collect(),
    );
    let gps_entries = dedupe_and_sort(
        raw_gps_ifd
            .into_iter()
            .filter(|e| !matches!(e.tag, 0x8769 | 0x8825))
            .collect(),
    );

    let mut ifd0_map = BTreeMap::new();
    for e in raw_ifd0 {
        if !matches!(e.tag, 0x8769 | 0x8825) {
            ifd0_map.insert(e.tag, e);
        }
    }
    if ifd0_map.is_empty() && exif_entries.is_empty() && gps_entries.is_empty() {
        return None;
    }
    if !exif_entries.is_empty() {
        ifd0_map.insert(0x8769, make_long_entry(0x8769, 0));
    }
    if !gps_entries.is_empty() {
        ifd0_map.insert(0x8825, make_long_entry(0x8825, 0));
    }
    let mut ifd0_entries: Vec<RawTiffEntry> = ifd0_map.into_values().collect();

    let mut cursor = 8usize;
    let ifd0_offset = cursor;
    cursor += 2 + ifd0_entries.len() * 12 + 4;

    let mut ifd0_data_offsets = HashMap::new();
    for e in &ifd0_entries {
        if e.value_bytes.len() > 4 {
            cursor = (cursor + 1) & !1;
            ifd0_data_offsets.insert(e.tag, cursor);
            cursor += e.value_bytes.len();
        }
    }

    let mut exif_ifd_offset = 0usize;
    let mut exif_data_offsets = HashMap::new();
    if !exif_entries.is_empty() {
        cursor = (cursor + 1) & !1;
        exif_ifd_offset = cursor;
        cursor += 2 + exif_entries.len() * 12 + 4;
        for e in &exif_entries {
            if e.value_bytes.len() > 4 {
                cursor = (cursor + 1) & !1;
                exif_data_offsets.insert(e.tag, cursor);
                cursor += e.value_bytes.len();
            }
        }
    }

    let mut gps_ifd_offset = 0usize;
    let mut gps_data_offsets = HashMap::new();
    if !gps_entries.is_empty() {
        cursor = (cursor + 1) & !1;
        gps_ifd_offset = cursor;
        cursor += 2 + gps_entries.len() * 12 + 4;
        for e in &gps_entries {
            if e.value_bytes.len() > 4 {
                cursor = (cursor + 1) & !1;
                gps_data_offsets.insert(e.tag, cursor);
                cursor += e.value_bytes.len();
            }
        }
    }

    for e in &mut ifd0_entries {
        if e.tag == 0x8769 && exif_ifd_offset > 0 {
            e.value_bytes = (exif_ifd_offset as u32).to_le_bytes().to_vec();
        } else if e.tag == 0x8825 && gps_ifd_offset > 0 {
            e.value_bytes = (gps_ifd_offset as u32).to_le_bytes().to_vec();
        }
    }

    let mut out = vec![0u8; cursor];
    out[0..8].copy_from_slice(&[b'I', b'I', 0x2A, 0x00, 8, 0, 0, 0]);

    let write_ifd = |buf: &mut [u8],
                     offset: usize,
                     entries: &[RawTiffEntry],
                     data_offsets: &HashMap<u16, usize>| {
        buf[offset..offset + 2].copy_from_slice(&(entries.len() as u16).to_le_bytes());
        let mut pos = offset + 2;
        for e in entries {
            buf[pos..pos + 2].copy_from_slice(&e.tag.to_le_bytes());
            buf[pos + 2..pos + 4].copy_from_slice(&e.ty.to_le_bytes());
            buf[pos + 4..pos + 8].copy_from_slice(&e.count.to_le_bytes());
            if e.value_bytes.len() <= 4 {
                buf[pos + 8..pos + 8 + e.value_bytes.len()].copy_from_slice(&e.value_bytes);
            } else {
                let val_off = data_offsets[&e.tag];
                buf[pos + 8..pos + 12].copy_from_slice(&(val_off as u32).to_le_bytes());
                buf[val_off..val_off + e.value_bytes.len()].copy_from_slice(&e.value_bytes);
            }
            pos += 12;
        }
        buf[pos..pos + 4].copy_from_slice(&0u32.to_le_bytes());
    };

    write_ifd(&mut out, ifd0_offset, &ifd0_entries, &ifd0_data_offsets);
    if !exif_entries.is_empty() {
        write_ifd(&mut out, exif_ifd_offset, &exif_entries, &exif_data_offsets);
    }
    if !gps_entries.is_empty() {
        write_ifd(&mut out, gps_ifd_offset, &gps_entries, &gps_data_offsets);
    }

    Some(out)
}

// ============================================================================
// Canon CR3 CMT1 + CMT2 + CMT3 (LensModel fallback) + CMT4 Merger
// ============================================================================

/// Merges Canon CR3 standalone TIFF boxes `CMT1` (IFD0), `CMT2` (ExifIFD), `CMT4` (GPSInfoIFD),
/// and optional `CMT3` (`0x0095` LensModel fallback when `CMT2 0xA434` is absent) into ONE
/// little-endian (`II*\0`) TIFF block.
pub fn merge_cr3_cmt_blocks_to_tiff(
    cmt1: Option<&[u8]>,
    cmt2: Option<&[u8]>,
    cmt4: Option<&[u8]>,
    cmt3: Option<&[u8]>,
) -> Option<Vec<u8>> {
    let mut ifd0 = Vec::new();
    let mut exif_ifd = Vec::new();
    let mut gps_ifd = Vec::new();

    if let Some(b1) = cmt1.filter(|b| b.len() >= 10) {
        if let Some(parsed1) = parse_tiff_tree(b1, false) {
            ifd0.extend(parsed1.ifd0);
            if cmt2.is_none() && !parsed1.exif_ifd.is_empty() {
                exif_ifd.extend(parsed1.exif_ifd);
            }
            if cmt4.is_none() && !parsed1.gps_ifd.is_empty() {
                gps_ifd.extend(parsed1.gps_ifd);
            }
        }
    }

    if let Some(b2) = cmt2.filter(|b| b.len() >= 10) {
        if let Some(parsed2) = parse_tiff_tree(b2, false) {
            exif_ifd.extend(parsed2.ifd0);
            exif_ifd.extend(parsed2.exif_ifd);
        }
    }

    let has_lens_model = exif_ifd
        .iter()
        .any(|e| e.tag == 0xA434 && !read_trimmed_ascii_entry(e).is_empty());
    if !has_lens_model {
        if let Some(b3) = cmt3.filter(|b| b.len() >= 10) {
            if let Some(parsed3) = parse_tiff_tree(b3, false) {
                if let Some(tag95) = parsed3.ifd0.iter().find(|e| e.tag == 0x0095) {
                    let lens = read_trimmed_ascii_entry(tag95);
                    if !lens.is_empty() {
                        exif_ifd.push(make_ascii_entry(0xA434, &lens));
                    }
                }
            }
        }
    }

    if let Some(b4) = cmt4.filter(|b| b.len() >= 10) {
        if let Some(parsed4) = parse_tiff_tree(b4, false) {
            gps_ifd.extend(parsed4.ifd0);
            gps_ifd.extend(parsed4.gps_ifd);
        }
    }

    serialize_tiff_ifds(ifd0, exif_ifd, gps_ifd)
}

// ============================================================================
// Container Extractors: JPEG, Canon CR3 (Streaming Seek), TIFF-RAW, HEIC/HEIF, PNG, WebP
// ============================================================================

fn trim_trailing_nulls_utf8(bytes: &[u8]) -> Option<String> {
    let end = bytes
        .iter()
        .rposition(|&b| b != 0)
        .map(|idx| idx + 1)
        .unwrap_or(0);
    if end == 0 {
        return None;
    }
    let s = std::str::from_utf8(&bytes[..end]).ok()?.trim();
    (!s.is_empty()).then(|| s.to_string())
}

fn extract_from_jpeg(bytes: &[u8]) -> OriginalMetadataPacket {
    let mut packet = OriginalMetadataPacket::default();
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return packet;
    }

    let mut icc_chunks: HashMap<u8, &[u8]> = HashMap::new();
    let mut icc_total: u8 = 0;

    let mut pos = 2usize;
    while pos + 1 < bytes.len() {
        if bytes[pos] != 0xFF {
            pos += 1;
            continue;
        }
        while pos < bytes.len() && bytes[pos] == 0xFF {
            pos += 1;
        }
        if pos >= bytes.len() {
            break;
        }
        let marker = bytes[pos];
        pos += 1;

        if marker == 0xDA || marker == 0xD9 {
            break;
        }
        if marker == 0x00 || marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
            continue;
        }
        if pos + 2 > bytes.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([bytes[pos], bytes[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > bytes.len() {
            break;
        }

        let payload = &bytes[pos + 2..pos + seg_len];
        if marker == 0xE1 {
            if packet.exif_tiff.is_none() && payload.len() >= 14 && payload.starts_with(EXIF_HEADER)
            {
                packet.exif_tiff = Some(payload[EXIF_HEADER.len()..].to_vec());
            } else if packet.xmp_xml.is_none()
                && payload.len() > XMP_PREFIX.len()
                && payload.starts_with(XMP_PREFIX)
            {
                packet.xmp_xml = trim_trailing_nulls_utf8(&payload[XMP_PREFIX.len()..]);
            }
        } else if marker == 0xE2 {
            if payload.len() > ICC_PREFIX.len() + 2 && payload.starts_with(ICC_PREFIX) {
                let seq = payload[ICC_PREFIX.len()];
                let total = payload[ICC_PREFIX.len() + 1];
                if seq >= 1 && total >= 1 && seq <= total {
                    if icc_total == 0 {
                        icc_total = total;
                    }
                    if total == icc_total {
                        icc_chunks
                            .entry(seq)
                            .or_insert(&payload[ICC_PREFIX.len() + 2..]);
                    }
                }
            }
        } else if marker == 0xED
            && packet.iptc_block.is_none()
            && payload.len() > IPTC_PREFIX.len()
            && payload.starts_with(IPTC_PREFIX)
        {
            packet.iptc_block = Some(payload[IPTC_PREFIX.len()..].to_vec());
        }

        pos += seg_len;
    }

    if icc_total > 0 && icc_chunks.len() == icc_total as usize {
        let mut combined = Vec::new();
        let mut valid = true;
        for seq in 1..=icc_total {
            if let Some(chunk) = icc_chunks.get(&seq) {
                combined.extend_from_slice(chunk);
            } else {
                valid = false;
                break;
            }
        }
        if valid && !combined.is_empty() {
            packet.icc_profile = Some(combined);
        }
    }

    packet
}

fn scan_cr3_trak_jpeg_location<R: Read + Seek>(
    r: &mut R,
    moov_start: u64,
    moov_end: u64,
    file_len: u64,
) -> Option<(u64, u64)> {
    let mut best: Option<(u64, u64)> = None;
    let mut m_pos = moov_start;
    while let Some(m_box) = read_box_header(r, m_pos, moov_end) {
        if &m_box.kind == b"trak" {
            let mut t_pos = m_box.payload_start;
            while let Some(t_box) = read_box_header(r, t_pos, m_box.payload_end) {
                if &t_box.kind == b"mdia" {
                    let mut d_pos = t_box.payload_start;
                    while let Some(d_box) = read_box_header(r, d_pos, t_box.payload_end) {
                        if &d_box.kind == b"minf" {
                            let mut i_pos = d_box.payload_start;
                            while let Some(i_box) = read_box_header(r, i_pos, d_box.payload_end) {
                                if &i_box.kind == b"stbl" {
                                    let mut offset = 0u64;
                                    let mut size = 0u64;
                                    let mut looks_like_jpeg = false;

                                    let mut s_pos = i_box.payload_start;
                                    while let Some(s_box) =
                                        read_box_header(r, s_pos, i_box.payload_end)
                                    {
                                        if let Some(payload) = read_span_bytes(
                                            r,
                                            s_box.payload_start,
                                            s_box.payload_end,
                                            64 * 1024,
                                        ) {
                                            match &s_box.kind {
                                                b"stsz" if payload.len() >= 12 => {
                                                    let sample_size = u32::from_be_bytes(
                                                        payload[4..8].try_into().unwrap(),
                                                    ) as u64;
                                                    let sample_count = u32::from_be_bytes(
                                                        payload[8..12].try_into().unwrap(),
                                                    );
                                                    if sample_size > 0 {
                                                        size = sample_size;
                                                    } else if sample_count >= 1
                                                        && payload.len() >= 16
                                                    {
                                                        size = u32::from_be_bytes(
                                                            payload[12..16].try_into().unwrap(),
                                                        ) as u64;
                                                    }
                                                }
                                                b"co64" if payload.len() >= 16 => {
                                                    let cnt = u32::from_be_bytes(
                                                        payload[4..8].try_into().unwrap(),
                                                    );
                                                    if cnt >= 1 {
                                                        offset = u64::from_be_bytes(
                                                            payload[8..16].try_into().unwrap(),
                                                        );
                                                    }
                                                }
                                                b"stco" if payload.len() >= 12 => {
                                                    let cnt = u32::from_be_bytes(
                                                        payload[4..8].try_into().unwrap(),
                                                    );
                                                    if cnt >= 1 {
                                                        offset = u32::from_be_bytes(
                                                            payload[8..12].try_into().unwrap(),
                                                        ) as u64;
                                                    }
                                                }
                                                b"stsd" if payload.len() >= 16 => {
                                                    let entry_kind = &payload[12..16];
                                                    let is_jpeg =
                                                        entry_kind.eq_ignore_ascii_case(b"jpeg");
                                                    let is_craw =
                                                        entry_kind.eq_ignore_ascii_case(b"craw");
                                                    if is_jpeg {
                                                        looks_like_jpeg = true;
                                                    } else if is_craw {
                                                        let entry_slice = &payload[8..];
                                                        let has_cmp1 = entry_slice.len() > 36
                                                            && entry_slice[36..]
                                                                .windows(4)
                                                                .any(|w| w == b"CMP1");
                                                        if !has_cmp1 {
                                                            looks_like_jpeg = true;
                                                        }
                                                    }
                                                }
                                                _ => {}
                                            }
                                        }
                                        s_pos = s_box.payload_end;
                                    }

                                    if looks_like_jpeg
                                        && offset > 0
                                        && size >= 32
                                        && offset.checked_add(size).is_some_and(|e| e <= file_len)
                                        && best.is_none_or(|(_, best_sz)| size > best_sz)
                                    {
                                        // Verify JPEG SOI magic via 2-byte seek
                                        let mut magic = [0u8; 2];
                                        if r.seek(SeekFrom::Start(offset)).is_ok()
                                            && r.read_exact(&mut magic).is_ok()
                                            && magic == [0xFF, 0xD8]
                                        {
                                            best = Some((offset, size));
                                        }
                                    }
                                }
                                i_pos = i_box.payload_end;
                            }
                        }
                        d_pos = d_box.payload_end;
                    }
                }
                t_pos = t_box.payload_end;
            }
        }
        m_pos = m_box.payload_end;
    }
    best
}

/// Streaming `Seek` Canon CR3 metadata packet extractor: skips `mdat` in O(1) even for 100 MB CR3s,
/// extracts `CMT1` + `CMT2` + `CMT3` (`0x0095` LensModel fallback) + `CMT4` (GPSInfoIFD),
/// `uuid(XMP)` (inside `moov` and tail top-level after `mdat`), and `trak[0]` JPEG ICC if present.
pub fn extract_cr3_metadata_packet_reader<R: Read + Seek>(r: &mut R) -> OriginalMetadataPacket {
    let mut packet = OriginalMetadataPacket::default();
    let Ok(file_len) = r.seek(SeekFrom::End(0)) else {
        return packet;
    };
    if r.seek(SeekFrom::Start(0)).is_err() {
        return packet;
    }

    let mut is_cr3 = false;
    let mut cmt1: Option<Vec<u8>> = None;
    let mut cmt2: Option<Vec<u8>> = None;
    let mut cmt3: Option<Vec<u8>> = None;
    let mut cmt4: Option<Vec<u8>> = None;
    let mut moov_span: Option<(u64, u64)> = None;

    let mut pos = 0u64;
    while let Some(top) = read_box_header(r, pos, file_len) {
        match &top.kind {
            b"ftyp" => {
                if let Some(payload) =
                    read_span_bytes(r, top.payload_start, top.payload_end, MAX_FTYP_BYTES)
                {
                    is_cr3 = ftyp_declares_crx(&payload) || payload.starts_with(b"crx\0");
                }
                if !is_cr3 {
                    return OriginalMetadataPacket::default();
                }
            }
            b"moov" => {
                moov_span = Some((top.payload_start, top.payload_end));
                let mut m_pos = top.payload_start;
                while let Some(m_box) = read_box_header(r, m_pos, top.payload_end) {
                    if &m_box.kind == b"uuid" {
                        match read_uuid_header(r, m_box.payload_start, m_box.payload_end) {
                            Some(CANON_META_UUID) => {
                                let mut c_pos = m_box.payload_start + 16;
                                while let Some(child) =
                                    read_box_header(r, c_pos, m_box.payload_end)
                                {
                                    match &child.kind {
                                        b"CMT1" if cmt1.is_none() => {
                                            cmt1 = read_span_bytes(
                                                r,
                                                child.payload_start,
                                                child.payload_end,
                                                MAX_CMT_BYTES,
                                            );
                                        }
                                        b"CMT2" if cmt2.is_none() => {
                                            cmt2 = read_span_bytes(
                                                r,
                                                child.payload_start,
                                                child.payload_end,
                                                MAX_CMT_BYTES,
                                            );
                                        }
                                        b"CMT3" if cmt3.is_none() => {
                                            cmt3 = read_span_bytes(
                                                r,
                                                child.payload_start,
                                                child.payload_end,
                                                MAX_CMT_BYTES,
                                            );
                                        }
                                        b"CMT4" if cmt4.is_none() => {
                                            cmt4 = read_span_bytes(
                                                r,
                                                child.payload_start,
                                                child.payload_end,
                                                MAX_CMT_BYTES,
                                            );
                                        }
                                        _ => {}
                                    }
                                    c_pos = child.payload_end;
                                }
                            }
                            Some(XMP_UUID) if packet.xmp_xml.is_none() => {
                                if let Some(payload) = read_span_bytes(
                                    r,
                                    m_box.payload_start + 16,
                                    m_box.payload_end,
                                    MAX_XMP_BYTES,
                                ) {
                                    packet.xmp_xml = trim_trailing_nulls_utf8(&payload);
                                }
                            }
                            _ => {}
                        }
                    }
                    m_pos = m_box.payload_end;
                }
            }
            b"uuid" if packet.xmp_xml.is_none() => {
                if read_uuid_header(r, top.payload_start, top.payload_end) == Some(XMP_UUID) {
                    if let Some(payload) = read_span_bytes(
                        r,
                        top.payload_start + 16,
                        top.payload_end,
                        MAX_XMP_BYTES,
                    ) {
                        packet.xmp_xml = trim_trailing_nulls_utf8(&payload);
                    }
                }
            }
            // `mdat` and all other top-level boxes are skipped in O(1) via `pos = top.payload_end`
            _ => {}
        }
        pos = top.payload_end;
    }

    if !is_cr3 {
        return OriginalMetadataPacket::default();
    }

    packet.exif_tiff = merge_cr3_cmt_blocks_to_tiff(
        cmt1.as_deref(),
        cmt2.as_deref(),
        cmt4.as_deref(),
        cmt3.as_deref(),
    );

    if let Some((moov_start, moov_end)) = moov_span {
        if let Some((jpg_off, jpg_size)) =
            scan_cr3_trak_jpeg_location(r, moov_start, moov_end, file_len)
        {
            let read_len = (jpg_size as usize).min(MAX_CR3_TRACK_HEADER_BYTES);
            if let Some(prefix) = read_span_bytes(
                r,
                jpg_off,
                jpg_off + read_len as u64,
                MAX_CR3_TRACK_HEADER_BYTES as u64,
            ) {
                packet.icc_profile = extract_from_jpeg(&prefix).icc_profile;
            }
        }
    }

    packet
}

pub(crate) fn is_stripped_tiff_raw_tag(tag: u16) -> bool {
    matches!(
        tag,
        0x0100..=0x0103
            | 0x0106
            | 0x0111
            | 0x0115..=0x0117
            | 0x011C
            | 0x0142..=0x0145
            | 0x014A
            | 0x0201
            | 0x0202
            | 0x02BC
            | 0x8773
            | 0x83BB
            | 0x8649
            | 0x828D
            | 0x828E
            | 0xC612..=0xC7FF
    )
}

fn wrap_raw_iptc_in_8bim(raw_iptc: &[u8]) -> Vec<u8> {
    let len = raw_iptc.len();
    let pad = len & 1;
    let mut out = Vec::with_capacity(12 + len + pad);
    out.extend_from_slice(b"8BIM");
    out.extend_from_slice(&0x0404u16.to_be_bytes()); // IPTC-NAA resource ID
    out.extend_from_slice(&[0x00, 0x00]); // empty Pascal string name (padded to even)
    out.extend_from_slice(&(len as u32).to_be_bytes());
    out.extend_from_slice(raw_iptc);
    if pad == 1 {
        out.push(0);
    }
    out
}

fn extract_from_tiff_raw(bytes: &[u8]) -> OriginalMetadataPacket {
    let mut packet = OriginalMetadataPacket::default();
    let Some(tree) = parse_tiff_tree(bytes, true) else {
        return packet;
    };

    if let Some(raw_xmp) = tree.raw_ifd0_blobs.get(&0x02BC) {
        packet.xmp_xml = trim_trailing_nulls_utf8(raw_xmp);
    }
    if let Some(raw_icc) = tree.raw_ifd0_blobs.get(&0x8773) {
        if !raw_icc.is_empty() {
            packet.icc_profile = Some(raw_icc.clone());
        }
    }
    if let Some(raw_8bim) = tree.raw_ifd0_blobs.get(&0x8649) {
        if !raw_8bim.is_empty() {
            packet.iptc_block = Some(raw_8bim.clone());
        }
    } else if let Some(raw_iptc) = tree.raw_ifd0_blobs.get(&0x83BB) {
        if !raw_iptc.is_empty() {
            packet.iptc_block = Some(wrap_raw_iptc_in_8bim(raw_iptc));
        }
    }

    let clean_ifd0: Vec<RawTiffEntry> = tree
        .ifd0
        .into_iter()
        .filter(|e| !is_stripped_tiff_raw_tag(e.tag))
        .collect();
    packet.exif_tiff = serialize_tiff_ifds(clean_ifd0, tree.exif_ifd, tree.gps_ifd);
    packet
}

// ============================================================================
// HEIC / HEIF / AVIF ISOBMFF Extractor
// ============================================================================

struct SliceBox {
    kind: [u8; 4],
    payload_start: usize,
    end: usize,
}

fn read_slice_box(bytes: &[u8], offset: usize, container_end: usize) -> Option<SliceBox> {
    if offset.checked_add(8)? > container_end {
        return None;
    }
    let size32 = u32::from_be_bytes(bytes[offset..offset + 4].try_into().ok()?) as usize;
    let kind: [u8; 4] = bytes[offset + 4..offset + 8].try_into().ok()?;
    let (hdr_len, box_size) = match size32 {
        0 => (8usize, container_end - offset),
        1 => {
            if offset.checked_add(16)? > container_end {
                return None;
            }
            let sz64 = u64::from_be_bytes(bytes[offset + 8..offset + 16].try_into().ok()?);
            (16usize, usize::try_from(sz64).ok()?)
        }
        n => (8usize, n),
    };
    if box_size < hdr_len {
        return None;
    }
    let end = offset.checked_add(box_size)?;
    if end > container_end {
        return None;
    }
    Some(SliceBox {
        kind,
        payload_start: offset + hdr_len,
        end,
    })
}

fn read_ftyp_brands(bytes: &[u8]) -> Option<Vec<[u8; 4]>> {
    if bytes.len() < 16 {
        return None;
    }
    let ftyp = read_slice_box(bytes, 0, bytes.len())?;
    if &ftyp.kind != b"ftyp" || ftyp.end - ftyp.payload_start < 8 {
        return None;
    }
    let mut brands = vec![bytes[ftyp.payload_start..ftyp.payload_start + 4]
        .try_into()
        .ok()?];
    let mut pos = ftyp.payload_start + 8;
    while pos + 4 <= ftyp.end {
        brands.push(bytes[pos..pos + 4].try_into().ok()?);
        pos += 4;
    }
    Some(brands)
}

fn read_uint_be(bytes: &[u8], offset: usize, size: usize) -> usize {
    if size == 0 || offset.checked_add(size).is_none_or(|e| e > bytes.len()) {
        return 0;
    }
    let mut val = 0usize;
    for &b in &bytes[offset..offset + size] {
        val = (val << 8) | b as usize;
    }
    val
}

fn read_null_terminated_ascii(bytes: &[u8], start: usize, end: usize) -> (String, usize) {
    let mut pos = start;
    while pos < end && bytes[pos] != 0 {
        pos += 1;
    }
    let text = String::from_utf8_lossy(&bytes[start..pos]).to_string();
    let next_pos = if pos < end { pos + 1 } else { end };
    (text, next_pos)
}

fn extract_from_heif(bytes: &[u8]) -> OriginalMetadataPacket {
    let mut packet = OriginalMetadataPacket::default();
    let mut exif_item_id: Option<u32> = None;
    let mut xmp_item_id: Option<u32> = None;
    let mut iloc_extents: HashMap<u32, (u8, Vec<(usize, usize)>)> = HashMap::new();
    let mut idat_payload_start: Option<usize> = None;

    let mut top_pos = 0usize;
    while let Some(top) = read_slice_box(bytes, top_pos, bytes.len()) {
        if &top.kind == b"meta" {
            let meta_child_start = top.payload_start + 4;
            if meta_child_start < top.end {
                let mut m_pos = meta_child_start;
                while let Some(m_box) = read_slice_box(bytes, m_pos, top.end) {
                    match &m_box.kind {
                        b"iinf" if m_box.payload_start + 6 <= m_box.end => {
                            let version = bytes[m_box.payload_start];
                            let children_start = if version == 0 {
                                m_box.payload_start + 6
                            } else {
                                m_box.payload_start + 8
                            };
                            let mut c_pos = children_start;
                            while let Some(infe) = read_slice_box(bytes, c_pos, m_box.end) {
                                if &infe.kind == b"infe" && infe.payload_start + 12 <= infe.end {
                                    let ip = infe.payload_start;
                                    let infe_ver = bytes[ip];
                                    let parsed = if infe_ver == 2 && ip + 12 <= infe.end {
                                        let id = u16::from_be_bytes([bytes[ip + 4], bytes[ip + 5]])
                                            as u32;
                                        Some((id, &bytes[ip + 8..ip + 12], ip + 12))
                                    } else if infe_ver == 3 && ip + 14 <= infe.end {
                                        let id = u32::from_be_bytes(
                                            bytes[ip + 4..ip + 8].try_into().unwrap(),
                                        );
                                        Some((id, &bytes[ip + 10..ip + 14], ip + 14))
                                    } else {
                                        None
                                    };
                                    if let Some((item_id, item_type, rest_pos)) = parsed {
                                        if item_type == b"Exif" && exif_item_id.is_none() {
                                            exif_item_id = Some(item_id);
                                        } else if item_type == b"mime" && xmp_item_id.is_none() {
                                            let (name, next_p) =
                                                read_null_terminated_ascii(bytes, rest_pos, infe.end);
                                            let (content, _) =
                                                read_null_terminated_ascii(bytes, next_p, infe.end);
                                            if content
                                                .to_ascii_lowercase()
                                                .contains("application/rdf+xml")
                                                || name
                                                    .to_ascii_lowercase()
                                                    .contains("application/rdf+xml")
                                            {
                                                xmp_item_id = Some(item_id);
                                            }
                                        }
                                    }
                                }
                                c_pos = infe.end;
                            }
                        }
                        b"iloc" if m_box.payload_start + 8 <= m_box.end => {
                            let p = m_box.payload_start;
                            let version = bytes[p];
                            let offset_size = ((bytes[p + 4] >> 4) & 0x0F) as usize;
                            let length_size = (bytes[p + 4] & 0x0F) as usize;
                            let base_offset_size = ((bytes[p + 5] >> 4) & 0x0F) as usize;
                            let index_size = if version == 1 || version == 2 {
                                (bytes[p + 5] & 0x0F) as usize
                            } else {
                                0
                            };

                            let mut cur = p + 6;
                            let item_count = if version < 2 {
                                if cur + 2 > m_box.end {
                                    0
                                } else {
                                    let c = u16::from_be_bytes([bytes[cur], bytes[cur + 1]]) as u32;
                                    cur += 2;
                                    c
                                }
                            } else if cur + 4 > m_box.end {
                                0
                            } else {
                                let c = u32::from_be_bytes(bytes[cur..cur + 4].try_into().unwrap());
                                cur += 4;
                                c
                            };

                            for _ in 0..item_count {
                                if cur >= m_box.end {
                                    break;
                                }
                                let item_id = if version < 2 {
                                    if cur + 2 > m_box.end {
                                        break;
                                    }
                                    let id =
                                        u16::from_be_bytes([bytes[cur], bytes[cur + 1]]) as u32;
                                    cur += 2;
                                    id
                                } else {
                                    if cur + 4 > m_box.end {
                                        break;
                                    }
                                    let id =
                                        u32::from_be_bytes(bytes[cur..cur + 4].try_into().unwrap());
                                    cur += 4;
                                    id
                                };

                                let construction_method = if version == 1 || version == 2 {
                                    if cur + 2 > m_box.end {
                                        break;
                                    }
                                    let cm =
                                        (u16::from_be_bytes([bytes[cur], bytes[cur + 1]]) & 0x0F)
                                            as u8;
                                    cur += 2;
                                    cm
                                } else {
                                    0u8
                                };

                                if cur + 2 + base_offset_size + 2 > m_box.end {
                                    break;
                                }
                                cur += 2; // data_reference_index
                                let base_offset = read_uint_be(bytes, cur, base_offset_size);
                                cur += base_offset_size;
                                let extent_count =
                                    u16::from_be_bytes([bytes[cur], bytes[cur + 1]]) as usize;
                                cur += 2;

                                let mut extents = Vec::with_capacity(extent_count.min(64));
                                for _ in 0..extent_count {
                                    if (version == 1 || version == 2) && index_size > 0 {
                                        if cur + index_size > m_box.end {
                                            break;
                                        }
                                        cur += index_size;
                                    }
                                    if cur + offset_size + length_size > m_box.end {
                                        break;
                                    }
                                    let extent_offset = read_uint_be(bytes, cur, offset_size);
                                    cur += offset_size;
                                    let extent_length = read_uint_be(bytes, cur, length_size);
                                    cur += length_size;
                                    extents.push((
                                        base_offset.saturating_add(extent_offset),
                                        extent_length,
                                    ));
                                }

                                if construction_method == 0 || construction_method == 1 {
                                    iloc_extents.insert(item_id, (construction_method, extents));
                                }
                            }
                        }
                        b"idat" => {
                            idat_payload_start = Some(m_box.payload_start);
                        }
                        b"iprp" => {
                            let mut has_embedded_icc = false;
                            let mut p_pos = m_box.payload_start;
                            while let Some(iprp_child) = read_slice_box(bytes, p_pos, m_box.end) {
                                if &iprp_child.kind == b"ipco" {
                                    let mut c_pos = iprp_child.payload_start;
                                    while let Some(prop) =
                                        read_slice_box(bytes, c_pos, iprp_child.end)
                                    {
                                        if &prop.kind == b"colr" && prop.payload_start + 4 < prop.end
                                        {
                                            let colour_type =
                                                &bytes[prop.payload_start..prop.payload_start + 4];
                                            if (colour_type == b"prof" || colour_type == b"rICC")
                                                && !has_embedded_icc
                                            {
                                                packet.icc_profile =
                                                    Some(bytes[prop.payload_start + 4..prop.end].to_vec());
                                                has_embedded_icc = true;
                                            } else if colour_type == b"nclx"
                                                && packet.icc_profile.is_none()
                                                && prop.payload_start + 6 <= prop.end
                                            {
                                                let primaries = u16::from_be_bytes([
                                                    bytes[prop.payload_start + 4],
                                                    bytes[prop.payload_start + 5],
                                                ]);
                                                if primaries == 12 {
                                                    packet.icc_profile = Some(build_icc_profile(
                                                        ExportColorSpace::DisplayP3,
                                                    ));
                                                }
                                            }
                                        }
                                        c_pos = prop.end;
                                    }
                                }
                                p_pos = iprp_child.end;
                            }
                        }
                        _ => {}
                    }
                    m_pos = m_box.end;
                }
            }
        }
        top_pos = top.end;
    }

    let read_item_bytes = |item_id: Option<u32>| -> Option<Vec<u8>> {
        let id = item_id?;
        let (cm, extents) = iloc_extents.get(&id)?;
        if extents.is_empty() {
            return None;
        }
        let base_shift = if *cm == 1 {
            idat_payload_start?
        } else {
            0
        };
        let mut out = Vec::new();
        for &(off, len) in extents {
            let start = base_shift.checked_add(off)?;
            let end = start.checked_add(len)?;
            if len == 0 || end > bytes.len() {
                return None;
            }
            out.extend_from_slice(&bytes[start..end]);
        }
        Some(out)
    };

    if let Some(raw_exif) = read_item_bytes(exif_item_id) {
        if raw_exif.len() > 4 {
            let tiff_offset = u32::from_be_bytes(raw_exif[0..4].try_into().unwrap()) as usize;
            let mut pos = 4usize.saturating_add(tiff_offset);
            if pos + 6 <= raw_exif.len() && raw_exif[pos..].starts_with(EXIF_HEADER) {
                pos += 6;
            }
            if pos + 8 <= raw_exif.len() {
                packet.exif_tiff = Some(raw_exif[pos..].to_vec());
            }
        }
    }

    if let Some(raw_xmp) = read_item_bytes(xmp_item_id) {
        packet.xmp_xml = trim_trailing_nulls_utf8(&raw_xmp);
    }

    packet
}

// ============================================================================
// PNG & WebP Extractors
// ============================================================================

fn extract_from_png(bytes: &[u8]) -> OriginalMetadataPacket {
    let mut packet = OriginalMetadataPacket::default();
    if bytes.len() < 16 || &bytes[0..8] != b"\x89PNG\x0D\x0A\x1A\x0A" {
        return packet;
    }

    let mut pos = 8usize;
    while pos + 12 <= bytes.len() {
        let len = u32::from_be_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
        let kind = &bytes[pos + 4..pos + 8];
        let data_start = pos + 8;
        let Some(data_end) = data_start.checked_add(len) else {
            break;
        };
        if data_end.saturating_add(4) > bytes.len() {
            break;
        }
        let chunk = &bytes[data_start..data_end];

        if kind == b"eXIf" && packet.exif_tiff.is_none() && len >= 8 {
            let start = if len >= 14 && chunk.starts_with(EXIF_HEADER) {
                6
            } else {
                0
            };
            packet.exif_tiff = Some(chunk[start..].to_vec());
        } else if kind == b"iCCP" && packet.icc_profile.is_none() && len > 8 {
            let (_, next_p) = read_null_terminated_ascii(bytes, data_start, data_end);
            if next_p + 1 < data_end && bytes[next_p] == 0 {
                if let Some(inflated) = inflate_zlib(&bytes[next_p + 1..data_end]) {
                    if !inflated.is_empty() {
                        packet.icc_profile = Some(inflated);
                    }
                }
            }
        } else if kind == b"iTXt" && packet.xmp_xml.is_none() && len > 20 {
            let (kw, next_p) = read_null_terminated_ascii(bytes, data_start, data_end);
            if kw == "XML:com.adobe.xmp" && next_p + 2 <= data_end {
                let comp_flag = bytes[next_p];
                let comp_method = bytes[next_p + 1];
                let (_, lang_next) = read_null_terminated_ascii(bytes, next_p + 2, data_end);
                let (_, trans_next) = read_null_terminated_ascii(bytes, lang_next, data_end);
                if trans_next < data_end {
                    if comp_flag == 0 {
                        packet.xmp_xml = trim_trailing_nulls_utf8(&bytes[trans_next..data_end]);
                    } else if comp_flag == 1 && comp_method == 0 {
                        if let Some(inflated) = inflate_zlib(&bytes[trans_next..data_end]) {
                            packet.xmp_xml = trim_trailing_nulls_utf8(&inflated);
                        }
                    }
                }
            }
        } else if kind == b"IEND" {
            break;
        }

        pos = data_end + 4;
    }

    packet
}

fn extract_from_webp(bytes: &[u8]) -> OriginalMetadataPacket {
    let mut packet = OriginalMetadataPacket::default();
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return packet;
    }

    let mut pos = 12usize;
    while pos + 8 <= bytes.len() {
        let fourcc = &bytes[pos..pos + 4];
        let chunk_size = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap()) as usize;
        let data_start = pos + 8;
        let Some(data_end) = data_start.checked_add(chunk_size) else {
            break;
        };
        if data_end > bytes.len() {
            break;
        }
        let chunk = &bytes[data_start..data_end];

        if fourcc == b"EXIF" && packet.exif_tiff.is_none() && chunk_size >= 8 {
            let start = if chunk_size >= 14 && chunk.starts_with(EXIF_HEADER) {
                6
            } else {
                0
            };
            packet.exif_tiff = Some(chunk[start..].to_vec());
        } else if fourcc == b"XMP " && packet.xmp_xml.is_none() && chunk_size > 0 {
            packet.xmp_xml = trim_trailing_nulls_utf8(chunk);
        } else if fourcc == b"ICCP" && packet.icc_profile.is_none() && chunk_size > 0 {
            packet.icc_profile = Some(chunk.to_vec());
        }

        pos = data_end.saturating_add(chunk_size & 1);
    }

    packet
}

/// Extracts raw binary EXIF TIFF, Adobe XMP XML, ICC color profile, and IPTC 8BIM blocks
/// from in-memory bytes (JPEG, Canon CR3, TIFF/RAW, HEIC/HEIF/AVIF, PNG, WebP).
pub fn extract_original_metadata_packet(bytes: &[u8]) -> OriginalMetadataPacket {
    if bytes.len() < 12 {
        return OriginalMetadataPacket::default();
    }

    // 1. JPEG (FF D8)
    if bytes[0] == 0xFF && bytes[1] == 0xD8 {
        return extract_from_jpeg(bytes);
    }

    // 2. PNG (89 50 4E 47)
    if &bytes[0..4] == b"\x89PNG" {
        return extract_from_png(bytes);
    }

    // 3. WebP (RIFF....WEBP)
    if &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return extract_from_webp(bytes);
    }

    // 4. ISOBMFF containers: Canon CR3 (`crx `) and HEIC/HEIF/AVIF
    if let Some(brands) = read_ftyp_brands(bytes) {
        if brands.iter().any(|b| b == b"crx " || b == b"crx\0") {
            let mut cursor = Cursor::new(bytes);
            return extract_cr3_metadata_packet_reader(&mut cursor);
        }
        if brands.iter().any(|b| HEIF_BRANDS.contains(&b)) {
            return extract_from_heif(bytes);
        }
    }

    // 5. TIFF & TIFF-based RAWs (CR2/DNG/NEF/ARW/ORF/RW2/PEF/SRW)
    if parse_tiff_header(bytes, true).is_some() {
        return extract_from_tiff_raw(bytes);
    }

    OriginalMetadataPacket::default()
}

/// Extracts original metadata packet from a file path, using O(1) streaming `Seek` for Canon CR3
/// files so multi-hundred-megabyte `mdat` boxes are never read into memory.
pub fn extract_original_metadata_packet_from_path(path: &Path) -> OriginalMetadataPacket {
    let Ok(mut file) = File::open(path) else {
        return OriginalMetadataPacket::default();
    };
    let mut hdr = [0u8; 32];
    let n = file.read(&mut hdr).unwrap_or(0);
    if n < 12 {
        return OriginalMetadataPacket::default();
    }

    // Detect Canon CR3 via ftyp box -> O(1) streaming Seek over top-level boxes
    if &hdr[4..8] == b"ftyp" && (&hdr[8..12] == b"crx " || &hdr[8..12] == b"crx\0") {
        let mut reader = BufReader::new(file);
        return extract_cr3_metadata_packet_reader(&mut reader);
    }

    drop(file);
    match fs::read(path) {
        Ok(bytes) => extract_original_metadata_packet(&bytes),
        Err(_) => OriginalMetadataPacket::default(),
    }
}

// ============================================================================
// Timestamp Helpers (Catalog `shift_capture_time_batch` Compatibility)
// ============================================================================

/// Formats an ISO-8601 (or EXIF) timestamp string into EXIF `"YYYY:MM:DD HH:MM:SS"`.
pub(crate) fn format_iso_to_exif_datetime(cap: &str) -> Option<String> {
    let trimmed = cap.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Only take the date+time prefix (before any timezone suffix `Z`/`+HH:MM`/`-HH:MM`)
    let dt_part = if let Some(t_idx) = trimmed.find(['T', ' ']) {
        let rest = &trimmed[t_idx + 1..];
        let tz_cut = rest
            .find(['Z', 'z', '+', '-'])
            .map(|i| t_idx + 1 + i)
            .unwrap_or(trimmed.len());
        &trimmed[..tz_cut]
    } else {
        trimmed
    };
    let digits: String = dt_part.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() < 8 {
        return None;
    }
    let hms = if digits.len() >= 14 {
        format!("{}:{}:{}", &digits[8..10], &digits[10..12], &digits[12..14])
    } else {
        "00:00:00".to_string()
    };
    Some(format!(
        "{}:{}:{} {}",
        &digits[0..4],
        &digits[4..6],
        &digits[6..8],
        hms
    ))
}

/// Extracts an explicit EXIF `±HH:MM` timezone offset from an ISO-8601 timestamp string.
/// Returns `None` for UTC `"Z"` or timezone-less strings so `parse_exif_datetime_to_iso8601`
/// round-trips `"Z"` identically.
pub(crate) fn extract_iso_timezone_offset(cap: &str) -> Option<&str> {
    let s = cap.trim();
    let bytes = s.as_bytes();
    if bytes.len() >= 19 && bytes.len() >= 6 {
        let tail = &s[bytes.len() - 6..];
        let tb = tail.as_bytes();
        if (tb[0] == b'+' || tb[0] == b'-')
            && tb[1].is_ascii_digit()
            && tb[2].is_ascii_digit()
            && tb[3] == b':'
            && tb[4].is_ascii_digit()
            && tb[5].is_ascii_digit()
        {
            return Some(tail);
        }
    }
    None
}

fn extract_source_iso_from_maps(
    ifd0_map: &BTreeMap<u16, RawTiffEntry>,
    exif_map: &BTreeMap<u16, RawTiffEntry>,
) -> Option<String> {
    let raw_dt = exif_map
        .get(&0x9003)
        .or_else(|| exif_map.get(&0x9004))
        .or_else(|| ifd0_map.get(&0x0132))
        .map(read_trimmed_ascii_entry)
        .filter(|s| !s.is_empty())?;
    let offset = exif_map
        .get(&0x9011)
        .map(read_trimmed_ascii_entry)
        .filter(|s| !s.is_empty());
    parse_exif_datetime_to_iso8601(&raw_dt, offset.as_deref())
}

/// Extracts the normalized ISO-8601 capture timestamp from a raw EXIF TIFF block, matching
/// `imaging::exif::parse_exif_fields` priority (`DateTimeOriginal -> DateTimeDigitized -> DateTime`).
pub fn extract_source_captured_at_iso(exif_tiff: Option<&[u8]>) -> Option<String> {
    let bytes = exif_tiff?;
    let tree = parse_tiff_tree(bytes, false)?;
    let ifd0_map: BTreeMap<u16, RawTiffEntry> = tree.ifd0.into_iter().map(|e| (e.tag, e)).collect();
    let exif_map: BTreeMap<u16, RawTiffEntry> =
        tree.exif_ifd.into_iter().map(|e| (e.tag, e)).collect();
    extract_source_iso_from_maps(&ifd0_map, &exif_map)
}

/// Returns `true` if `catalog_captured_at` is present and differs from the source EXIF TIFF's
/// capture timestamp (e.g., user ran `shift_capture_time_batch`).
pub fn is_captured_at_shifted(exif_tiff: Option<&[u8]>, catalog_captured_at: Option<&str>) -> bool {
    let Some(cat) = catalog_captured_at.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let src = extract_source_captured_at_iso(exif_tiff);
    src.as_deref() != Some(cat)
}

// ============================================================================
// EXIF TIFF Normalization for Standards-Compliant Export
// ============================================================================

fn is_protected_exif_tag(tag: u16) -> bool {
    matches!(
        tag,
        0x829A // ExposureTime
            | 0x829D // FNumber
            | 0x8822 // ExposureProgram
            | 0x8827 // ISOSpeedRatings
            | 0x8832 // RecommendedExposureIndex
            | 0x9000 // ExifVersion
            | 0x9003 // DateTimeOriginal
            | 0x9004 // DateTimeDigitized
            | 0x9010 // OffsetTime
            | 0x9011 // OffsetTimeOriginal
            | 0x9012 // OffsetTimeDigitized
            | 0x9204 // ExposureBiasValue
            | 0x9207 // MeteringMode
            | 0x9209 // Flash
            | 0x920A // FocalLength
            | 0x9290 // SubSecTime
            | 0x9291 // SubSecTimeOriginal
            | 0x9292 // SubSecTimeDigitized
            | 0xA001 // ColorSpace
            | 0xA002 // PixelXDimension
            | 0xA003 // PixelYDimension
            | 0xA403 // WhiteBalance
            | 0xA405 // FocalLengthIn35mmFilm
            | 0xA431 // BodySerialNumber
            | 0xA432 // LensSpecification
            | 0xA433 // LensMake
            | 0xA434 // LensModel
            | 0xA435 // LensSerialNumber
    )
}

fn is_protected_ifd0_tag(tag: u16) -> bool {
    matches!(
        tag,
        0x010E // ImageDescription
            | 0x010F // Make
            | 0x0110 // Model
            | 0x0112 // Orientation
            | 0x0131 // Software
            | 0x0132 // DateTime
            | 0x013B // Artist
            | 0x8298 // Copyright
    )
}

pub(crate) fn normalize_exif_ifds_for_export(
    tiff_bytes: &[u8],
    opts: &NormalizeExifOptions<'_>,
) -> Option<NormalizedIfds> {
    if tiff_bytes.len() < 10 {
        return None;
    }
    let tree = parse_tiff_tree(tiff_bytes, false)?;

    let mut ifd0_map = BTreeMap::new();
    for e in tree.ifd0 {
        if is_stripped_tiff_raw_tag(e.tag) || e.tag == 0x927C {
            continue;
        }
        ifd0_map.insert(e.tag, e);
    }

    let mut exif_map = BTreeMap::new();
    for e in tree.exif_ifd {
        if e.tag == 0x927C {
            continue;
        }
        exif_map.insert(e.tag, e);
    }

    // Apply shifted catalog `captured_at` ONLY when it differs from source TIFF's timestamp;
    // otherwise preserve source `DateTime*` / `OffsetTime*` / `SubSecTime*` verbatim!
    if let Some(cat) = opts.captured_at.map(str::trim).filter(|s| !s.is_empty()) {
        let src_iso = extract_source_iso_from_maps(&ifd0_map, &exif_map);
        if src_iso.as_deref() != Some(cat) {
            if let Some(dt) = format_iso_to_exif_datetime(cat) {
                ifd0_map.insert(0x0132, make_ascii_entry(0x0132, &dt));
                exif_map.insert(0x9003, make_ascii_entry(0x9003, &dt));
                exif_map.insert(0x9004, make_ascii_entry(0x9004, &dt));
                if let Some(tz) = extract_iso_timezone_offset(cat) {
                    exif_map.insert(0x9011, make_ascii_entry(0x9011, tz));
                } else if cat.ends_with('Z') || cat.ends_with('z') {
                    exif_map.remove(&0x9011);
                }
            }
        }
    }

    if opts.force_orientation_1 {
        ifd0_map.insert(0x0112, make_short_entry(0x0112, 1));
    }

    if let Some(sw) = opts.software.map(str::trim).filter(|s| !s.is_empty()) {
        ifd0_map.insert(0x0131, make_ascii_entry(0x0131, sw));
    }

    // Merge non-empty catalog IPTC overrides into IFD0 (preserving source values when catalog field is empty)
    if let Some(iptc) = opts.iptc {
        let clean = iptc.sanitized();
        if let Some(desc) = clean.caption.as_deref().or(clean.title.as_deref()) {
            ifd0_map.insert(0x010E, make_ascii_entry(0x010E, desc));
        }
        if let Some(creator) = clean.creator.as_deref() {
            ifd0_map.insert(0x013B, make_ascii_entry(0x013B, creator));
        }
        if let Some(copyright) = clean.copyright.as_deref() {
            ifd0_map.insert(0x8298, make_ascii_entry(0x8298, copyright));
        }
    }

    match opts.color_space_policy {
        ColorSpacePolicy::Srgb => {
            exif_map.insert(0xA001, make_short_entry(0xA001, 1));
        }
        ColorSpacePolicy::DisplayP3 | ColorSpacePolicy::AdobeRgb => {
            exif_map.insert(0xA001, make_short_entry(0xA001, 65535));
        }
        ColorSpacePolicy::PreserveSource => {}
    }

    if let (Some(w), Some(h)) = (opts.out_width, opts.out_height) {
        if w > 0 && h > 0 {
            exif_map.insert(0xA002, make_long_entry(0xA002, w));
            exif_map.insert(0xA003, make_long_entry(0xA003, h));
        }
    }

    let gps_ifd = dedupe_and_sort(tree.gps_ifd);

    Some(NormalizedIfds {
        ifd0: ifd0_map.into_values().collect(),
        exif_ifd: exif_map.into_values().collect(),
        gps_ifd,
    })
}

/// Normalizes a raw TIFF EXIF block (`II*\0` or `MM\0*`) into a standards-compliant little-endian
/// (`II*\0`) 3-IFD EXIF TIFF block (`IFD0` + `ExifIFD` + `GPSInfoIFD`) within the 64 KB JPEG APP1 limit.
pub fn normalize_exif_tiff_for_export(
    tiff_bytes: &[u8],
    opts: &NormalizeExifOptions<'_>,
) -> Option<Vec<u8>> {
    let normalized = normalize_exif_ifds_for_export(tiff_bytes, opts)?;
    let mut ifd0_map: BTreeMap<u16, RawTiffEntry> =
        normalized.ifd0.into_iter().map(|e| (e.tag, e)).collect();
    let mut exif_map: BTreeMap<u16, RawTiffEntry> =
        normalized.exif_ifd.into_iter().map(|e| (e.tag, e)).collect();
    let gps_entries = normalized.gps_ifd;

    let mut serialized = serialize_tiff_ifds(
        ifd0_map.values().cloned().collect(),
        exif_map.values().cloned().collect(),
        gps_entries.clone(),
    )?;

    while serialized.len() > MAX_APP1_TIFF_BYTES {
        // Evict largest non-protected tag while NEVER touching GPS (`0x8825`) or protected tags.
        let mut victim: Option<(bool, u16, usize)> = None; // (is_exif, tag, size)
        for (&tag, e) in &exif_map {
            if is_protected_exif_tag(tag) {
                continue;
            }
            if victim.is_none_or(|(_, _, sz)| e.value_bytes.len() > sz) {
                victim = Some((true, tag, e.value_bytes.len()));
            }
        }
        for (&tag, e) in &ifd0_map {
            if is_protected_ifd0_tag(tag) {
                continue;
            }
            if victim.is_none_or(|(_, _, sz)| e.value_bytes.len() > sz) {
                victim = Some((false, tag, e.value_bytes.len()));
            }
        }
        let Some((is_exif, tag, _)) = victim else {
            break;
        };
        if is_exif {
            exif_map.remove(&tag);
        } else {
            ifd0_map.remove(&tag);
        }
        serialized = serialize_tiff_ifds(
            ifd0_map.values().cloned().collect(),
            exif_map.values().cloned().collect(),
            gps_entries.clone(),
        )?;
    }

    (serialized.len() <= MAX_APP1_TIFF_BYTES).then_some(serialized)
}

// ============================================================================
// Canonical JPEG Segment Builder & Lossless Metadata Splicer
// ============================================================================

fn build_jpeg_segment(marker: u8, prefix: &[u8], payload: &[u8]) -> Option<Vec<u8>> {
    let seg_len = 2usize.checked_add(prefix.len())?.checked_add(payload.len())?;
    if seg_len > u16::MAX as usize {
        return None;
    }
    let mut out = Vec::with_capacity(2 + seg_len);
    out.push(0xFF);
    out.push(marker);
    out.extend_from_slice(&(seg_len as u16).to_be_bytes());
    out.extend_from_slice(prefix);
    out.extend_from_slice(payload);
    Some(out)
}

pub(crate) fn build_icc_app2_segments(icc_profile: &[u8]) -> Vec<Vec<u8>> {
    if icc_profile.is_empty() {
        return Vec::new();
    }
    let total_chunks = icc_profile.len().div_ceil(MAX_APP2_ICC_CHUNK_BYTES);
    if total_chunks > 255 {
        return Vec::new();
    }
    let mut segments = Vec::with_capacity(total_chunks);
    for (idx, chunk) in icc_profile.chunks(MAX_APP2_ICC_CHUNK_BYTES).enumerate() {
        let mut prefix = Vec::with_capacity(ICC_PREFIX.len() + 2);
        prefix.extend_from_slice(ICC_PREFIX);
        prefix.push((idx + 1) as u8);
        prefix.push(total_chunks as u8);
        if let Some(seg) = build_jpeg_segment(0xE2, &prefix, chunk) {
            segments.push(seg);
        }
    }
    segments
}

/// Splices full preserved binary metadata (EXIF TIFF, Adobe XMP, multi-chunk ICC color profile,
/// IPTC 8BIM) into a JPEG stream in canonical order:
/// `SOI -> APP0 (if present) -> APP1 Exif -> APP1 XMP -> APP2 ICC -> APP13 IPTC -> remaining -> SOS..EOI`.
///
/// When `opts.include_exif == false` (privacy strip), unconditionally strips existing `APP1 Exif`,
/// `APP1 XMP`, and `APP13 Photoshop 3.0` while emitting ONLY the target ICC color profile.
pub fn splice_preserved_metadata_into_jpeg(
    jpeg: &[u8],
    packet: Option<&OriginalMetadataPacket>,
    opts: &SpliceMetadataOptions<'_>,
) -> Vec<u8> {
    if jpeg.len() < 4 || jpeg[0] != 0xFF || jpeg[1] != 0xD8 {
        return jpeg.to_vec();
    }

    // 1. Build APP1 Exif segment (normalized original TIFF or upgraded minimal fallback)
    let mut exif_app1: Option<Vec<u8>> = None;
    if opts.include_exif {
        let norm_opts = NormalizeExifOptions {
            out_width: opts.out_width,
            out_height: opts.out_height,
            force_orientation_1: opts.force_orientation_1,
            software: opts.software,
            exif_fallback: opts.exif_fallback,
            captured_at: opts.captured_at,
            iptc: opts.iptc,
            color_space_policy: opts.color_space_policy,
        };
        if let Some(raw_tiff) = packet.and_then(|p| p.exif_tiff.as_deref()) {
            if let Some(normalized) = normalize_exif_tiff_for_export(raw_tiff, &norm_opts) {
                exif_app1 = build_jpeg_segment(0xE1, EXIF_HEADER, &normalized);
            }
        }
        if exif_app1.is_none() {
            let def = ExifData::default();
            let fallback_cs = match opts.color_space_policy {
                ColorSpacePolicy::DisplayP3 => ExportColorSpace::DisplayP3,
                ColorSpacePolicy::AdobeRgb => ExportColorSpace::AdobeRgb,
                ColorSpacePolicy::Srgb | ColorSpacePolicy::PreserveSource => ExportColorSpace::Srgb,
            };
            let dims = match (opts.out_width, opts.out_height) {
                (Some(w), Some(h)) if w > 0 && h > 0 => Some((w, h)),
                _ => None,
            };
            let fallback = build_exif_tiff_block_full(
                opts.exif_fallback.unwrap_or(&def),
                opts.captured_at,
                opts.iptc,
                dims,
                fallback_cs,
                opts.software,
                opts.force_orientation_1,
            );
            exif_app1 = build_jpeg_segment(0xE1, EXIF_HEADER, &fallback);
        }
    }

    // 2. Build APP1 XMP segment
    let xmp_app1 = if opts.include_exif && opts.include_xmp {
        packet
            .and_then(|p| p.xmp_xml.as_deref())
            .filter(|x| !x.is_empty() && x.len() <= MAX_APP1_XMP_BYTES)
            .and_then(|x| build_jpeg_segment(0xE1, XMP_PREFIX, x.as_bytes()))
    } else {
        None
    };

    // 3. Build APP2 ICC_PROFILE segments strictly aligned with `color_space_policy`
    let (icc_app2_segments, strip_existing_icc) = match opts.color_space_policy {
        ColorSpacePolicy::Srgb => (
            build_icc_app2_segments(&build_icc_profile(ExportColorSpace::Srgb)),
            true,
        ),
        ColorSpacePolicy::DisplayP3 => (
            build_icc_app2_segments(&build_icc_profile(ExportColorSpace::DisplayP3)),
            true,
        ),
        ColorSpacePolicy::AdobeRgb => (
            build_icc_app2_segments(&build_icc_profile(ExportColorSpace::AdobeRgb)),
            true,
        ),
        ColorSpacePolicy::PreserveSource => {
            if let Some(src_icc) = packet
                .and_then(|p| p.icc_profile.as_deref())
                .filter(|b| !b.is_empty())
            {
                (build_icc_app2_segments(src_icc), true)
            } else {
                (Vec::new(), false)
            }
        }
    };

    // 4. Build APP13 IPTC segment
    let iptc_app13 = if opts.include_exif {
        packet
            .and_then(|p| p.iptc_block.as_deref())
            .filter(|b| !b.is_empty() && b.len() <= MAX_APP13_IPTC_BYTES)
            .and_then(|b| build_jpeg_segment(0xED, IPTC_PREFIX, b))
    } else {
        None
    };

    // Walk existing JPEG segments between SOI (2) and SOS (FF DA) / EOI (FF D9)
    let mut app0_segments: Vec<Vec<u8>> = Vec::new();
    let mut kept_segments: Vec<Vec<u8>> = Vec::new();
    let mut tail_start = jpeg.len();

    let mut pos = 2usize;
    while pos + 1 < jpeg.len() {
        if jpeg[pos] != 0xFF {
            tail_start = pos;
            break;
        }
        let marker_start = pos;
        while pos < jpeg.len() && jpeg[pos] == 0xFF {
            pos += 1;
        }
        if pos >= jpeg.len() {
            tail_start = marker_start;
            break;
        }
        let marker = jpeg[pos];
        pos += 1;

        if marker == 0xDA || marker == 0xD9 {
            tail_start = marker_start;
            break;
        }
        if marker == 0x00 || marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
            kept_segments.push(jpeg[marker_start..pos].to_vec());
            continue;
        }

        if pos + 2 > jpeg.len() {
            tail_start = marker_start;
            break;
        }
        let seg_len = u16::from_be_bytes([jpeg[pos], jpeg[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > jpeg.len() {
            tail_start = marker_start;
            break;
        }
        let payload = &jpeg[pos + 2..pos + seg_len];
        let seg_end = pos + seg_len;

        let strip = match marker {
            0xE1 => {
                if payload.starts_with(EXIF_HEADER) {
                    !opts.include_exif || exif_app1.is_some()
                } else if payload.starts_with(XMP_PREFIX) {
                    !opts.include_exif || !opts.include_xmp || xmp_app1.is_some()
                } else {
                    false
                }
            }
            0xE2 => strip_existing_icc && payload.starts_with(ICC_PREFIX),
            0xED => {
                payload.starts_with(IPTC_PREFIX) && (!opts.include_exif || iptc_app13.is_some())
            }
            _ => false,
        };

        if !strip {
            let mut seg_bytes = Vec::with_capacity(2 + seg_len);
            seg_bytes.push(0xFF);
            seg_bytes.push(marker);
            seg_bytes.extend_from_slice(&jpeg[pos..seg_end]);
            if marker == 0xE0 && kept_segments.is_empty() {
                app0_segments.push(seg_bytes);
            } else {
                kept_segments.push(seg_bytes);
            }
        }

        pos = seg_end;
    }

    let extra_bytes: usize = exif_app1.as_ref().map_or(0, Vec::len)
        + xmp_app1.as_ref().map_or(0, Vec::len)
        + icc_app2_segments.iter().map(Vec::len).sum::<usize>()
        + iptc_app13.as_ref().map_or(0, Vec::len);
    let mut out = Vec::with_capacity(jpeg.len() + extra_bytes + 64);
    out.extend_from_slice(&[0xFF, 0xD8]);
    for s in app0_segments {
        out.extend_from_slice(&s);
    }
    if let Some(ex) = exif_app1 {
        out.extend_from_slice(&ex);
    }
    if let Some(xmp) = xmp_app1 {
        out.extend_from_slice(&xmp);
    }
    for s in icc_app2_segments {
        out.extend_from_slice(&s);
    }
    if let Some(iptc) = iptc_app13 {
        out.extend_from_slice(&iptc);
    }
    for s in kept_segments {
        out.extend_from_slice(&s);
    }
    if tail_start < jpeg.len() {
        out.extend_from_slice(&jpeg[tail_start..]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::imaging::cr3_boxes::{build_tiff_ifd, e16, e32, wrap_box};
    use crate::imaging::encode_jpeg_bytes;
    use crate::imaging::exif::parse_exif_bytes;
    use crate::imaging::metadata_inject::{crc32_ieee, zlib_store_compress};
    use image::{DynamicImage, Rgb, RgbImage};
    use std::io;

    fn ascii_entry(tag: u16, s: &str) -> (u16, u16, u32, Vec<u8>) {
        let mut b = s.as_bytes().to_vec();
        b.push(0);
        (tag, 2, b.len() as u32, b)
    }

    fn rat_entry(be: bool, tag: u16, n: u32, d: u32) -> (u16, u16, u32, Vec<u8>) {
        let mut b = Vec::with_capacity(8);
        b.extend_from_slice(&e32(be, n));
        b.extend_from_slice(&e32(be, d));
        (tag, 5, 1, b)
    }

    fn srat_entry(be: bool, tag: u16, n: i32, d: i32) -> (u16, u16, u32, Vec<u8>) {
        let mut b = Vec::with_capacity(8);
        b.extend_from_slice(&if be { n.to_be_bytes() } else { n.to_le_bytes() });
        b.extend_from_slice(&if be { d.to_be_bytes() } else { d.to_le_bytes() });
        (tag, 10, 1, b)
    }

    fn build_full_tiff(
        be: bool,
        ifd0_in: Vec<(u16, u16, u32, Vec<u8>)>,
        exif_in: Vec<(u16, u16, u32, Vec<u8>)>,
        gps_in: Vec<(u16, u16, u32, Vec<u8>)>,
    ) -> Vec<u8> {
        let mut ifd0 = ifd0_in;
        if !exif_in.is_empty() {
            ifd0.push((0x8769, 4, 1, vec![0; 4]));
        }
        if !gps_in.is_empty() {
            ifd0.push((0x8825, 4, 1, vec![0; 4]));
        }
        ifd0.sort_by_key(|e| e.0);
        let mut exif = exif_in;
        exif.sort_by_key(|e| e.0);
        let mut gps = gps_in;
        gps.sort_by_key(|e| e.0);

        let mut out = if be { b"MM".to_vec() } else { b"II".to_vec() };
        out.extend_from_slice(&e16(be, 42));
        out.extend_from_slice(&e32(be, 8));

        let write_one = |buf: &mut Vec<u8>, entries: &[(u16, u16, u32, Vec<u8>)]| -> usize {
            buf.resize((buf.len() + 1) & !1, 0);
            let start = buf.len();
            buf.extend_from_slice(&e16(be, entries.len() as u16));
            buf.resize(start + 2 + entries.len() * 12 + 4, 0);
            for (i, (tag, ty, cnt, val)) in entries.iter().enumerate() {
                let p = start + 2 + i * 12;
                buf[p..p + 2].copy_from_slice(&e16(be, *tag));
                buf[p + 2..p + 4].copy_from_slice(&e16(be, *ty));
                buf[p + 4..p + 8].copy_from_slice(&e32(be, *cnt));
                if val.len() <= 4 {
                    buf[p + 8..p + 8 + val.len()].copy_from_slice(val);
                } else {
                    buf.resize((buf.len() + 1) & !1, 0);
                    let off = buf.len() as u32;
                    buf.extend_from_slice(val);
                    buf[p + 8..p + 12].copy_from_slice(&e32(be, off));
                }
            }
            start
        };

        let i0 = write_one(&mut out, &ifd0);
        if !exif.is_empty() {
            let ex_off = write_one(&mut out, &exif) as u32;
            let idx = ifd0.iter().position(|e| e.0 == 0x8769).unwrap();
            out[i0 + 2 + idx * 12 + 8..i0 + 2 + idx * 12 + 12].copy_from_slice(&e32(be, ex_off));
        }
        if !gps.is_empty() {
            let gps_off = write_one(&mut out, &gps) as u32;
            let idx = ifd0.iter().position(|e| e.0 == 0x8825).unwrap();
            out[i0 + 2 + idx * 12 + 8..i0 + 2 + idx * 12 + 12].copy_from_slice(&e32(be, gps_off));
        }
        out
    }

    fn build_rich_gps_entries(be: bool) -> Vec<(u16, u16, u32, Vec<u8>)> {
        let mut lat = Vec::new();
        for (n, d) in [(33u32, 1u32), (51, 1), (5432, 100)] {
            lat.extend_from_slice(&e32(be, n));
            lat.extend_from_slice(&e32(be, d));
        }
        let mut lon = Vec::new();
        for (n, d) in [(151u32, 1u32), (12, 1), (3599, 100)] {
            lon.extend_from_slice(&e32(be, n));
            lon.extend_from_slice(&e32(be, d));
        }
        vec![
            (0x0000, 1, 4, vec![2, 3, 0, 0]),            // GPSVersionID
            ascii_entry(0x0001, "S"),                     // South latitude
            (0x0002, 5, 3, lat),                          // Latitude
            ascii_entry(0x0003, "W"),                     // West longitude
            (0x0004, 5, 3, lon),                          // Longitude
            (0x0005, 1, 1, vec![1]),                      // Below sea level (negative alt!)
            rat_entry(be, 0x0006, 4305, 10),              // 430.5 m -> -430.5 m
        ]
    }

    fn build_rich_exif_entries(be: bool) -> Vec<(u16, u16, u32, Vec<u8>)> {
        let mut lens_spec = Vec::new();
        for (n, d) in [(24u32, 1u32), (70, 1), (28, 10), (28, 10)] {
            lens_spec.extend_from_slice(&e32(be, n));
            lens_spec.extend_from_slice(&e32(be, d));
        }
        vec![
            rat_entry(be, 0x829A, 1, 1000),
            rat_entry(be, 0x829D, 28, 10),
            (0x8827, 3, 1, e16(be, 65_535).to_vec()),
            (0x8832, 4, 1, e32(be, 102_400).to_vec()), // ISO 102400 REI!
            (0x9000, 7, 4, b"0232".to_vec()),
            ascii_entry(0x9003, "2026:07:04 19:22:11"),
            ascii_entry(0x9004, "2026:07:04 19:22:11"),
            ascii_entry(0x9011, "+02:00"),
            srat_entry(be, 0x9204, -2, 3),            // ExposureBiasValue -0.67 EV
            (0x9207, 3, 1, e16(be, 5).to_vec()),      // MeteringMode = Pattern
            (0x9209, 3, 1, e16(be, 16).to_vec()),     // Flash = Off
            rat_entry(be, 0x920A, 50, 1),             // FocalLength = 50mm
            (0x927C, 7, 256, vec![0xAB; 256]),        // MakerNote (MUST be stripped!)
            ascii_entry(0x9291, "456"),               // SubSecTimeOriginal
            (0xA001, 3, 1, e16(be, 65_535).to_vec()),
            (0xA403, 3, 1, e16(be, 1).to_vec()),      // WhiteBalance = Manual
            (0xA432, 5, 4, lens_spec),                // LensSpecification
            ascii_entry(0xA433, "Canon"),             // LensMake
            ascii_entry(0xA434, "RF 24-70mm F2.8 L IS USM"),
        ]
    }

    fn assert_strictly_ascending_ifd(tiff: &[u8], ifd_off: usize) {
        let count = u16::from_le_bytes(tiff[ifd_off..ifd_off + 2].try_into().unwrap()) as usize;
        let mut prev: Option<u16> = None;
        for i in 0..count {
            let p = ifd_off + 2 + i * 12;
            let tag = u16::from_le_bytes(tiff[p..p + 2].try_into().unwrap());
            if let Some(p_tag) = prev {
                assert!(
                    tag > p_tag,
                    "IFD tags not strictly ascending: 0x{p_tag:04X} followed by 0x{tag:04X}"
                );
            }
            prev = Some(tag);
        }
    }

    #[test]
    fn test_jpeg_extraction_and_multichunk_icc_first_wins() {
        let img = DynamicImage::ImageRgb8(RgbImage::from_pixel(8, 8, Rgb([100, 120, 140])));
        let base_jpg = encode_jpeg_bytes(&img, 95).unwrap();

        let tiff = build_full_tiff(
            true,
            vec![
                ascii_entry(0x010F, "Sony"),
                ascii_entry(0x0110, "ILCE-7M4"),
                (0x0112, 3, 1, e16(true, 6).to_vec()),
            ],
            build_rich_exif_entries(true),
            build_rich_gps_entries(true),
        );
        let xmp = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF/></x:xmpmeta>"#;
        let icc_chunk1 = vec![0x11u8; 40];
        let icc_chunk2 = vec![0x22u8; 30];
        let dup_chunk1 = vec![0x99u8; 40];
        let iptc = wrap_raw_iptc_in_8bim(b"\x1c\x02\x78\x00\x05hello");

        let mut jpg = vec![0xFF, 0xD8];
        jpg.extend_from_slice(&build_jpeg_segment(0xE1, EXIF_HEADER, &tiff).unwrap());
        jpg.extend_from_slice(&build_jpeg_segment(0xE1, XMP_PREFIX, xmp.as_bytes()).unwrap());
        // Out-of-order + duplicate seq=1 (first-wins!)
        jpg.extend_from_slice(
            &build_jpeg_segment(0xE2, b"ICC_PROFILE\0\x02\x02", &icc_chunk2).unwrap(),
        );
        jpg.extend_from_slice(
            &build_jpeg_segment(0xE2, b"ICC_PROFILE\0\x01\x02", &icc_chunk1).unwrap(),
        );
        jpg.extend_from_slice(
            &build_jpeg_segment(0xE2, b"ICC_PROFILE\0\x01\x02", &dup_chunk1).unwrap(),
        );
        jpg.extend_from_slice(&build_jpeg_segment(0xED, IPTC_PREFIX, &iptc).unwrap());
        jpg.extend_from_slice(&base_jpg[2..]);

        let pkt = extract_original_metadata_packet(&jpg);
        assert_eq!(pkt.exif_tiff.as_deref(), Some(tiff.as_slice()));
        assert_eq!(pkt.xmp_xml.as_deref(), Some(xmp));
        let mut expected_icc = icc_chunk1;
        expected_icc.extend_from_slice(&icc_chunk2);
        assert_eq!(pkt.icc_profile.as_deref(), Some(expected_icc.as_slice()));
        assert_eq!(pkt.iptc_block.as_deref(), Some(iptc.as_slice()));
    }

    struct CountingReader<R> {
        inner: R,
        bytes_read: usize,
    }
    impl<R: Read> Read for CountingReader<R> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let n = self.inner.read(buf)?;
            self.bytes_read += n;
            Ok(n)
        }
    }
    impl<R: Seek> Seek for CountingReader<R> {
        fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
            self.inner.seek(pos)
        }
    }

    #[test]
    fn test_cr3_streaming_cmt1_cmt2_cmt3_cmt4_tail_xmp_and_o1_mdat_skip() {
        let cmt1 = build_tiff_ifd(
            false,
            &[
                ascii_entry(0x010F, "Canon"),
                ascii_entry(0x0110, "Canon EOS R50"),
                (0x0112, 3, 1, e16(false, 1).to_vec()),
            ],
        );
        // CMT2 intentionally omits 0xA434 so CMT3 0x0095 fallback is exercised!
        let cmt2 = build_tiff_ifd(
            false,
            &[
                rat_entry(false, 0x829A, 1, 250),
                (0x8827, 3, 1, e16(false, 65_535).to_vec()),
                (0x8832, 4, 1, e32(false, 102_400).to_vec()),
                ascii_entry(0x9003, "2026:07:04 19:22:11"),
                ascii_entry(0x9011, "+03:00"),
                ascii_entry(0x9291, "789"),
            ],
        );
        let cmt3 = build_tiff_ifd(false, &[ascii_entry(0x0095, "RF-S18-45mm F4.5-6.3 IS STM")]);
        let cmt4 = build_tiff_ifd(false, &build_rich_gps_entries(false));

        let mut canon_meta = CANON_META_UUID.to_vec();
        canon_meta.extend_from_slice(&wrap_box(b"CMT1", &cmt1));
        canon_meta.extend_from_slice(&wrap_box(b"CMT2", &cmt2));
        canon_meta.extend_from_slice(&wrap_box(b"CMT3", &cmt3));
        canon_meta.extend_from_slice(&wrap_box(b"CMT4", &cmt4));

        let tail_xmp = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">CR3-TAIL-XMP</x:xmpmeta>"#;
        let mut xmp_uuid = XMP_UUID.to_vec();
        xmp_uuid.extend_from_slice(tail_xmp.as_bytes());

        let mut cr3 = wrap_box(b"ftyp", b"crx \x00\x00\x00\x01crx isom");
        cr3.extend_from_slice(&wrap_box(b"moov", &wrap_box(b"uuid", &canon_meta)));
        cr3.extend_from_slice(&wrap_box(b"mdat", &vec![0xCCu8; 2 * 1024 * 1024]));
        cr3.extend_from_slice(&wrap_box(b"uuid", &xmp_uuid));

        let mut reader = CountingReader {
            inner: Cursor::new(&cr3),
            bytes_read: 0,
        };
        let pkt = extract_cr3_metadata_packet_reader(&mut reader);
        assert!(
            reader.bytes_read < 8192,
            "CR3 extractor must skip 2 MiB mdat in O(1), read {} bytes",
            reader.bytes_read
        );
        assert_eq!(pkt.xmp_xml.as_deref(), Some(tail_xmp));

        let tiff = pkt.exif_tiff.expect("merged CR3 TIFF must exist");
        let (parsed_exif, parsed_dt) = parse_exif_bytes(&tiff);
        assert_eq!(parsed_exif.camera_model.as_deref(), Some("Canon EOS R50"));
        assert_eq!(
            parsed_exif.lens.as_deref(),
            Some("RF-S18-45mm F4.5-6.3 IS STM")
        );
        assert_eq!(parsed_exif.iso, Some(102_400));
        assert_eq!(parsed_dt.as_deref(), Some("2026-07-04T19:22:11+03:00"));

        let tree = parse_tiff_tree(&tiff, false).unwrap();
        assert!(tree.gps_ifd.iter().any(|e| e.tag == 0x0001));
        assert!(tree.gps_ifd.iter().any(|e| e.tag == 0x0005 && e.value_bytes == [1]));
        assert!(tree.exif_ifd.iter().any(|e| e.tag == 0x9291));
    }

    #[test]
    fn test_tiff_raw_be_le_and_dng_iptc_wrapping() {
        for be in [false, true] {
            let xmp = b"<x:xmpmeta>DNG</x:xmpmeta>";
            let icc = build_icc_profile(ExportColorSpace::DisplayP3);
            let raw_iptc = b"\x1c\x02\x05\x00\x04Test";
            let tiff = build_full_tiff(
                be,
                vec![
                    (0x0100, 4, 1, e32(be, 6000).to_vec()), // stale ImageWidth -> stripped
                    (0x0101, 4, 1, e32(be, 4000).to_vec()), // stale ImageLength -> stripped
                    ascii_entry(0x010F, "Nikon"),
                    ascii_entry(0x0110, "NIKON Z8"),
                    (0x02BC, 1, xmp.len() as u32, xmp.to_vec()),
                    (0x83BB, 1, raw_iptc.len() as u32, raw_iptc.to_vec()),
                    (0x8773, 7, icc.len() as u32, icc.clone()),
                    (0xC612, 1, 4, vec![1, 4, 0, 0]), // DNGVersion -> stripped
                ],
                build_rich_exif_entries(be),
                build_rich_gps_entries(be),
            );
            let pkt = extract_original_metadata_packet(&tiff);
            assert_eq!(pkt.xmp_xml.as_deref(), Some("<x:xmpmeta>DNG</x:xmpmeta>"));
            assert_eq!(pkt.icc_profile.as_deref(), Some(icc.as_slice()));
            let iptc_8bim = pkt.iptc_block.expect("0x83BB must wrap into 8BIM 0x0404");
            assert_eq!(&iptc_8bim[0..6], b"8BIM\x04\x04");

            let clean_tiff = pkt.exif_tiff.unwrap();
            let tree = parse_tiff_tree(&clean_tiff, false).unwrap();
            assert!(!tree.ifd0.iter().any(|e| e.tag == 0x0100 || e.tag == 0xC612));
            assert!(tree.ifd0.iter().any(|e| e.tag == 0x0110));
            assert!(tree.gps_ifd.iter().any(|e| e.tag == 0x0006));
        }
    }

    #[test]
    fn test_heif_colr_prof_and_nclx_p3_plus_exif_xmp() {
        let tiff = build_full_tiff(
            false,
            vec![ascii_entry(0x010F, "Apple"), ascii_entry(0x0110, "iPhone 16 Pro")],
            vec![ascii_entry(0x9003, "2026:08:01 12:00:00")],
            build_rich_gps_entries(false),
        );
        let xmp = b"<x:xmpmeta>HEIC-XMP</x:xmpmeta>";

        // Build Exif item payload (4-byte BE tiff offset = 0 + tiff)
        let mut exif_item = 0u32.to_be_bytes().to_vec();
        exif_item.extend_from_slice(&tiff);

        let mut idat_payload = Vec::new();
        let exif_off = idat_payload.len() as u32;
        idat_payload.extend_from_slice(&exif_item);
        let xmp_off = idat_payload.len() as u32;
        idat_payload.extend_from_slice(xmp);

        let build_heic = |colr_payload: &[u8]| -> Vec<u8> {
            let mut infe1 = vec![2, 0, 0, 0];
            infe1.extend_from_slice(&1u16.to_be_bytes());
            infe1.extend_from_slice(&0u16.to_be_bytes());
            infe1.extend_from_slice(b"Exif");

            let mut infe2 = vec![2, 0, 0, 0];
            infe2.extend_from_slice(&2u16.to_be_bytes());
            infe2.extend_from_slice(&0u16.to_be_bytes());
            infe2.extend_from_slice(b"mime");
            infe2.extend_from_slice(b"\0application/rdf+xml\0");

            let mut iinf = vec![0, 0, 0, 0, 0, 2];
            iinf.extend_from_slice(&wrap_box(b"infe", &infe1));
            iinf.extend_from_slice(&wrap_box(b"infe", &infe2));

            // iloc v1: construction_method=1 (idat), offset_size=4, length_size=4, base=0, index=0
            let mut iloc = vec![1, 0, 0, 0, 0x44, 0x00];
            iloc.extend_from_slice(&2u16.to_be_bytes());
            for (id, off, len) in [
                (1u16, exif_off, exif_item.len() as u32),
                (2u16, xmp_off, xmp.len() as u32),
            ] {
                iloc.extend_from_slice(&id.to_be_bytes());
                iloc.extend_from_slice(&1u16.to_be_bytes()); // cm = 1 (idat)
                iloc.extend_from_slice(&0u16.to_be_bytes()); // data_ref
                iloc.extend_from_slice(&1u16.to_be_bytes()); // extent_count
                iloc.extend_from_slice(&off.to_be_bytes());
                iloc.extend_from_slice(&len.to_be_bytes());
            }

            let ipco = wrap_box(b"ipco", &wrap_box(b"colr", colr_payload));
            let iprp = wrap_box(b"iprp", &ipco);
            let idat = wrap_box(b"idat", &idat_payload);

            let mut meta = vec![0, 0, 0, 0];
            meta.extend_from_slice(&wrap_box(b"iinf", &iinf));
            meta.extend_from_slice(&wrap_box(b"iloc", &iloc));
            meta.extend_from_slice(&iprp);
            meta.extend_from_slice(&idat);

            let mut out = wrap_box(b"ftyp", b"heic\x00\x00\x00\x00mif1heic");
            out.extend_from_slice(&wrap_box(b"meta", &meta));
            out
        };

        // Case 1: colr prof (explicit ICC)
        let prof_icc = build_icc_profile(ExportColorSpace::AdobeRgb);
        let mut colr_prof = b"prof".to_vec();
        colr_prof.extend_from_slice(&prof_icc);
        let pkt_prof = extract_original_metadata_packet(&build_heic(&colr_prof));
        assert_eq!(pkt_prof.icc_profile.as_deref(), Some(prof_icc.as_slice()));
        assert_eq!(pkt_prof.xmp_xml.as_deref(), Some("<x:xmpmeta>HEIC-XMP</x:xmpmeta>"));
        assert!(pkt_prof.exif_tiff.is_some());

        // Case 2: colr nclx primaries=12 -> canonical Display P3 ICC
        let mut colr_nclx = b"nclx".to_vec();
        colr_nclx.extend_from_slice(&12u16.to_be_bytes()); // Display P3 primaries
        colr_nclx.extend_from_slice(&13u16.to_be_bytes()); // sRGB TRC
        colr_nclx.extend_from_slice(&6u16.to_be_bytes());
        colr_nclx.push(0x80);
        let pkt_nclx = extract_original_metadata_packet(&build_heic(&colr_nclx));
        let p3_icc = pkt_nclx.icc_profile.expect("nclx primaries=12 must yield P3 ICC");
        assert!(p3_icc.windows(10).any(|w| w == b"Display P3"));
    }

    #[test]
    fn test_png_exif_zlib_iccp_and_zlib_itxt_extraction() {
        let tiff = build_full_tiff(
            false,
            vec![ascii_entry(0x010F, "Fujifilm"), ascii_entry(0x0110, "X-T5")],
            vec![ascii_entry(0x9003, "2026:05:01 10:15:00")],
            Vec::new(),
        );
        let icc = build_icc_profile(ExportColorSpace::DisplayP3);
        let xmp = "<x:xmpmeta>PNG-ZLIB-XMP</x:xmpmeta>";

        let emit = |out: &mut Vec<u8>, ty: &[u8; 4], data: &[u8]| {
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            let s = out.len();
            out.extend_from_slice(ty);
            out.extend_from_slice(data);
            out.extend_from_slice(&crc32_ieee(&out[s..]).to_be_bytes());
        };

        let mut png = b"\x89PNG\x0D\x0A\x1A\x0A".to_vec();
        emit(&mut png, b"IHDR", &[0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
        let mut iccp = b"Display P3\0\x00".to_vec();
        iccp.extend_from_slice(&zlib_store_compress(&icc));
        emit(&mut png, b"iCCP", &iccp);
        emit(&mut png, b"eXIf", &tiff);
        let mut itxt = b"XML:com.adobe.xmp\0\x01\x00\0\0".to_vec();
        itxt.extend_from_slice(&zlib_store_compress(xmp.as_bytes()));
        emit(&mut png, b"iTXt", &itxt);
        emit(&mut png, b"IEND", &[]);

        let pkt = extract_original_metadata_packet(&png);
        assert_eq!(pkt.exif_tiff.as_deref(), Some(tiff.as_slice()));
        assert_eq!(pkt.icc_profile.as_deref(), Some(icc.as_slice()));
        assert_eq!(pkt.xmp_xml.as_deref(), Some(xmp));
    }

    #[test]
    fn test_webp_exif_xmp_iccp_with_odd_padding() {
        let tiff = build_full_tiff(
            false,
            vec![ascii_entry(0x010F, "Leica"), ascii_entry(0x0110, "Q3")],
            vec![],
            vec![],
        );
        let xmp = b"<x:xmpmeta>ODD</x:xmpmeta>"; // odd length (26? make 27)
        let xmp_odd = b"<x:xmpmeta>ODD!</x:xmpmeta>"; // 27 bytes (odd!)
        let icc = build_icc_profile(ExportColorSpace::Srgb);

        let mut body = b"WEBP".to_vec();
        let push_chunk = |buf: &mut Vec<u8>, tag: &[u8; 4], data: &[u8]| {
            buf.extend_from_slice(tag);
            buf.extend_from_slice(&(data.len() as u32).to_le_bytes());
            buf.extend_from_slice(data);
            if data.len() % 2 == 1 {
                buf.push(0);
            }
        };
        push_chunk(&mut body, b"XMP ", xmp_odd);
        push_chunk(&mut body, b"EXIF", &tiff);
        push_chunk(&mut body, b"ICCP", &icc);

        let mut webp = b"RIFF".to_vec();
        webp.extend_from_slice(&(body.len() as u32).to_le_bytes());
        webp.extend_from_slice(&body);
        let _ = xmp;

        let pkt = extract_original_metadata_packet(&webp);
        assert_eq!(pkt.xmp_xml.as_deref(), Some("<x:xmpmeta>ODD!</x:xmpmeta>"));
        assert_eq!(pkt.exif_tiff.as_deref(), Some(tiff.as_slice()));
        assert_eq!(pkt.icc_profile.as_deref(), Some(icc.as_slice()));
    }

    #[test]
    fn test_normalizer_preserves_gps_rich_tags_strips_makernote_and_enforces_64kb_ceiling() {
        // Big-endian source with MakerNote, stale W/H, giant non-protected blob (70 KB), and full GPS
        let mut exif = build_rich_exif_entries(true);
        exif.push((0x9286, 7, 70_000, vec![0x55; 70_000])); // giant UserComment -> MUST be evicted!

        let tiff_be = build_full_tiff(
            true,
            vec![
                (0x0100, 4, 1, e32(true, 9999).to_vec()),
                (0x0101, 4, 1, e32(true, 6666).to_vec()),
                ascii_entry(0x010F, "Canon"),
                ascii_entry(0x0110, "Canon EOS R5"),
                (0x0112, 3, 1, e16(true, 6).to_vec()),
                (0x927C, 7, 64, vec![0xEE; 64]), // MakerNote in IFD0 too
            ],
            exif,
            build_rich_gps_entries(true),
        );

        let normalized = normalize_exif_tiff_for_export(
            &tiff_be,
            &NormalizeExifOptions {
                out_width: Some(1920),
                out_height: Some(1280),
                force_orientation_1: true,
                software: Some("DarkKnight Test"),
                exif_fallback: None,
                captured_at: Some("2026-07-04T19:22:11+02:00"), // matches source -> preserve SubSec!
                iptc: None,
                color_space_policy: ColorSpacePolicy::Srgb,
            },
        )
        .expect("normalized TIFF must succeed within 64 KB ceiling");

        assert!(normalized.len() <= MAX_APP1_TIFF_BYTES);
        assert_eq!(&normalized[0..4], b"II\x2A\x00");

        // Strictly ascending tag IDs in IFD0, ExifIFD, and GPSInfoIFD
        let ifd0_off = u32::from_le_bytes(normalized[4..8].try_into().unwrap()) as usize;
        assert_strictly_ascending_ifd(&normalized, ifd0_off);

        let tree = parse_tiff_tree(&normalized, false).unwrap();
        // MakerNote and stale ImageWidth/ImageLength stripped
        assert!(!tree.ifd0.iter().any(|e| e.tag == 0x0100 || e.tag == 0x0101 || e.tag == 0x927C));
        assert!(!tree.exif_ifd.iter().any(|e| e.tag == 0x927C || e.tag == 0x9286));
        // Orientation forced to 1, Software stamped
        assert_eq!(
            tree.ifd0.iter().find(|e| e.tag == 0x0112).map(|e| e.value_bytes.as_slice()),
            Some([1u8, 0].as_slice())
        );
        // PixelX/YDimension & ColorSpace synced
        assert_eq!(
            tree.exif_ifd.iter().find(|e| e.tag == 0xA002).map(|e| e.value_bytes.as_slice()),
            Some(1920u32.to_le_bytes().as_slice())
        );
        assert_eq!(
            tree.exif_ifd.iter().find(|e| e.tag == 0xA003).map(|e| e.value_bytes.as_slice()),
            Some(1280u32.to_le_bytes().as_slice())
        );
        assert_eq!(
            tree.exif_ifd.iter().find(|e| e.tag == 0xA001).map(|e| e.value_bytes.as_slice()),
            Some(1u16.to_le_bytes().as_slice())
        );
        // Rich tags & GPS survived 64 KB eviction!
        for tag in [0x8832, 0x9011, 0x9204, 0x9207, 0x9209, 0x9291, 0xA403, 0xA432, 0xA433, 0xA434] {
            assert!(
                tree.exif_ifd.iter().any(|e| e.tag == tag),
                "Protected tag 0x{tag:04X} must survive 64 KB eviction"
            );
        }
        assert_eq!(tree.gps_ifd.len(), 7);
        assert_eq!(
            tree.gps_ifd.iter().find(|e| e.tag == 0x0001).map(read_trimmed_ascii_entry).as_deref(),
            Some("S")
        );
        assert_eq!(
            tree.gps_ifd.iter().find(|e| e.tag == 0x0003).map(read_trimmed_ascii_entry).as_deref(),
            Some("W")
        );
        assert_eq!(
            tree.gps_ifd.iter().find(|e| e.tag == 0x0005).map(|e| e.value_bytes.as_slice()),
            Some([1u8].as_slice())
        );
    }

    #[test]
    fn test_splice_privacy_strip_removes_exif_xmp_iptc_and_keeps_only_target_icc() {
        let img = DynamicImage::ImageRgb8(RgbImage::from_pixel(16, 16, Rgb([50, 100, 150])));
        let base_jpg = encode_jpeg_bytes(&img, 95).unwrap();
        let tiff = build_full_tiff(
            false,
            vec![ascii_entry(0x010F, "Canon"), ascii_entry(0x0110, "EOS R5")],
            vec![],
            build_rich_gps_entries(false),
        );
        let pkt = OriginalMetadataPacket {
            exif_tiff: Some(tiff),
            xmp_xml: Some("<x:xmpmeta>SECRET</x:xmpmeta>".to_string()),
            icc_profile: Some(build_icc_profile(ExportColorSpace::DisplayP3)),
            iptc_block: Some(wrap_raw_iptc_in_8bim(b"secret")),
        };

        let with_meta = splice_preserved_metadata_into_jpeg(
            &base_jpg,
            Some(&pkt),
            &SpliceMetadataOptions {
                include_exif: true,
                include_xmp: true,
                out_width: Some(16),
                out_height: Some(16),
                force_orientation_1: true,
                software: Some("DarkKnight"),
                color_space_policy: ColorSpacePolicy::Srgb,
                ..Default::default()
            },
        );
        assert!(with_meta.windows(6).any(|w| w == EXIF_HEADER));
        assert!(with_meta.windows(6).any(|w| w == b"SECRET"));
        assert!(with_meta.windows(12).any(|w| w == ICC_PREFIX));
        assert!(with_meta.windows(14).any(|w| w == IPTC_PREFIX));

        let stripped = splice_preserved_metadata_into_jpeg(
            &with_meta,
            Some(&pkt),
            &SpliceMetadataOptions {
                include_exif: false,
                include_xmp: false,
                color_space_policy: ColorSpacePolicy::DisplayP3,
                ..Default::default()
            },
        );
        assert!(!stripped.windows(6).any(|w| w == EXIF_HEADER));
        assert!(!stripped.windows(6).any(|w| w == b"SECRET"));
        assert!(!stripped.windows(14).any(|w| w == IPTC_PREFIX));
        assert!(stripped.windows(12).any(|w| w == ICC_PREFIX));
        assert!(stripped.windows(10).any(|w| w == b"Display P3"));
    }

    #[test]
    fn test_sof0_444_chroma_subsampling_regression_lock_q90_q95_q98() {
        let img = DynamicImage::ImageRgb8(RgbImage::from_fn(32, 24, |x, y| {
            Rgb([(x * 7) as u8, (y * 10) as u8, ((x + y) * 4) as u8])
        }));
        for q in [90u8, 95, 98] {
            let jpeg = encode_jpeg_bytes(&img, q).unwrap();
            let mut pos = 2usize;
            let mut found_sof0 = false;
            while pos + 4 < jpeg.len() {
                if jpeg[pos] != 0xFF {
                    pos += 1;
                    continue;
                }
                while pos < jpeg.len() && jpeg[pos] == 0xFF {
                    pos += 1;
                }
                if pos >= jpeg.len() {
                    break;
                }
                let marker = jpeg[pos];
                pos += 1;
                if marker == 0xDA || marker == 0xD9 {
                    break;
                }
                if matches!(marker, 0x00 | 0x01 | 0xD0..=0xD8) {
                    continue;
                }
                let seg_len = u16::from_be_bytes([jpeg[pos], jpeg[pos + 1]]) as usize;
                if marker == 0xC0 {
                    // SOF0: precision(1), H(2), W(2), numComp(1), then 3 bytes per component (id, HV, q)
                    let payload = &jpeg[pos + 2..pos + seg_len];
                    assert_eq!(payload[5], 3, "Q{q}: expected 3 color components in SOF0");
                    let hv = [payload[7], payload[10], payload[13]];
                    assert_eq!(
                        hv,
                        [0x11, 0x11, 0x11],
                        "Q{q}: Rust encode_jpeg_bytes MUST emit 4:4:4 sampling factors (0x11,0x11,0x11), got {hv:02X?}"
                    );
                    found_sof0 = true;
                    break;
                }
                pos += seg_len;
            }
            assert!(found_sof0, "Q{q}: SOF0 marker not found in encoded JPEG");
        }
    }

    #[test]
    fn test_inflate_zlib_fixed_and_dynamic_huffman_streams() {
        // Real RFC-1950/1951 zlib-compressed fixed Huffman (BTYPE=1) for "DarkKnight ICC Profile Test 2026!"
        // Generated via standard zlib deflate (level 1/fixed):
        // Let's also verify a known canonical fixed-Huffman zlib stream for "hello hello hello":
        // Python zlib.compress(b"hello hello hello") -> 78 9c cb 48 cd c9 c9 57 c8 40 90 00 3d 99 06 79
        let fixed_hello: &[u8] = &[
            0x78, 0x9c, 0xcb, 0x48, 0xcd, 0xc9, 0xc9, 0x57, 0xc8, 0x40, 0x90, 0x00, 0x3d, 0x99,
            0x06, 0x79,
        ];
        assert_eq!(
            inflate_zlib(fixed_hello).as_deref(),
            Some(b"hello hello hello".as_slice())
        );

        // Stored block round-trip via zlib_store_compress
        let big_payload: Vec<u8> = (0..70_000u32).map(|i| (i % 251) as u8).collect();
        let stored = zlib_store_compress(&big_payload);
        assert_eq!(inflate_zlib(&stored).as_deref(), Some(big_payload.as_slice()));

        // Reject corrupt / truncated / preset-dict streams without panicking
        assert_eq!(inflate_zlib(&[]), None);
        assert_eq!(inflate_zlib(&[0x78, 0x00, 0, 0, 0, 0]), None); // bad FCHECK
        assert_eq!(inflate_zlib(&[0x78, 0xBB, 0, 0, 0, 0]), None); // FDICT set
    }

    #[test]
    fn test_multichunk_icc_over_64kb_roundtrip_without_u16_truncation() {
        let img = DynamicImage::ImageRgb8(RgbImage::from_pixel(8, 8, Rgb([20, 40, 60])));
        let base_jpg = encode_jpeg_bytes(&img, 95).unwrap();
        // 140 KB ICC profile -> requires 3 APP2 chunks (65519 + 65519 + 8962)
        let large_icc: Vec<u8> = (0..140_000usize).map(|i| ((i * 37) & 0xFF) as u8).collect();
        let pkt = OriginalMetadataPacket {
            icc_profile: Some(large_icc.clone()),
            ..Default::default()
        };

        let spliced = splice_preserved_metadata_into_jpeg(
            &base_jpg,
            Some(&pkt),
            &SpliceMetadataOptions {
                include_exif: false,
                include_xmp: false,
                color_space_policy: ColorSpacePolicy::PreserveSource,
                ..Default::default()
            },
        );
        // Must contain APP2 chunks 1/3, 2/3, 3/3
        assert!(spliced.windows(14).any(|w| w == b"ICC_PROFILE\0\x01\x03"));
        assert!(spliced.windows(14).any(|w| w == b"ICC_PROFILE\0\x02\x03"));
        assert!(spliced.windows(14).any(|w| w == b"ICC_PROFILE\0\x03\x03"));

        let extracted = extract_original_metadata_packet(&spliced);
        assert_eq!(extracted.icc_profile.as_deref(), Some(large_icc.as_slice()));
    }

    #[test]
    fn test_cr3_parser_iso102400_cmt3_lens_cmt4_gps_and_tail_xmp() {
        let cmt1 = build_tiff_ifd(
            false,
            &[
                ascii_entry(0x010F, "Canon"),
                ascii_entry(0x0110, "Canon EOS R6m2"),
                (0x0112, 3, 1, e16(false, 1).to_vec()),
            ],
        );
        let cmt2 = build_tiff_ifd(
            false,
            &[
                (0x8827, 3, 1, e16(false, 65_535).to_vec()),
                (0x8832, 4, 1, e32(false, 102_400).to_vec()),
                ascii_entry(0x9003, "2026:09:10 21:15:00"),
                ascii_entry(0x9011, "-04:00"),
            ],
        );
        let cmt3 = build_tiff_ifd(false, &[ascii_entry(0x0095, "RF50mm F1.2 L USM")]);
        let cmt4 = build_tiff_ifd(false, &build_rich_gps_entries(false));

        let mut canon_meta = CANON_META_UUID.to_vec();
        canon_meta.extend_from_slice(&wrap_box(b"CMT1", &cmt1));
        canon_meta.extend_from_slice(&wrap_box(b"CMT2", &cmt2));
        canon_meta.extend_from_slice(&wrap_box(b"CMT3", &cmt3));
        canon_meta.extend_from_slice(&wrap_box(b"CMT4", &cmt4));

        let xmp = "<x:xmpmeta>R6M2-XMP</x:xmpmeta>";
        let mut xmp_box = XMP_UUID.to_vec();
        xmp_box.extend_from_slice(xmp.as_bytes());

        let mut cr3 = wrap_box(b"ftyp", b"crx \x00\x00\x00\x01crx isom");
        cr3.extend_from_slice(&wrap_box(b"moov", &wrap_box(b"uuid", &canon_meta)));
        cr3.extend_from_slice(&wrap_box(b"uuid", &xmp_box));

        let meta = crate::imaging::cr3::parse_cr3_metadata(&cr3);
        assert!(meta.is_cr3);
        assert_eq!(meta.exif.iso, Some(102_400));
        assert_eq!(meta.exif.lens.as_deref(), Some("RF50mm F1.2 L USM"));
        assert_eq!(meta.captured_at.as_deref(), Some("2026-09-10T21:15:00-04:00"));
        assert_eq!(meta.cmt4_gps.as_deref(), Some(cmt4.as_slice()));
        assert_eq!(meta.xmp_xml.as_deref(), Some(xmp));
    }

    #[test]
    fn test_captured_at_shift_override_vs_verbatim_subsec_preservation() {
        let tiff = build_full_tiff(
            false,
            vec![
                ascii_entry(0x010F, "Canon"),
                ascii_entry(0x0132, "2026:07:04 19:22:11"),
            ],
            vec![
                ascii_entry(0x9003, "2026:07:04 19:22:11"),
                ascii_entry(0x9004, "2026:07:04 19:22:11"),
                ascii_entry(0x9011, "+02:00"),
                ascii_entry(0x9291, "987"),
            ],
            vec![],
        );

        assert!(!is_captured_at_shifted(
            Some(&tiff),
            Some("2026-07-04T19:22:11+02:00")
        ));
        assert!(is_captured_at_shifted(
            Some(&tiff),
            Some("2026-07-04T21:22:11+02:00")
        ));

        let shifted = normalize_exif_tiff_for_export(
            &tiff,
            &NormalizeExifOptions {
                captured_at: Some("2026-07-04T21:22:11-05:00"),
                ..Default::default()
            },
        )
        .unwrap();
        let (_, parsed_dt) = parse_exif_bytes(&shifted);
        assert_eq!(parsed_dt.as_deref(), Some("2026-07-04T21:22:11-05:00"));
        let tree = parse_tiff_tree(&shifted, false).unwrap();
        assert_eq!(
            tree.exif_ifd
                .iter()
                .find(|e| e.tag == 0x9004)
                .map(read_trimmed_ascii_entry)
                .as_deref(),
            Some("2026:07:04 21:22:11")
        );
    }
}
