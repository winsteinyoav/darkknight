param(
  [string]$Version = "",
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $RepoRoot

try {
  if ([string]::IsNullOrWhiteSpace($Version)) {
    $pkg = Get-Content (Join-Path $RepoRoot "package.json") -Raw | ConvertFrom-Json
    $Version = "v$($pkg.version)"
  }

  if (-not $SkipBuild) {
    Write-Host "==> Building production frontend (Vite)..." -ForegroundColor Cyan
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw "Frontend build failed" }

    Write-Host "==> Building standalone Windows desktop binary (Cargo release + embedded Tauri v2 custom-protocol frontend)..." -ForegroundColor Cyan
    $UserProfile = $env:USERPROFILE
    $CargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } elseif ($UserProfile) { Join-Path $UserProfile ".cargo" } else { "" }
    $RustupHome = if ($env:RUSTUP_HOME) { $env:RUSTUP_HOME } elseif ($UserProfile) { Join-Path $UserProfile ".rustup" } else { "" }
    $RemapFlags = [System.Collections.Generic.List[string]]::new()
    $RemapFlags.Add("--remap-path-prefix=$RepoRoot=/darkknight")
    if ($CargoHome) { $RemapFlags.Add("--remap-path-prefix=$CargoHome=/cargo") }
    if ($RustupHome) { $RemapFlags.Add("--remap-path-prefix=$RustupHome=/rustup") }
    if ($UserProfile) { $RemapFlags.Add("--remap-path-prefix=$UserProfile=/user") }
    $env:CARGO_ENCODED_RUSTFLAGS = ($RemapFlags -join ([char]0x1f))
    try {
      & cargo build --release --manifest-path (Join-Path $RepoRoot "src-tauri\Cargo.toml") --features custom-protocol
      if ($LASTEXITCODE -ne 0) { throw "Cargo release build failed" }
    } finally {
      Remove-Item Env:CARGO_ENCODED_RUSTFLAGS -ErrorAction SilentlyContinue
    }
  }

  $ReleaseDir = Join-Path $RepoRoot "src-tauri\target\release"
  $ExeSource = Join-Path $ReleaseDir "darkknight.exe"
  if (-not (Test-Path $ExeSource)) {
    throw "Expected release binary not found at $ExeSource"
  }
  $ExeSizeMb = [Math]::Round((Get-Item $ExeSource).Length / 1MB, 2)
  if ($ExeSizeMb -lt 2.0) {
    throw "Unexpectedly small release binary ($ExeSizeMb MB) — verify frontend dist/ embedding"
  }

  # Verify PE32+ GUI subsystem (zero CMD console window) and embedded dist/ frontend (not devUrl)
  $ExeBytes = [System.IO.File]::ReadAllBytes($ExeSource)
  $PeOffset = [System.BitConverter]::ToUInt32($ExeBytes, 0x3C)
  $Subsystem = [System.BitConverter]::ToUInt16($ExeBytes, $PeOffset + 24 + 68)
  if ($Subsystem -ne 2) {
    throw "Expected Windows GUI subsystem (2) for zero-CMD launch, got $Subsystem"
  }
  $AsciiProbe = [System.Text.Encoding]::ASCII.GetString($ExeBytes)
  if (-not ($AsciiProbe.Contains("assets/index-"))) {
    throw "Embedded Vite dist/ frontend not found inside DarkKnight.exe (check custom-protocol feature)"
  }
  Write-Host "==> Verified DarkKnight.exe: Windows GUI subsystem (no CMD) + embedded dist/ ($ExeSizeMb MB)" -ForegroundColor Green

  $OutRoot = Join-Path $RepoRoot "release-dist"
  $StageDir = Join-Path $OutRoot "DarkKnight"
  if (Test-Path $StageDir) { Remove-Item -Recurse -Force $StageDir }
  New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

  Copy-Item $ExeSource (Join-Path $StageDir "DarkKnight.exe")

  # Copy WebView2Loader.dll only if dynamically emitted next to the exe
  $WebView2Dll = Join-Path $ReleaseDir "WebView2Loader.dll"
  if (Test-Path $WebView2Dll) {
    Copy-Item $WebView2Dll (Join-Path $StageDir "WebView2Loader.dll")
  }

  $ReadmeText = @"
DarkKnight $Version — Portable Windows Desktop Edition
======================================================

How to run (no installer needed):
1. Extract this entire "DarkKnight" folder anywhere on your PC.
2. Double-click DarkKnight.exe to launch the desktop app.

Notes:
- No console window or browser is opened.
- Your catalog & cache are stored safely under %LOCALAPPDATA%\com.darkknight.app.
- Your original RAW/JPEG photos are never modified (100% non-destructive).
- Requires Windows 10/11 (Microsoft Edge WebView2 Runtime is built into Windows 11
  and modern Windows 10 installations).
"@
  Set-Content -Path (Join-Path $StageDir "README.txt") -Value $ReadmeText -Encoding UTF8

  $ZipName = "DarkKnight-$Version-windows-x64-portable.zip"
  $ZipPath = Join-Path $OutRoot $ZipName
  if (Test-Path $ZipPath) { Remove-Item -Force $ZipPath }
  Compress-Archive -Path $StageDir -DestinationPath $ZipPath -CompressionLevel Optimal

  $Hash = (Get-FileHash -Path $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
  $SumsPath = Join-Path $OutRoot "SHA256SUMS.txt"
  Set-Content -Path $SumsPath -Value "$Hash  $ZipName" -Encoding ASCII

  $SizeMb = [Math]::Round((Get-Item $ZipPath).Length / 1MB, 2)
  Write-Host "Portable bundle ready: $ZipPath ($SizeMb MB, SHA256=$Hash)" -ForegroundColor Green
} finally {
  Pop-Location
}
