# Rebuilds the production SIMD WebAssembly RAW decoder (`crates/darkknight-raw-wasm`)
# into `src/wasm/raw/` for Browser & Mobile PWA builds.
$ErrorActionPreference = "Stop"
Push-Location (Join-Path $PSScriptRoot "..\crates\darkknight-raw-wasm")
try {
  cargo test
  $env:RUSTFLAGS = "-C target-feature=+simd128"
  cargo build --release --target wasm32-unknown-unknown --lib
  wasm-bindgen --target web --out-dir ..\..\src\wasm\raw target\wasm32-unknown-unknown\release\darkknight_raw_wasm.wasm
} finally {
  Pop-Location
}

