//! OS-native HEIC / HEIF / `.HIF` decoder (`v0.51.0` / accelerated `v0.59.0`).
//!
//! Zero C++ `libheif` FFI build dependency and zero `unsafe`:
//! - Fast pure-Rust ISOBMFF `ispe` + `irot` box parser for O(1) upright dimension detection.
//! - macOS: built-in `sips` (Apple ImageIO / HW HEVC decoder), with `-Z` fast thumbnail decode.
//! - Windows: pool of persistent hidden (`CREATE_NO_WINDOW`) PowerShell WIC workers writing
//!   uncompressed BMP (eliminating per-photo PowerShell + .NET cold starts and 12MP PNG deflate).
//! - Linux: `heif-convert` if available on `PATH`.

use std::fs;
use std::path::Path;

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
    decode_heif_with_max_edge(path, 0)
}

/// Fast downscaled HEIF decoder for thumbnails, previews, and perceptual-hash analysis.
pub fn decode_heif_thumbnail_native(path: &Path, max_edge: u32) -> Result<DynamicImage, String> {
    decode_heif_with_max_edge(path, max_edge.max(64))
}

fn decode_heif_with_max_edge(path: &Path, max_edge: u32) -> Result<DynamicImage, String> {
    #[cfg(target_os = "windows")]
    let ext = "bmp";
    #[cfg(not(target_os = "windows"))]
    let ext = "png";

    let tmp_out = std::env::temp_dir().join(format!("dk_heif_{}.{}", Uuid::new_v4(), ext));
    let res = transcode_heif_native(path, &tmp_out, max_edge);
    let decoded = match res {
        Ok(()) => ImageReader::open(&tmp_out)
            .map_err(|e| format!("Failed to open decoded HEIF temp file: {}", e))?
            .with_guessed_format()
            .map_err(|e| format!("Failed to detect decoded HEIF temp format: {}", e))?
            .decode()
            .map_err(|e| format!("Failed to decode HEIF pixels: {}", e)),
        Err(err) => Err(err),
    };
    let _ = fs::remove_file(&tmp_out);
    decoded
}

