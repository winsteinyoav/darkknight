param(
  [ValidateSet("x86_64", "arm64")]
  [string]$Arch = "x86_64",
  [ValidateSet("debug", "release")]
  [string]$Profile = "debug",
  [switch]$SkipFrontend,
  [switch]$BundleLocalOAuth,
  [string]$OAuthJsonPath = ""
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { "$env:LOCALAPPDATA\Android\Sdk" }
$ndk = if ($env:ANDROID_NDK_HOME) { $env:ANDROID_NDK_HOME } else { "$sdk\ndk\27.2.12479018" }
$env:ANDROID_HOME = $sdk
$env:ANDROID_SDK_ROOT = $sdk
$env:NDK_HOME = $ndk
$env:ANDROID_NDK_HOME = $ndk
$env:PATH = "$sdk\platform-tools;$sdk\emulator;$sdk\cmdline-tools\latest\bin;$env:PATH"

$abiMap = @{
  "x86_64" = @{ Triple = "x86_64-linux-android"; Abi = "x86_64"; TauriTarget = "x86_64"; GradleArch = "X86_64"; LinkerPrefix = "x86_64-linux-android24-clang.cmd"; Ar = "llvm-ar.exe" }
  "arm64"  = @{ Triple = "aarch64-linux-android"; Abi = "arm64-v8a"; TauriTarget = "aarch64"; GradleArch = "Arm64"; LinkerPrefix = "aarch64-linux-android24-clang.cmd"; Ar = "llvm-ar.exe" }
}
$cfg = $abiMap[$Arch]
$profileCap = if ($Profile -eq "release") { "Release" } else { "Debug" }

Push-Location $repoRoot
try {
  if (-not $SkipFrontend) {
    Write-Output "=== 1/4 Building Frontend (tsc && vite build) ==="
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }

  Write-Output "=== 2/4 Syncing Tracked Android Native Sources ==="
  $syncArgs = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "$repoRoot\scripts\sync-android-gen.ps1")
  if ($BundleLocalOAuth) { $syncArgs += "-BundleLocalOAuth" }
  if ($OAuthJsonPath) { $syncArgs += @("-OAuthJsonPath", $OAuthJsonPath) }
  & powershell @syncArgs
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  Write-Output "=== 3/4 Cross-Compiling Rust ($($cfg.Triple), $Profile) ==="
  $toolchainBin = "$ndk\toolchains\llvm\prebuilt\windows-x86_64\bin"
  $ccPath = "$toolchainBin\$($cfg.LinkerPrefix)"
  $arPath = "$toolchainBin\$($cfg.Ar)"
  $targetEnvKey = $cfg.Triple.ToUpper().Replace("-", "_")
  $ccTargetKey = $cfg.Triple.Replace("-", "_")
  Set-Item "Env:CARGO_TARGET_${targetEnvKey}_LINKER" $ccPath
  Set-Item "Env:CC_${ccTargetKey}" $ccPath
  Set-Item "Env:AR_${ccTargetKey}" $arPath
  $env:TAURI_ENV_TARGET_TRIPLE = $cfg.Triple

  $cargoArgs = @("build", "--manifest-path", "src-tauri/Cargo.toml", "--target", $cfg.Triple, "--lib", "--features", "custom-protocol")
  if ($Profile -eq "release") { $cargoArgs += "--release" }
  & cargo @cargoArgs
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  $soSrc = Join-Path $repoRoot "src-tauri\target\$($cfg.Triple)\$Profile\libdarkknight_lib.so"
  if (-not (Test-Path $soSrc)) { throw "Expected compiled library not found at $soSrc" }
  $jniDir = Join-Path $repoRoot "src-tauri\gen\android\app\src\main\jniLibs\$($cfg.Abi)"
  New-Item -ItemType Directory -Path $jniDir -Force | Out-Null
  Copy-Item -Path $soSrc -Destination (Join-Path $jniDir "libdarkknight_lib.so") -Force
  Write-Output "Copied libdarkknight_lib.so ($([math]::Round((Get-Item $soSrc).Length / 1MB, 2)) MB) -> $jniDir"

  Write-Output "=== 4/4 Assembling Android APK via Gradle (assemble$($cfg.GradleArch)$profileCap) ==="
  Push-Location (Join-Path $repoRoot "src-tauri\gen\android")
  try {
    & .\gradlew.bat "assemble$($cfg.GradleArch)$profileCap" "-x" "rustBuild$($cfg.GradleArch)$profileCap"
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  } finally {
    Pop-Location
  }

  $apkOut = Get-ChildItem (Join-Path $repoRoot "src-tauri\gen\android\app\build\outputs\apk\$Arch\$Profile") -Filter "*.apk" | Select-Object -First 1
  if (-not $apkOut) { throw "APK output not found!" }
  Write-Output "=== SUCCESS: $($apkOut.FullName) ($([math]::Round($apkOut.Length / 1MB, 2)) MB) ==="
} finally {
  Pop-Location
}
