use std::fs;
use std::path::{Path, PathBuf};

use crate::imaging::write_bytes_atomically;
use crate::models::{
    CameraProfile, ColorLabel, EditSettings, IptcMetadata, PhotoRecord, XmpSidecarResult,
};

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedXmpSidecar {
    pub rating: Option<u8>,
    pub color_label: Option<ColorLabel>,
    pub has_keywords_section: bool,
    pub keywords: Vec<String>,
    pub edits: Option<EditSettings>,
    pub iptc: Option<IptcMetadata>,
}

/// Computes the standard `<source_stem>.xmp` sidecar path beside a photo without ever
/// colliding with the original source file.
pub fn sidecar_path_for_photo(file_path: &str) -> PathBuf {
    let source = Path::new(file_path);
    let candidate = source.with_extension("xmp");
    if candidate.to_string_lossy().eq_ignore_ascii_case(file_path) {
        PathBuf::from(format!("{}.xmp", file_path))
    } else {
        candidate
    }
}

/// Escapes special XML characters for safe attribute and element text serialization.
pub fn escape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
    out
}

/// Unescapes standard XML entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`, and numeric refs).
pub fn unescape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp_idx) = rest.find('&') {
        out.push_str(&rest[..amp_idx]);
        let after_amp = &rest[amp_idx + 1..];
        if let Some(semi_idx) = after_amp.find(';') {
            let entity = &after_amp[..semi_idx];
            match entity {
                "amp" => out.push('&'),
                "lt" => out.push('<'),
                "gt" => out.push('>'),
                "quot" => out.push('"'),
                "apos" => out.push('\''),
                _ if entity.starts_with('#') => {
                    let parsed = entity
                        .strip_prefix("#x")
                        .or_else(|| entity.strip_prefix("#X"))
                        .and_then(|hex| u32::from_str_radix(hex, 16).ok())
                        .or_else(|| entity[1..].parse::<u32>().ok())
                        .and_then(char::from_u32);
                    match parsed {
                        Some(ch) => out.push(ch),
                        None => out.push_str(&format!("&{};", entity)),
                    }
                }
                _ => out.push_str(&format!("&{};", entity)),
            }
            rest = &after_amp[semi_idx + 1..];
        } else {
            out.push('&');
            rest = after_amp;
        }
    }
    out.push_str(rest);
    out
}