#[cfg(target_os = "macos")]
fn transcode_heif_native(src: &Path, dst_png: &Path, max_edge: u32) -> Result<(), String> {
    use std::process::Command;
    let mut cmd = Command::new("sips");
    if max_edge > 0 {
        cmd.args(["-Z", &max_edge.to_string()]);
    }
    let status = cmd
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
mod win_wic_pool {
    use std::io::{BufRead, BufReader, BufWriter, Write};
    use std::os::windows::process::CommandExt;
    use std::path::Path;
    use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Mutex, OnceLock};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const POOL_SIZE: usize = 3;

    struct WicWorker {
        child: Child,
        stdin: BufWriter<ChildStdin>,
        stdout: BufReader<ChildStdout>,
    }

    impl Drop for WicWorker {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    impl WicWorker {
        fn spawn() -> Result<Self, String> {
            // Persistent hidden PowerShell WIC worker: loads PresentationCore ONCE, loops on
            // tab-delimited `<max_edge>\t<src>\t<dst>` commands, writes uncompressed BMP, and
            // exits automatically when parent stdin closes (zero zombie processes).
            let script = r#"
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName PresentationCore
[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line -eq 'EXIT') { break }
  $parts = $line -split "`t", 3
  if ($parts.Length -lt 3) {
    [Console]::Out.WriteLine('ERR:Invalid command')
    [Console]::Out.Flush()
    continue
  }
  $maxEdge = [int]$parts[0]
  $src = $parts[1]
  $dst = $parts[2]
  try {
    $stream = [System.IO.File]::OpenRead($src)
    try {
      $decoder = [System.Windows.Media.Imaging.BitmapDecoder]::Create(
        $stream,
        [System.Windows.Media.Imaging.BitmapCreateOptions]::PreservePixelFormat,
        [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad
      )
      $frame = $decoder.Frames[0]
      $source = $frame
      if ($maxEdge -gt 0) {
        $longest = [Math]::Max($frame.PixelWidth, $frame.PixelHeight)
        if ($longest -gt $maxEdge) {
          $scale = [double]$maxEdge / [double]$longest
          $xform = New-Object System.Windows.Media.ScaleTransform($scale, $scale)
          $source = New-Object System.Windows.Media.Imaging.TransformedBitmap($frame, $xform)
        }
      }
      $encoder = New-Object System.Windows.Media.Imaging.BmpBitmapEncoder
      $encoder.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($source))
      $out = [System.IO.File]::Create($dst)
      try { $encoder.Save($out) } finally { $out.Dispose() }
    } finally {
      $stream.Dispose()
    }
    [Console]::Out.WriteLine('OK')
    [Console]::Out.Flush()
  } catch {
    $msg = ($_.Exception.Message -replace '[\r\n]+', ' ')
    [Console]::Out.WriteLine('ERR:' + $msg)
    [Console]::Out.Flush()
  }
}
"#;
            let mut child = Command::new("powershell.exe")
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-Command",
                    script,
                ])
                .spawn()
                .map_err(|e| format!("Windows WIC HEIF worker failed to launch: {}", e))?;

            let stdin = child
                .stdin
                .take()
                .ok_or_else(|| "Windows WIC worker stdin unavailable".to_string())?;
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| "Windows WIC worker stdout unavailable".to_string())?;

            let mut worker = Self {
                child,
                stdin: BufWriter::new(stdin),
                stdout: BufReader::new(stdout),
            };
            let mut ready = String::new();
            worker
                .stdout
                .read_line(&mut ready)
                .map_err(|e| format!("Windows WIC worker handshake failed: {}", e))?;
            if ready.trim() != "READY" {
                return Err(format!(
                    "Windows WIC worker unexpected handshake: '{}'",
                    ready.trim()
                ));
            }
            Ok(worker)
        }

        fn transcode(&mut self, src: &Path, dst_bmp: &Path, max_edge: u32) -> Result<(), String> {
            let src_s = src.to_string_lossy();
            let dst_s = dst_bmp.to_string_lossy();
            if src_s.contains('\t') || src_s.contains('\n') || src_s.contains('\r') {
                return Err("Unsupported control character in HEIF path".to_string());
            }
            writeln!(self.stdin, "{}\t{}\t{}", max_edge, src_s, dst_s)
                .and_then(|()| self.stdin.flush())
                .map_err(|e| format!("WIC worker write failed: {}", e))?;

            let mut reply = String::new();
            let n = self
                .stdout
                .read_line(&mut reply)
                .map_err(|e| format!("WIC worker read failed: {}", e))?;
            if n == 0 {
                return Err("WIC worker terminated unexpectedly".to_string());
            }
            let trimmed = reply.trim();
            if trimmed == "OK" {
                Ok(())
            } else if let Some(err) = trimmed.strip_prefix("ERR:") {
                Err(format!(
                    "Windows WIC could not decode HEIF '{}' (ensure Microsoft HEIF Image Extensions are installed): {}",
                    src.display(),
                    err
                ))
            } else {
                Err(format!("Windows WIC unexpected reply: '{}'", trimmed))
            }
        }
    }

    fn worker_pool() -> &'static Vec<Mutex<Option<WicWorker>>> {
        static POOL: OnceLock<Vec<Mutex<Option<WicWorker>>>> = OnceLock::new();
        POOL.get_or_init(|| (0..POOL_SIZE).map(|_| Mutex::new(None)).collect())
    }

    static NEXT_SLOT: AtomicUsize = AtomicUsize::new(0);

    pub(super) fn transcode_via_pool(
        src: &Path,
        dst_bmp: &Path,
        max_edge: u32,
    ) -> Result<(), String> {
        let pool = worker_pool();
        let slot_idx = NEXT_SLOT.fetch_add(1, Ordering::Relaxed) % pool.len();
        let mut guard = pool[slot_idx]
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        for attempt in 0..2 {
            if guard.is_none() {
                *guard = Some(WicWorker::spawn()?);
            }
            if let Some(worker) = guard.as_mut() {
                match worker.transcode(src, dst_bmp, max_edge) {
                    Ok(()) => return Ok(()),
                    Err(e) if attempt == 0 && e.starts_with("WIC worker") => {
                        // Broken pipe / crashed worker: respawn once and retry.
                        *guard = None;
                        continue;
                    }
                    Err(e) => return Err(e),
                }
            }
        }
        Err(format!("Windows WIC worker failed for '{}'", src.display()))
    }
}

#[cfg(target_os = "windows")]
fn transcode_heif_native(src: &Path, dst_bmp: &Path, max_edge: u32) -> Result<(), String> {
    win_wic_pool::transcode_via_pool(src, dst_bmp, max_edge)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn transcode_heif_native(src: &Path, dst_png: &Path, _max_edge: u32) -> Result<(), String> {
    use std::process::Command;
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
