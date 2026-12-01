//! Pure-Rust ICC v2.1 profile builder (`sRGB`, `Display P3`, `Adobe RGB 1998`),
//! EXIF TIFF IFD encoder, Baseline 16-bit RGB TIFF writer, and JPEG/PNG metadata/ICC injector
//! (zero extra crates).

use crate::models::{ExifData, ExportColorSpace, IptcMetadata};

pub const SOFTWARE_TAG: &str = concat!("DarkKnight ", env!("CARGO_PKG_VERSION"));
const PNG_SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Standard IEEE 802.3 CRC-32 (`0xEDB88320`) used by PNG chunks.
pub fn crc32_ieee(data: &[u8]) -> u32 {
    !data.iter().fold(0xFFFF_FFFF_u32, |crc, &b| {
        (0..8).fold(crc ^ b as u32, |c, _| {
            (c >> 1) ^ (0xEDB8_8320 & (c & 1).wrapping_neg())
        })
    })
}

/// Zero-dep RFC 1950 zlib stream using valid RFC 1951 stored DEFLATE blocks + Adler-32.
pub fn zlib_store_compress(data: &[u8]) -> Vec<u8> {
    let mut out = vec![0x78, 0x01];
    let n = data.len().div_ceil(65_535).max(1);
    for idx in 0..n {
        let c = &data[idx * 65_535..((idx + 1) * 65_535).min(data.len())];
        let len = c.len() as u16;
        out.push(u8::from(idx + 1 == n));
        out.extend_from_slice(&[len.to_le_bytes(), (!len).to_le_bytes()].concat());
        out.extend_from_slice(c);
    }
    let (s1, s2) = data.iter().fold((1u32, 0u32), |(a, b), &x| {
        let a = (a + x as u32) % 65_521;
        (a, (b + a) % 65_521)
    });
    out.extend_from_slice(&((s2 << 16) | s1).to_be_bytes());
    out
}

fn build_srgb_trc_curv() -> Vec<u8> {
    let mut trc = b"curv\0\0\0\0\x00\x00\x01\x00".to_vec();
    for i in 0..256u32 {
        let x = i as f64 / 255.0;
        let l = if x <= 0.04045 {
            x / 12.92
        } else {
            ((x + 0.055) / 1.055).powf(2.4)
        };
        trc.extend_from_slice(&((l * 65_535.0).round() as u16).to_be_bytes());
    }
    trc
}

fn icc_png_profile_name(cs: ExportColorSpace) -> &'static [u8] {
    match cs {
        ExportColorSpace::Srgb => b"sRGB",
        ExportColorSpace::DisplayP3 => b"Display P3",
        ExportColorSpace::AdobeRgb => b"Adobe RGB (1998)",
    }
}

