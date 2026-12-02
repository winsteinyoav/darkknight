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

    Write-Host "==> Building standalone Windows desktop binary (Tauri v2 --no-bundle)..." -ForegroundColor Cyan
    & npx.cmd tauri build --no-bundle
    if ($LASTEXITCODE -ne 0) { throw "Tauri release build failed" }
  }

  $ReleaseDir = Join-Path $RepoRoot "src-tauri\target\release"
  $ExeSource = Join-Path $ReleaseDir "darkknight.exe"
  if (-not (Test-Path $ExeSource)) {
    throw "Expected release binary not found at $ExeSource"
  }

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
