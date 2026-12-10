$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$srcRoot = Join-Path $repoRoot "src-tauri\android-src"
$genMain = Join-Path $repoRoot "src-tauri\gen\android\app\src\main"
$genPkg = Join-Path $genMain "java\com\darkknight\app"

if (-not (Test-Path $genMain)) {
  throw "Generated Android project missing at $genMain — run 'cargo tauri android init' first."
}

New-Item -ItemType Directory -Path $genPkg -Force | Out-Null
Copy-Item -Path (Join-Path $srcRoot "AndroidManifest.xml") -Destination (Join-Path $genMain "AndroidManifest.xml") -Force
Copy-Item -Path (Join-Path $srcRoot "MainActivity.kt") -Destination (Join-Path $genPkg "MainActivity.kt") -Force
Copy-Item -Path (Join-Path $srcRoot "AndroidGalleryBridge.kt") -Destination (Join-Path $genPkg "AndroidGalleryBridge.kt") -Force
Copy-Item -Path (Join-Path $srcRoot "proguard-rules.pro") -Destination (Join-Path $repoRoot "src-tauri\gen\android\app\proguard-rules.pro") -Force

Write-Output "Synced tracked Android native sources into $genMain"