/// Builds a compact, standards-compliant ICC v2.1 RGB matrix-shaper profile (`<= 3.5 KB`)
/// with exact D50-adapted PCS primaries (`rXYZ`, `gXYZ`, `bXYZ`), D50 `wtpt`, `desc`, and
/// `rTRC`/`gTRC`/`bTRC` (`curv` sRGB LUT for `sRGB` & `Display P3`, gamma `563/256` for `Adobe RGB`).
pub fn build_icc_profile(color_space: ExportColorSpace) -> Vec<u8> {
    let (desc_str, dev_id, r_xyz, g_xyz, b_xyz, trc) = match color_space {
        ExportColorSpace::Srgb => (
            "sRGB IEC61966-2.1",
            *b"IEC sRGB",
            [0x0000_6FA0, 0x0000_38F5, 0x0000_0390],
            [0x0000_6297, 0x0000_B787, 0x0000_18D9],
            [0x0000_249F, 0x0000_0F84, 0x0000_B6C3],
            build_srgb_trc_curv(),
        ),
        ExportColorSpace::DisplayP3 => (
            "Display P3",
            *b"APPLP3  ",
            [0x0000_83DF, 0x0000_3DBF, -0x0000_0045],
            [0x0000_4ABF, 0x0000_B137, 0x0000_0AB9],
            [0x0000_2838, 0x0000_110B, 0x0000_C8B9],
            build_srgb_trc_curv(),
        ),
        ExportColorSpace::AdobeRgb => (
            "Adobe RGB (1998)",
            *b"ADBEARGB",
            [0x0000_9C18, 0x0000_4FA5, 0x0000_04FC],
            [0x0000_348D, 0x0000_A02C, 0x0000_0F95],
            [0x0000_2631, 0x0000_102F, 0x0000_BE9C],
            // ICC v2.1 curv count = 1, u8Fixed8Number 0x0233 = 563 / 256 (exact Adobe RGB 1998 TRC)
            b"curv\0\0\0\0\x00\x00\x00\x01\x02\x33".to_vec(),
        ),
    };
    let mut desc = b"desc\0\0\0\0".to_vec();
    desc.extend_from_slice(&((desc_str.len() + 1) as u32).to_be_bytes());
    desc.extend_from_slice(desc_str.as_bytes());
    desc.push(0);
    desc.resize(desc.len() + 78, 0);
    let xyz = |v: [i32; 3]| {
        let b = v.map(i32::to_be_bytes).concat();
        [b"XYZ \0\0\0\0".as_slice(), &b].concat()
    };
    let cprt = b"text\0\0\0\0Public Domain / DarkKnight\0".to_vec();
    let tags = [
        (*b"desc", desc),
        (*b"cprt", cprt),
        (*b"wtpt", xyz([0x0000_F6D6, 0x0001_0000, 0x0000_D32D])),
        (*b"rXYZ", xyz(r_xyz)),
        (*b"gXYZ", xyz(g_xyz)),
        (*b"bXYZ", xyz(b_xyz)),
        (*b"rTRC", trc),
    ];
    let mut out = vec![0u8; 240];
    out[8..30].copy_from_slice(b"\x02\x10\0\0mntrRGB XYZ \x07\xEA\0\x01\0\x01");
    out[36..44].copy_from_slice(b"acspMSFT");
    out[48..56].copy_from_slice(&dev_id);
    out[68..84].copy_from_slice(b"\0\0\xF6\xD6\0\x01\0\0\0\0\xD3\x2DDKNT");
    out[128..132].copy_from_slice(&9u32.to_be_bytes());
    let mut trc_loc = (0u32, 0u32);
    for (i, (sig, data)) in tags.into_iter().enumerate() {
        out.resize((out.len() + 3) & !3, 0);
        let (off, len) = (out.len() as u32, data.len() as u32);
        out.extend_from_slice(&data);
        if sig == *b"rTRC" {
            trc_loc = (off, len);
        }
        out[132 + i * 12..144 + i * 12]
            .copy_from_slice(&[sig, off.to_be_bytes(), len.to_be_bytes()].concat());
    }
    for (i, sig) in [(7, *b"gTRC"), (8, *b"bTRC")] {
        out[132 + i * 12..144 + i * 12]
            .copy_from_slice(&[sig, trc_loc.0.to_be_bytes(), trc_loc.1.to_be_bytes()].concat());
    }
    out.resize((out.len() + 3) & !3, 0);
    let total = out.len() as u32;
    out[0..4].copy_from_slice(&total.to_be_bytes());
    out
}

/// Builds a compact valid **sRGB IEC61966-2.1 ICC v2.1 profile** (~988 B, `<= 3.5 KB`).
pub fn build_srgb_icc_profile() -> Vec<u8> {
    build_icc_profile(ExportColorSpace::Srgb)
}

type Entry = (u16, u16, u32, Vec<u8>);

