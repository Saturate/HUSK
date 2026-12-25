#!/bin/sh
# Install the HUSK app into ~/Applications.
#
#   curl -fsSL https://github.com/Saturate/HUSK/releases/latest/download/install-macos.sh | sh
#
# The app is ad-hoc signed, not notarized. A browser download would be
# quarantined and blocked by Gatekeeper; curl doesn't quarantine, so this
# path opens without a prompt. HUSK_VERSION picks a release (default: the
# newest husk/v* release; cli/v* ones hold only the CLI).
set -eu

repo="Saturate/HUSK"
case "$(uname -m)" in
	arm64) arch=aarch64 ;;
	x86_64) arch=x86_64 ;;
	*) echo "HUSK has no macOS build for $(uname -m)" >&2; exit 1 ;;
esac
[ "$(uname -s)" = Darwin ] || { echo "This installer is for macOS" >&2; exit 1; }

if [ -n "${HUSK_VERSION:-}" ]; then
	tag="husk/v${HUSK_VERSION#v}"
else
	releases="$(curl -fsSL "https://api.github.com/repos/$repo/releases?per_page=100")"
	tag="$(printf '%s\n' "$releases" | tr ',{}' '\n\n\n' | awk '
		/^[ \t]*"tag_name":/ { split($0, part, "\""); tag = part[4]; draft = "" }
		/^[ \t]*"draft": *false/ { draft = "no" }
		/^[ \t]*"prerelease": *false/ && draft == "no" && tag ~ /^husk\/v[0-9]/ && !found { print tag; found = 1 }
	')"
	[ -n "$tag" ] || { echo "HUSK has no app release yet" >&2; exit 1; }
fi
base="${HUSK_RELEASE_URL:-https://github.com/$repo/releases/download}/$tag"
asset="HUSK-${tag#husk/v}-$arch.app.tar.gz"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
echo "Downloading HUSK ${tag#husk/} for $arch..."
curl -fsSL -o "$tmp/$asset" "$base/$asset"
curl -fsSL -o "$tmp/$asset.sha256" "$base/$asset.sha256"
(cd "$tmp" && shasum -a 256 -c "$asset.sha256" >/dev/null) || {
	echo "Checksum mismatch for $asset; not installing" >&2
	exit 1
}
tar -xzf "$tmp/$asset" -C "$tmp"

dest="$HOME/Applications"
mkdir -p "$dest"
if [ -d "$dest/HUSK.app" ]; then
	osascript -e 'quit app "HUSK"' >/dev/null 2>&1 || true
	rm -rf "$dest/HUSK.app"
fi
mv "$tmp/HUSK.app" "$dest/HUSK.app"
echo "Installed $dest/HUSK.app"
open "$dest/HUSK.app"