/// Serializes a `PhotoRecord` into a standards-aligned Adobe-compatible RDF/XMP XML packet
/// containing `xmp:Rating`, `xmp:Label`, `dc:subject` keywords, `crs:*` Basic tags, and
/// lossless `dk:EditSettingsJson`.
pub fn serialize_xmp_sidecar(photo: &PhotoRecord) -> Result<String, String> {
    let c = photo.edits.clamped();
    let edits_json = serde_json::to_string(&c)
        .map_err(|e| format!("Failed to serialize EditSettings for XMP: {}", e))?;

    let crs_attrs = [
        ("crs:Contrast2012", c.contrast),
        ("crs:Highlights2012", c.highlights),
        ("crs:Shadows2012", c.shadows),
        ("crs:Whites2012", c.whites),
        ("crs:Blacks2012", c.blacks),
        ("crs:Temperature", c.temperature),
        ("crs:Tint", c.tint),
        ("crs:Vibrance", c.vibrance),
        ("crs:Saturation", c.saturation),
        ("crs:Clarity2012", c.clarity),
        ("crs:Dehaze", c.dehaze),
        ("crs:PostCropVignetteAmount", c.vignette),
        ("crs:Sharpness", c.sharpness),
        ("crs:GrainAmount", c.grain_amount),
        ("crs:LensManualDistortionAmount", c.lens_distortion),
        ("crs:DefringePurpleAmount", c.lens_defringe),
        ("crs:VignetteAmount", c.lens_vignette),
    ];

    let mut crs_block = String::with_capacity(512);
    for (k, v) in crs_attrs {
        crs_block.push_str(&format!("\n      {}=\"{:.2}\"", k, v));
    }

    let mut subjects = String::new();
    for kw in &photo.keywords {
        let trimmed = kw.trim();
        if !trimmed.is_empty() {
            subjects.push_str(&format!(
                "          <rdf:li>{}</rdf:li>\n",
                escape_xml(trimmed)
            ));
        }
    }

    let mut dc_iptc_block = String::new();
    if let Some(ref raw_iptc) = photo.iptc {
        let iptc = raw_iptc.sanitized();
        let push_alt = |buf: &mut String, tag: &str, val: Option<&str>| {
            if let Some(v) = val {
                buf.push_str(&format!(
                    "      <{tag}>\n        <rdf:Alt>\n          <rdf:li xml:lang=\"x-default\">{}</rdf:li>\n        </rdf:Alt>\n      </{tag}>\n",
                    escape_xml(v)
                ));
            }
        };
        push_alt(&mut dc_iptc_block, "dc:title", iptc.title.as_deref());
        push_alt(
            &mut dc_iptc_block,
            "dc:description",
            iptc.caption.as_deref(),
        );
        if let Some(creator) = iptc.creator.as_deref() {
            dc_iptc_block.push_str(&format!(
                "      <dc:creator>\n        <rdf:Seq>\n          <rdf:li>{}</rdf:li>\n        </rdf:Seq>\n      </dc:creator>\n",
                escape_xml(creator)
            ));
        }
        push_alt(&mut dc_iptc_block, "dc:rights", iptc.copyright.as_deref());
    }

    Ok(format!(
        "<?xpacket begin=\"\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n\
         <x:xmpmeta xmlns:x=\"adobe:ns:meta/\" x:xmptk=\"DarkKnight Studio\">\n\
         \x20\x20<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
         \x20\x20\x20\x20<rdf:Description rdf:about=\"\"\n\
         \x20\x20\x20\x20\x20\x20xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\"\n\
         \x20\x20\x20\x20\x20\x20xmlns:dc=\"http://purl.org/dc/elements/1.1/\"\n\
         \x20\x20\x20\x20\x20\x20xmlns:crs=\"http://ns.adobe.com/camera-raw-settings/1.0/\"\n\
         \x20\x20\x20\x20\x20\x20xmlns:dk=\"http://darkknight.app/ns/1.0/\"\n\
         \x20\x20\x20\x20\x20\x20xmp:Rating=\"{rating}\"\n\
         \x20\x20\x20\x20\x20\x20xmp:Label=\"{label}\"\n\
         \x20\x20\x20\x20\x20\x20crs:Version=\"15.0\"\n\
         \x20\x20\x20\x20\x20\x20crs:CameraProfile=\"{profile}\"\n\
         \x20\x20\x20\x20\x20\x20crs:Exposure2012=\"{exp:.4}\"{crs}>\n\
         {dc_iptc}\
         \x20\x20\x20\x20\x20\x20<dc:subject>\n\
         \x20\x20\x20\x20\x20\x20\x20\x20<rdf:Bag>\n\
         {subjects}\
         \x20\x20\x20\x20\x20\x20\x20\x20</rdf:Bag>\n\
         \x20\x20\x20\x20\x20\x20</dc:subject>\n\
         \x20\x20\x20\x20\x20\x20<dk:EditSettingsJson>{json}</dk:EditSettingsJson>\n\
         \x20\x20\x20\x20</rdf:Description>\n\
         \x20\x20</rdf:RDF>\n\
         </x:xmpmeta>\n\
         <?xpacket end=\"w\"?>\n",
        rating = photo.rating.min(5),
        label = escape_xml(photo.color_label.as_str()),
        profile = escape_xml(c.camera_profile.as_xmp_name()),
        exp = c.exposure,
        crs = crs_block,
        dc_iptc = dc_iptc_block,
        subjects = subjects,
        json = escape_xml(&edits_json),
    ))
}