fn e_ascii(t: u16, s: &str) -> Entry {
    (t, 2, (s.len() + 1) as u32, [s.as_bytes(), &[0]].concat())
}
fn e_rat(t: u16, n: u32, d: u32) -> Entry {
    (t, 5, 1, [n.to_le_bytes(), d.to_le_bytes()].concat())
}
fn write_ifd(out: &mut Vec<u8>, entries: &mut [Entry]) -> usize {
    entries.sort_by_key(|e| e.0);
    out.resize((out.len() + 1) & !1, 0);
    let off = out.len();
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.resize(off + 2 + entries.len() * 12 + 4, 0);
    for (i, (tag, ty, cnt, val)) in entries.iter().enumerate() {
        let p = off + 2 + i * 12;
        out[p..p + 2].copy_from_slice(&tag.to_le_bytes());
        out[p + 2..p + 4].copy_from_slice(&ty.to_le_bytes());
        out[p + 4..p + 8].copy_from_slice(&cnt.to_le_bytes());
        if val.len() <= 4 {
            out[p + 8..p + 8 + val.len()].copy_from_slice(val);
        } else {
            out.resize((out.len() + 1) & !1, 0);
            let d = out.len() as u32;
            out.extend_from_slice(val);
            out[p + 8..p + 12].copy_from_slice(&d.to_le_bytes());
        }
    }
    off
}
fn patch_u32(out: &mut [u8], ifd_off: usize, entries: &[Entry], tag: u16, val: u32) {
    if let Some(i) = entries.iter().position(|e| e.0 == tag) {
        let s = ifd_off + 2 + i * 12 + 8;
        out[s..s + 4].copy_from_slice(&val.to_le_bytes());
    }
}
fn fmt_exif_dt(cap: Option<&str>) -> Option<String> {
    let d: String = cap?.chars().filter(|c| c.is_ascii_digit()).collect();
    if d.len() < 8 {
        return None;
    }
    let hms = (d.len() >= 14).then(|| format!("{}:{}:{}", &d[8..10], &d[10..12], &d[12..14]));
    let tail = hms.as_deref().unwrap_or("00:00:00");
    Some(format!("{}:{}:{} {tail}", &d[0..4], &d[4..6], &d[6..8]))
}
fn parse_shutter(s: &str) -> Option<(u32, u32)> {
    let c = s.trim().trim_end_matches(['s', 'S', '"']).trim();
    if let Some((n, d)) = c.split_once('/') {
        let (num, den) = (n.trim().parse().ok()?, d.trim().parse().ok()?);
        return (den > 0).then_some((num, den));
    }
    let secs: f64 = c.parse().ok()?;
    (secs.is_finite() && secs > 0.0).then(|| ((secs * 1000.0).round().max(1.0) as u32, 1000))
}
fn collect_exif(e: &ExifData, cap: Option<&str>, ifd0: &mut Vec<Entry>, ex: &mut Vec<Entry>) {
    for (tag, val) in [(271, &e.camera_make), (272, &e.camera_model)] {
        if let Some(s) = val.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            ifd0.push(e_ascii(tag, s));
        }
    }
    ifd0.push(e_ascii(305, SOFTWARE_TAG));
    if let Some(dt) = fmt_exif_dt(cap) {
        ifd0.push(e_ascii(306, &dt));
        ex.push(e_ascii(36_867, &dt));
    }
    if let Some((n, d)) = e.shutter_speed.as_deref().and_then(parse_shutter) {
        ex.push(e_rat(33_434, n, d));
    }
    for (tag, val) in [(33_437, e.aperture), (37_386, e.focal_length)] {
        if let Some(v) = val.filter(|v| v.is_finite() && *v > 0.0) {
            ex.push(e_rat(tag, (v * 100.0).round() as u32, 100));
        }
    }
    if let Some(iso) = e.iso.filter(|&v| v > 0) {
        ex.push((34_855, 3, 1, (iso.min(65_535) as u16).to_le_bytes().into()));
    }
    ex.push((36_864, 7, 4, b"0232".to_vec()));
    if let Some(s) = e.lens.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        ex.push(e_ascii(42_036, s));
    }
}
fn collect_iptc_ifd0(iptc: Option<&IptcMetadata>, ifd0: &mut Vec<Entry>) {
    let Some(raw) = iptc else {
        return;
    };
    let clean = raw.sanitized();
    if let Some(desc) = clean.caption.as_deref().or(clean.title.as_deref()) {
        ifd0.push(e_ascii(0x010E, desc));
    }
    if let Some(creator) = clean.creator.as_deref() {
        ifd0.push(e_ascii(0x013B, creator));
    }
    if let Some(copyright) = clean.copyright.as_deref() {
        ifd0.push(e_ascii(0x8298, copyright));
    }
}

fn build_tiff(ifd0: &mut [Entry], ex: &mut [Entry], cap: usize) -> (Vec<u8>, usize) {
    let mut out = Vec::with_capacity(cap);
    out.extend_from_slice(&[b'I', b'I', 0x2A, 0x00, 8, 0, 0, 0]);
    let i0 = write_ifd(&mut out, ifd0);
    if !ex.is_empty() {
        let ex_off = write_ifd(&mut out, ex);
        patch_u32(&mut out, i0, ifd0, 34_665, ex_off as u32);
    }
    (out, i0)
}

