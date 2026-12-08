#!/usr/bin/env bash
# Build the server release tarball: dist/husk-server-<version>.tar.gz.
#
# Layout mirrors the repo, so `bun install --frozen-lockfile --production
# --filter @husk/server` resolves the lockfile and the server finds the web
# build at apps/web/dist. Every workspace package.json is included because
# the lockfile references them all; only the server's own sources ship.
#
# Usage: scripts/package-server.sh <version>   (expects apps/web/dist built)
set -euo pipefail

version="${1:?usage: package-server.sh <version>}"
repo="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo"

[[ -f apps/web/dist/index.html ]] || {
	echo "apps/web/dist is missing; run: bun run build --filter=@husk/web" >&2
	exit 1
}

stage="$(mktemp -d)"
trap 'rm -rf -- "$stage"' EXIT
root="$stage/husk-server"
mkdir -p "$root"

cp package.json bun.lock "$root/"
while IFS= read -r manifest; do
	mkdir -p "$root/$(dirname "$manifest")"
	cp "$manifest" "$root/$manifest"
done < <(git ls-files '*/package.json' | grep -v '^node_modules/')

mkdir -p "$root/apps/server" "$root/apps/web" "$root/packages"
cp -R apps/server/src "$root/apps/server/src"
find "$root/apps/server/src" -name '*.test.ts' -delete
cp apps/server/bunfig.toml "$root/apps/server/"
cp -R apps/web/dist "$root/apps/web/dist"
rm -rf "$root/packages/contracts"
cp -R packages/contracts "$root/packages/contracts"
rm -rf "$root/packages/contracts/node_modules"
printf '%s\n' "$version" >"$root/VERSION"

mkdir -p dist
out="dist/husk-server-$version.tar.gz"
tar -C "$stage" -czf "$out" husk-server
echo "$out"