/// Parses an XMP sidecar XML packet into rating, color label, keywords, and `EditSettings`
/// (preferring lossless `dk:EditSettingsJson` with fallback to standard `crs:*` tags).
pub fn parse_xmp_sidecar(xml: &str) -> Result<ParsedXmpSidecar, String> {
    let trimmed = xml.trim();
    if trimmed.is_empty()
        || (!trimmed.contains("<rdf:Description")
            && !trimmed.contains("<x:xmpmeta")
            && !trimmed.contains("<rdf:RDF"))
    {
        return Err("Invalid XMP sidecar XML: missing RDF/XMP root elements".to_string());
    }

    let rating = extract_tag_or_attr(trimmed, "xmp:Rating")
        .and_then(|v| v.trim().parse::<i32>().ok())
        .map(|r| r.clamp(0, 5) as u8);

    let color_label = extract_tag_or_attr(trimmed, "xmp:Label").map(|v| {
        let normalized = v.trim().to_ascii_lowercase();
        ColorLabel::from_db_str(&normalized)
    });

    let (has_keywords_section, keywords) = extract_dc_subject_keywords(trimmed);
    let parsed_iptc = IptcMetadata {
        title: extract_dc_text(trimmed, "dc:title"),
        caption: extract_dc_text(trimmed, "dc:description"),
        creator: extract_dc_text(trimmed, "dc:creator"),
        copyright: extract_dc_text(trimmed, "dc:rights"),
    }
    .sanitized();
    let iptc = (!parsed_iptc.is_empty()).then_some(parsed_iptc);

    let edits = if let Some(raw_json) = extract_tag_or_attr(trimmed, "dk:EditSettingsJson") {
        let parsed: EditSettings = serde_json::from_str(raw_json.trim())
            .map_err(|e| format!("Failed to parse dk:EditSettingsJson in XMP: {}", e))?;
        Some(parsed.clamped())
    } else {
        parse_crs_fallback_edits(trimmed)
    };

    Ok(ParsedXmpSidecar {
        rating,
        color_label,
        has_keywords_section,
        keywords,
        edits,
        iptc,
    })
}

/// Generates and atomically writes `<stem>.xmp` beside the photo without ever touching the source image.
pub fn export_xmp_sidecar(photo: &PhotoRecord) -> Result<XmpSidecarResult, String> {
    let xmp_path = sidecar_path_for_photo(&photo.file_path);
    let xml = serialize_xmp_sidecar(photo)?;
    write_bytes_atomically(&xmp_path, xml.as_bytes())?;
    Ok(XmpSidecarResult {
        photo_id: photo.id.clone(),
        xmp_path: xmp_path.to_string_lossy().to_string(),
        xml,
    })
}

/// Reads and parses XMP sidecar data either from the supplied `xmp_xml` string or from `<stem>.xmp` on disk.
pub fn read_and_parse_xmp_sidecar(
    photo: &PhotoRecord,
    xmp_xml: Option<&str>,
) -> Result<ParsedXmpSidecar, String> {
    let xml_content = match xmp_xml.map(str::trim).filter(|s| !s.is_empty()) {
        Some(inline_xml) => inline_xml.to_string(),
        None => {
            let xmp_path = sidecar_path_for_photo(&photo.file_path);
            fs::read_to_string(&xmp_path).map_err(|e| {
                format!("Failed to read XMP sidecar '{}': {}", xmp_path.display(), e)
            })?
        }
    };
    parse_xmp_sidecar(&xml_content)
}

fn extract_tag_or_attr(xml: &str, name: &str) -> Option<String> {
    extract_element_raw(xml, name)
        .map(|s| unescape_xml(&s))
        .or_else(|| extract_attribute_value(xml, name))
}

fn extract_element_raw(xml: &str, tag: &str) -> Option<String> {
    let open_prefix = format!("<{}", tag);
    let mut search_from = 0usize;
    while let Some(rel) = xml[search_from..].find(&open_prefix) {
        let start = search_from + rel;
        let after_name = start + open_prefix.len();
        let next_ch = xml[after_name..].chars().next()?;
        if next_ch != '>' && !next_ch.is_whitespace() && next_ch != '/' {
            search_from = after_name;
            continue;
        }
        let open_end = xml[after_name..].find('>')? + after_name;
        if xml[..open_end].ends_with('/') {
            return Some(String::new());
        }
        let content_start = open_end + 1;
        let close_tag = format!("</{}>", tag);
        let content_end = xml[content_start..].find(&close_tag)? + content_start;
        return Some(xml[content_start..content_end].to_string());
    }
    None
}

fn extract_attribute_value(xml: &str, attr_name: &str) -> Option<String> {
    let mut search_from = 0usize;
    while let Some(rel) = xml[search_from..].find(attr_name) {
        let start = search_from + rel;
        let prev_ok = start == 0
            || xml[..start]
                .chars()
                .next_back()
                .is_some_and(|c| c.is_whitespace());
        let after = &xml[start + attr_name.len()..];
        let after_ws = after.trim_start();
        if prev_ok && after_ws.starts_with('=') {
            let val_part = after_ws[1..].trim_start();
            let quote = val_part.chars().next()?;
            if quote == '"' || quote == '\'' {
                let rest = &val_part[1..];
                let end = rest.find(quote)?;
                return Some(unescape_xml(&rest[..end]));
            }
        }
        search_from = start + attr_name.len();
    }
    None
}