/// Builds a valid Little-Endian EXIF TIFF payload (`II\x2A\x00` + IFD0 + ExifIFD).
pub fn build_exif_tiff_block(exif: &ExifData, captured_at: Option<&str>) -> Vec<u8> {
    build_exif_tiff_block_with_iptc(exif, captured_at, None)
}

/// Builds a valid Little-Endian EXIF TIFF payload including IPTC IFD0 tags
/// (`0x010E` ImageDescription, `0x013B` Artist, `0x8298` Copyright).
pub fn build_exif_tiff_block_with_iptc(
    exif: &ExifData,
    captured_at: Option<&str>,
    iptc: Option<&IptcMetadata>,
) -> Vec<u8> {
    let (mut ifd0, mut ex) = (Vec::with_capacity(9), Vec::with_capacity(8));
    collect_exif(exif, captured_at, &mut ifd0, &mut ex);
    collect_iptc_ifd0(iptc, &mut ifd0);
    ifd0.push((34_665, 4, 1, vec![0; 4]));
    build_tiff(&mut ifd0, &mut ex, 320).0
}

fn exif_block_opt(
    exif: Option<&ExifData>,
    cap: Option<&str>,
    iptc: Option<&IptcMetadata>,
    include: bool,
) -> Option<Vec<u8>> {
    include
        .then(|| build_exif_tiff_block_with_iptc(exif.unwrap_or(&ExifData::default()), cap, iptc))
}

/// Pure-Rust Baseline 16-bit RGB TIFF writer (`II\x2A\x00`, `BitsPerSample = [16,16,16]`)
/// with Tag `34675` ICC v2.1 profile ALWAYS embedded and optional EXIF / `ExifIFD` (Tag `34665`).
pub fn encode_tiff16_bytes(
    rgb16: &[u16],
    width: u32,
    height: u32,
    exif: Option<&ExifData>,
    captured_at: Option<&str>,
    include_exif: bool,
) -> Result<Vec<u8>, String> {
    encode_tiff16_bytes_with_color_space(
        rgb16,
        width,
        height,
        exif,
        captured_at,
        include_exif,
        ExportColorSpace::Srgb,
    )
}

/// Pure-Rust Baseline 16-bit RGB TIFF writer embedding the genuine ICC v2.1 profile for `color_space`.
pub fn encode_tiff16_bytes_with_color_space(
    rgb16: &[u16],
    width: u32,
    height: u32,
    exif: Option<&ExifData>,
    captured_at: Option<&str>,
    include_exif: bool,
    color_space: ExportColorSpace,
) -> Result<Vec<u8>, String> {
    encode_tiff16_bytes_with_metadata(
        rgb16,
        width,
        height,
        exif,
        captured_at,
        None,
        include_exif,
        color_space,
    )
}

/// Pure-Rust Baseline 16-bit RGB TIFF writer embedding ICC v2.1 + optional EXIF & IPTC IFD0 tags
/// (`270` ImageDescription, `315` Artist, `33432` Copyright).
#[allow(clippy::too_many_arguments)]
pub fn encode_tiff16_bytes_with_metadata(
    rgb16: &[u16],
    width: u32,
    height: u32,
    exif: Option<&ExifData>,
    captured_at: Option<&str>,
    iptc: Option<&IptcMetadata>,
    include_exif: bool,
    color_space: ExportColorSpace,
) -> Result<Vec<u8>, String> {
    let exp = (width as usize)
        .checked_mul(height as usize)
        .and_then(|p| p.checked_mul(3));
    if width == 0 || height == 0 || exp != Some(rgb16.len()) {
        return Err("Invalid TIFF16 dimensions or sample buffer length".to_string());
    }
    let sbytes = u32::try_from(rgb16.len().saturating_mul(2))
        .map_err(|_| "TIFF16 payload exceeds 4 GiB limit".to_string())?;
    let (w, h, icc) = (width, height, build_icc_profile(color_space));
    let mut ifd0: Vec<Entry> = vec![
        (258, 3, 3, [16u16, 16, 16].map(u16::to_le_bytes).concat()),
        e_rat(282, 300, 1),
        e_rat(283, 300, 1),
        (34_675, 7, icc.len() as u32, icc),
    ];
    for (t, v) in [(256, w), (257, h), (273, 0), (278, h), (279, sbytes)] {
        ifd0.push((t, 4, 1, v.to_le_bytes().into()));
    }
    for (t, v) in [(259, 1u16), (262, 2), (277, 3), (284, 1), (296, 2)] {
        ifd0.push((t, 3, 1, v.to_le_bytes().into()));
    }
    let mut ex = Vec::new();
    if include_exif {
        let def = ExifData::default();
        collect_exif(exif.unwrap_or(&def), captured_at, &mut ifd0, &mut ex);
        collect_iptc_ifd0(iptc, &mut ifd0);
        ifd0.push((34_665, 4, 1, vec![0; 4]));
    }
    let (mut out, i0) = build_tiff(&mut ifd0, &mut ex, sbytes as usize + 2048);
    out.resize((out.len() + 3) & !3, 0);
    let off = u32::try_from(out.len()).map_err(|_| "TIFF16 strip offset overflow".to_string())?;
    patch_u32(&mut out, i0, &ifd0, 273, off);
    for &s in rgb16 {
        out.extend_from_slice(&s.to_le_bytes());
    }
    Ok(out)
}

