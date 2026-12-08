#!/usr/bin/env bash
# Build husk-collector for the app bundle. Tauri expects bundled binaries as
# src-tauri/binaries/<name>-<target triple>.
set -euo pipefail
cd "$(dirname "$0")/.."
triple="${TAURI_ENV_TARGET_TRIPLE:-$(rustc --print host-tuple)}"
cargo build --release --locked -p husk-collector --target "$triple"
mkdir -p src-tauri/binaries
cp "../../target/$triple/release/husk-collector" "src-tauri/binaries/husk-collector-$triple"
