//! OS-native HEIC / HEIF / `.HIF` decoder (`v0.51.0`).
//!
//! Zero C++ `libheif` FFI build dependency and zero `unsafe`:
//! - Fast pure-Rust ISOBMFF `ispe` box parser for O(1) dimension detection on all platforms.
//! - macOS: built-in `sips` (Apple ImageIO / HW HEVC decoder).
//! - Windows: built-in Windows Imaging Component (WIC) via hidden (`CREATE_NO_WINDOW`) PowerShell.
//! - Linux: `heif-convert` if available on `PATH`.

use std::fs;
use std::path::Path;
use std::process::Command;

use image::{DynamicImage, ImageReader};
use uuid::Uuid;

pub fn is_heif_extension(ext: &str) -> bool {
    matches!(
        ext.trim()
            .trim_start_matches('.')
            .to_ascii_lowercase()
            .as_str(),
        "heic" | "heif" | "hif"
    )
}

pub fn is_heif_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(is_heif_extension)
        .unwrap_or(false)
}

/// Pure-Rust O(1) ISOBMFF `ispe` (Image Spatial Extents) + `irot` (rotation) box scanner for
/// `.heic`/`.heif`/`.hif` headers so catalog import reads upright dimensions without decoding pixels.
pub fn parse_heif_ispe_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    // Verify ISO BMFF `ftyp` header
    if bytes.len() < 16 || &bytes[4..8] != b"ftyp" {
        return None;
    }
    // Scan for `ispe` fullbox: [size:4]["ispe":4][version+flags:4][width:4][height:4]
    // and `irot` box: [size:4 (== 9)]["irot":4][angle_ccw_90_mod_4:1]
    let mut best: Option<(u32, u32)> = None;
    let mut swap_wh = false;
    let mut i = 8usize;
    while i + 5 <= bytes.len() {
        if i + 16 <= bytes.len() && &bytes[i..i + 4] == b"ispe" {
            let w = u32::from_be_bytes([bytes[i + 8], bytes[i + 9], bytes[i + 10], bytes[i + 11]]);
            let h =
                u32::from_be_bytes([bytes[i + 12], bytes[i + 13], bytes[i + 14], bytes[i + 15]]);
            if (16..=65_536).contains(&w) && (16..=65_536).contains(&h) {
                let area = (w as u64) * (h as u64);
                let prev_area = best.map(|(pw, ph)| (pw as u64) * (ph as u64)).unwrap_or(0);
                if area > prev_area {
                    best = Some((w, h));
                }
            }
            i += 16;
            continue;
        }
        if i >= 4 && &bytes[i..i + 4] == b"irot" {
            let box_size =
                u32::from_be_bytes([bytes[i - 4], bytes[i - 3], bytes[i - 2], bytes[i - 1]]);
            if box_size == 9 {
                let angle = bytes[i + 4] & 0x03;
                if angle == 1 || angle == 3 {
                    swap_wh = true;
                }
            }
            i += 5;
            continue;
        }
        i += 1;
    }
    best.map(|(w, h)| if swap_wh { (h, w) } else { (w, h) })
}

pub fn read_heif_dimensions(path: &Path) -> Result<(u32, u32), String> {
    let mut buf = vec![0u8; 256 * 1024];
    let mut file = fs::File::open(path)
        .map_err(|e| format!("Failed to open HEIF '{}': {}", path.display(), e))?;
    use std::io::Read as _;
    let n = file
        .read(&mut buf)
        .map_err(|e| format!("Failed to read HEIF header '{}': {}", path.display(), e))?;
    if let Some(dims) = parse_heif_ispe_dimensions(&buf[..n]) {
        return Ok(dims);
    }
    // Fallback to native decode if `ispe` lives beyond first 256 KB
    let img = decode_heif_native(path)?;
    Ok((img.width(), img.height()))
}

pub fn decode_heif_native(path: &Path) -> Result<DynamicImage, String> {
    let tmp_png = std::env::temp_dir().join(format!("dk_heif_{}.png", Uuid::new_v4()));
    let res = transcode_heif_to_png(path, &tmp_png);
    let decoded = match res {
        Ok(()) => ImageReader::open(&tmp_png)
            .map_err(|e| format!("Failed to open decoded HEIF PNG: {}", e))?
            .with_guessed_format()
            .map_err(|e| format!("Failed to detect decoded HEIF PNG format: {}", e))?
            .decode()
            .map_err(|e| format!("Failed to decode HEIF pixels: {}", e)),
        Err(err) => Err(err),
    };
    let _ = fs::remove_file(&tmp_png);
    decoded
}

#[cfg(target_os = "macos")]
fn transcode_heif_to_png(src: &Path, dst_png: &Path) -> Result<(), String> {
    let status = Command::new("sips")
        .args(["-s", "format", "png"])
        .arg(src)
        .arg("--out")
        .arg(dst_png)
        .output()
        .map_err(|e| format!("macOS ImageIO (sips) failed to launch: {}", e))?;
    if !status.status.success() {
        return Err(format!(
            "macOS ImageIO failed to decode '{}': {}",
            src.display(),
            String::from_utf8_lossy(&status.stderr).trim()
        ));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn transcode_heif_to_png(src: &Path, dst_png: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    // Uses Windows built-in PresentationCore / WIC BitmapDecoder (hardware HEVC when installed).
    // Paths are passed via environment variables so `-Command` never fails to bind `param(...)`
    // and special characters/spaces in file paths require zero shell escaping.
    let script = r#"
$ErrorActionPreference = 'Stop'
$Src = $env:DK_HEIF_SRC
$Dst = $env:DK_HEIF_DST
if ([string]::IsNullOrWhiteSpace($Src) -or [string]::IsNullOrWhiteSpace($Dst)) {
  throw 'Missing DK_HEIF_SRC or DK_HEIF_DST'
}
Add-Type -AssemblyName PresentationCore
$stream = [System.IO.File]::OpenRead($Src)
try {
  $decoder = [System.Windows.Media.Imaging.BitmapDecoder]::Create(
    $stream,
    [System.Windows.Media.Imaging.BitmapCreateOptions]::PreservePixelFormat,
    [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad
  )
  $encoder = New-Object System.Windows.Media.Imaging.PngBitmapEncoder
  $encoder.Frames.Add($decoder.Frames[0])
  $out = [System.IO.File]::Create($Dst)
  try { $encoder.Save($out) } finally { $out.Dispose() }
} finally {
  $stream.Dispose()
}
"#;
    let output = Command::new("powershell.exe")
        .creation_flags(CREATE_NO_WINDOW)
        .env("DK_HEIF_SRC", src)
        .env("DK_HEIF_DST", dst_png)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ])
        .output()
        .map_err(|e| format!("Windows WIC HEIF decoder failed to launch: {}", e))?;

    if !output.status.success() {
        return Err(format!(
            "Windows WIC could not decode HEIF '{}' (ensure Microsoft HEIF Image Extensions are installed): {}",
            src.display(),
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn transcode_heif_to_png(src: &Path, dst_png: &Path) -> Result<(), String> {
    let output = Command::new("heif-convert")
        .arg(src)
        .arg(dst_png)
        .output()
        .map_err(|e| {
            format!(
                "HEIF decode on Linux requires 'heif-convert' (libheif-examples): {}",
                e
            )
        })?;
    if !output.status.success() {
        return Err(format!(
            "heif-convert failed for '{}': {}",
            src.display(),
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(())
}