/// Strips existing `APP1` (`Exif\0\0`) & `APP2` (`ICC_PROFILE\0`), inserts `APP2` sRGB ICC
/// right after `SOI`, and inserts `APP1` EXIF ONLY when `include_exif == true`.
pub fn inject_jpeg_metadata(
    jpeg: &[u8],
    exif: Option<&ExifData>,
    captured_at: Option<&str>,
    include_exif: bool,
) -> Vec<u8> {
    inject_jpeg_metadata_with_color_space(
        jpeg,
        exif,
        captured_at,
        include_exif,
        ExportColorSpace::Srgb,
    )
}

/// Strips existing `APP1`/`APP2`, inserts `APP2` ICC v2.1 profile for `color_space` right after
/// `SOI`, and inserts `APP1` EXIF ONLY when `include_exif == true`.
pub fn inject_jpeg_metadata_with_color_space(
    jpeg: &[u8],
    exif: Option<&ExifData>,
    captured_at: Option<&str>,
    include_exif: bool,
    color_space: ExportColorSpace,
) -> Vec<u8> {
    inject_jpeg_metadata_with_iptc(jpeg, exif, captured_at, None, include_exif, color_space)
}

/// Strips existing `APP1`/`APP2`, inserts `APP2` ICC v2.1 profile, and inserts `APP1` EXIF +
/// IPTC IFD0 tags (`0x010E`, `0x013B`, `0x8298`) ONLY when `include_exif == true`.
pub fn inject_jpeg_metadata_with_iptc(
    jpeg: &[u8],
    exif: Option<&ExifData>,
    captured_at: Option<&str>,
    iptc: Option<&IptcMetadata>,
    include_exif: bool,
    color_space: ExportColorSpace,
) -> Vec<u8> {
    if !jpeg.starts_with(&[0xFF, 0xD8]) {
        return jpeg.to_vec();
    }
    let icc = build_icc_profile(color_space);
    let mut out = Vec::with_capacity(jpeg.len() + icc.len() + 512);
    out.extend_from_slice(&[0xFF, 0xD8]);
    let mut push_app = |m: u8, pfx: &[u8], body: &[u8]| {
        let len = (2 + pfx.len() + body.len()) as u16;
        out.extend_from_slice(&[0xFF, m, (len >> 8) as u8, len as u8]);
        out.extend_from_slice(pfx);
        out.extend_from_slice(body);
    };
    push_app(0xE2, b"ICC_PROFILE\0\x01\x01", &icc);
    if let Some(ex) = exif_block_opt(exif, captured_at, iptc, include_exif) {
        push_app(0xE1, b"Exif\0\0", &ex);
    }
    let mut pos = 2usize;
    while pos < jpeg.len() {
        let start = pos;
        while pos < jpeg.len() && jpeg[pos] == 0xFF {
            pos += 1;
        }
        let Some(&m) = (pos > start).then(|| jpeg.get(pos)).flatten() else {
            out.extend_from_slice(&jpeg[start..]);
            break;
        };
        pos += 1;
        if m == 0xDA || m == 0xD9 {
            out.extend_from_slice(&jpeg[start..]);
            break;
        }
        if matches!(m, 0x01 | 0xD0..=0xD8) {
            out.extend_from_slice(&jpeg[start..pos]);
            continue;
        }
        let len = jpeg
            .get(pos..pos + 2)
            .map_or(0, |b| u16::from_be_bytes([b[0], b[1]]) as usize);
        if len < 2 || pos + len > jpeg.len() {
            out.extend_from_slice(&jpeg[start..]);
            break;
        }
        let p = &jpeg[pos + 2..pos + len];
        if !((m == 0xE1 && p.starts_with(b"Exif\0\0"))
            || (m == 0xE2 && p.starts_with(b"ICC_PROFILE\0")))
        {
            out.extend_from_slice(&jpeg[start..pos + len]);
        }
        pos += len;
    }
    out
}