fn extract_dc_text(xml: &str, tag: &str) -> Option<String> {
    if let Some(inner) = extract_element_raw(xml, tag) {
        if let Some(open_idx) = inner.find("<rdf:li") {
            let after_open = &inner[open_idx + "<rdf:li".len()..];
            if let Some(gt_idx) = after_open.find('>') {
                if !after_open[..gt_idx].trim_end().ends_with('/') {
                    let rest = &after_open[gt_idx + 1..];
                    if let Some(close_idx) = rest.find("</rdf:li>") {
                        let val = unescape_xml(&rest[..close_idx]);
                        let t = val.trim();
                        if !t.is_empty() {
                            return Some(t.to_string());
                        }
                    }
                }
            }
        }
        let plain = unescape_xml(&inner);
        let trimmed = plain.trim();
        if !trimmed.is_empty() && !trimmed.starts_with('<') {
            return Some(trimmed.to_string());
        }
    }
    extract_attribute_value(xml, tag).and_then(|v| {
        let t = v.trim();
        (!t.is_empty()).then(|| t.to_string())
    })
}

fn extract_dc_subject_keywords(xml: &str) -> (bool, Vec<String>) {
    let Some(subject_inner) = extract_element_raw(xml, "dc:subject") else {
        return (false, Vec::new());
    };
    let mut keywords = Vec::new();
    let mut cursor = subject_inner.as_str();
    while let Some(open_idx) = cursor.find("<rdf:li") {
        let after_open = &cursor[open_idx + "<rdf:li".len()..];
        let Some(gt_idx) = after_open.find('>') else {
            break;
        };
        let is_self_closing = after_open[..gt_idx].trim_end().ends_with('/');
        let content_and_rest = &after_open[gt_idx + 1..];
        if is_self_closing {
            cursor = content_and_rest;
            continue;
        }
        let Some(close_idx) = content_and_rest.find("</rdf:li>") else {
            break;
        };
        let val = unescape_xml(&content_and_rest[..close_idx]);
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            keywords.push(trimmed.to_string());
        }
        cursor = &content_and_rest[close_idx + "</rdf:li>".len()..];
    }
    (true, keywords)
}

fn parse_crs_fallback_edits(xml: &str) -> Option<EditSettings> {
    type CrsFieldSetter = fn(&mut EditSettings, f64);
    let mut edits = EditSettings::default();
    let mut found_any = false;
    let fields: [(&str, CrsFieldSetter); 18] = [
        ("crs:Exposure2012", |e, v| e.exposure = v),
        ("crs:Contrast2012", |e, v| e.contrast = v),
        ("crs:Highlights2012", |e, v| e.highlights = v),
        ("crs:Shadows2012", |e, v| e.shadows = v),
        ("crs:Whites2012", |e, v| e.whites = v),
        ("crs:Blacks2012", |e, v| e.blacks = v),
        ("crs:Temperature", |e, v| e.temperature = v),
        ("crs:Tint", |e, v| e.tint = v),
        ("crs:Vibrance", |e, v| e.vibrance = v),
        ("crs:Saturation", |e, v| e.saturation = v),
        ("crs:Clarity2012", |e, v| e.clarity = v),
        ("crs:Dehaze", |e, v| e.dehaze = v),
        ("crs:PostCropVignetteAmount", |e, v| e.vignette = v),
        ("crs:Sharpness", |e, v| e.sharpness = v),
        ("crs:GrainAmount", |e, v| e.grain_amount = v),
        ("crs:LensManualDistortionAmount", |e, v| {
            e.lens_distortion = v
        }),
        ("crs:DefringePurpleAmount", |e, v| e.lens_defringe = v),
        ("crs:VignetteAmount", |e, v| e.lens_vignette = v),
    ];

    for (tag, setter) in fields {
        if let Some(v) = extract_tag_or_attr(xml, tag).and_then(|s| s.trim().parse::<f64>().ok()) {
            setter(&mut edits, v);
            found_any = true;
        }
    }

    if let Some(profile) =
        extract_tag_or_attr(xml, "crs:CameraProfile").and_then(|s| CameraProfile::from_xmp_str(&s))
    {
        edits.camera_profile = profile;
        found_any = true;
    }

    found_any.then(|| edits.clamped())
}
