# Rebuilds the production SIMD WebAssembly RAW decoder (`crates/darkknight-raw-wasm`)
# into `src/wasm/raw/` for Browser & Mobile PWA builds.
$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$UserProfile = $env:USERPROFILE
$CargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } elseif ($UserProfile) { Join-Path $UserProfile ".cargo" } else { "" }

Push-Location (Join-Path $RepoRoot "crates\darkknight-raw-wasm")
try {
  cargo test
  $flags = [System.Collections.Generic.List[string]]::new()
  $flags.Add("-C")
  $flags.Add("target-feature=+simd128")
  $flags.Add("--remap-path-prefix=$RepoRoot=/darkknight")
  if ($CargoHome) { $flags.Add("--remap-path-prefix=$CargoHome=/cargo") }
  if ($UserProfile) { $flags.Add("--remap-path-prefix=$UserProfile=/user") }
  $env:CARGO_ENCODED_RUSTFLAGS = ($flags -join ([char]0x1f))
  cargo build --release --target wasm32-unknown-unknown --lib
  wasm-bindgen --target web --out-dir ..\..\src\wasm\raw target\wasm32-unknown-unknown\release\darkknight_raw_wasm.wasm
} finally {
  Remove-Item Env:CARGO_ENCODED_RUSTFLAGS -ErrorAction SilentlyContinue
  Pop-Location
}