/// Injects a CRC32-checked PNG `iCCP` chunk (`"sRGB\0\x00"` + zlib sRGB ICC) right after `IHDR`
/// and an `eXIf` chunk (raw EXIF TIFF block) ONLY when `include_exif == true`.
pub fn inject_png_metadata(
    png: &[u8],
    exif: Option<&ExifData>,
    captured_at: Option<&str>,
    include_exif: bool,
) -> Vec<u8> {
    inject_png_metadata_with_color_space(
        png,
        exif,
        captured_at,
        include_exif,
        ExportColorSpace::Srgb,
    )
}

/// Injects a CRC32-checked PNG `iCCP` chunk with the genuine ICC v2.1 profile for `color_space`
/// right after `IHDR` and an `eXIf` chunk ONLY when `include_exif == true`.
pub fn inject_png_metadata_with_color_space(
    png: &[u8],
    exif: Option<&ExifData>,
    captured_at: Option<&str>,
    include_exif: bool,
    color_space: ExportColorSpace,
) -> Vec<u8> {
    inject_png_metadata_with_iptc(png, exif, captured_at, None, include_exif, color_space)
}

/// Injects PNG `iCCP` right after `IHDR`, plus `eXIf` and standard PNG `tEXt` chunks
/// (`Title`, `Description`, `Author`, `Copyright`) ONLY when `include_exif == true`.
pub fn inject_png_metadata_with_iptc(
    png: &[u8],
    exif: Option<&ExifData>,
    captured_at: Option<&str>,
    iptc: Option<&IptcMetadata>,
    include_exif: bool,
    color_space: ExportColorSpace,
) -> Vec<u8> {
    if !png.starts_with(&PNG_SIG) {
        return png.to_vec();
    }
    let z = zlib_store_compress(&build_icc_profile(color_space));
    let iccp = [icc_png_profile_name(color_space), b"\0\x00", &z].concat();
    let ex = exif_block_opt(exif, captured_at, iptc, include_exif);
    let clean_iptc = include_exif
        .then(|| iptc.map(IptcMetadata::sanitized))
        .flatten();
    let emit = |out: &mut Vec<u8>, ty: [u8; 4], d: &[u8]| {
        out.extend_from_slice(&(d.len() as u32).to_be_bytes());
        let s = out.len();
        out.extend_from_slice(&ty);
        out.extend_from_slice(d);
        out.extend_from_slice(&crc32_ieee(&out[s..]).to_be_bytes());
    };
    let mut out = Vec::with_capacity(png.len() + iccp.len() + 768);
    out.extend_from_slice(&PNG_SIG);
    let mut pos = 8usize;
    while pos + 12 <= png.len() {
        let len = u32::from_be_bytes(png[pos..pos + 4].try_into().unwrap()) as usize;
        let ctype: [u8; 4] = png[pos + 4..pos + 8].try_into().unwrap();
        let end = pos.saturating_add(12).saturating_add(len);
        if end > png.len() {
            out.extend_from_slice(&png[pos..]);
            break;
        }
        if ctype == *b"IHDR" {
            out.extend_from_slice(&png[pos..end]);
            emit(&mut out, *b"iCCP", &iccp);
            if let Some(ref b) = ex {
                emit(&mut out, *b"eXIf", b);
            }
            if let Some(ref meta) = clean_iptc {
                for (key, val) in [
                    ("Title", meta.title.as_deref()),
                    ("Description", meta.caption.as_deref()),
                    ("Author", meta.creator.as_deref()),
                    ("Copyright", meta.copyright.as_deref()),
                ] {
                    if let Some(text) = val {
                        let chunk = [key.as_bytes(), &[0], text.as_bytes()].concat();
                        emit(&mut out, *b"tEXt", &chunk);
                    }
                }
            }
        } else if !matches!(&ctype, b"iCCP" | b"sRGB" | b"eXIf") {
            out.extend_from_slice(&png[pos..end]);
        }
        pos = end;
    }
    out
}
