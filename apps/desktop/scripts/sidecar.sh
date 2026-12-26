#!/usr/bin/env bash
# Binaries bundled into HUSK.app, named the way Tauri expects
# (src-tauri/binaries/<name>-<target triple>): husk-collector, built here, and
# the Bun runtime that runs a local server, pinned by .bun-version.
set -euo pipefail
cd "$(dirname "$0")/.."
host="$(rustc --print host-tuple)"
triple="${TAURI_ENV_TARGET_TRIPLE:-$host}"
out=src-tauri/binaries
mkdir -p "$out"

cargo build --release --locked -p husk-collector --target "$triple"
cp "../../target/$triple/release/husk-collector" "$out/husk-collector-$triple"

bun_version="$(cat ../../.bun-version)"
case "$triple" in
	aarch64-apple-darwin) bun_asset=bun-darwin-aarch64 ;;
	x86_64-apple-darwin) bun_asset=bun-darwin-x64 ;;
	*) echo "no Bun build for $triple" >&2; exit 1 ;;
esac
if [[ "$triple" == "$host" && "$(bun --version)" == "$bun_version" ]]; then
	cp "$(command -v bun)" "$out/bun-$triple"
else
	tmp="$(mktemp -d)"
	trap 'rm -rf -- "$tmp"' EXIT
	base="https://github.com/oven-sh/bun/releases/download/bun-v$bun_version"
	curl -fsSL -o "$tmp/$bun_asset.zip" "$base/$bun_asset.zip"
	curl -fsSL -o "$tmp/SHASUMS256.txt" "$base/SHASUMS256.txt"
	(cd "$tmp" && grep " $bun_asset.zip\$" SHASUMS256.txt | shasum -a 256 -c -)
	unzip -q "$tmp/$bun_asset.zip" -d "$tmp"
	cp "$tmp/$bun_asset/bun" "$out/bun-$triple"
fi
chmod 755 "$out"/*
