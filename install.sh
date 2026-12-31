#!/bin/sh
# Installs the waymark command, and its skill for the agents you name:
#   curl -fsSL https://raw.githubusercontent.com/Onkarj012/Waymark/main/install.sh | sh -s -- claude codex
# It downloads the latest release, checks it, and puts it in ~/.local/bin.
# WAYMARK_VERSION=0.1.0 picks a version. WAYMARK_BIN_DIR picks another folder.
set -eu

repo=https://github.com/Onkarj012/Waymark
fail() { echo "waymark install: $*" >&2; exit 1; }

# Everything runs from here, so half a download does nothing.
main() {
	for client in "$@"; do
		case $client in claude | codex) ;; *) fail "unknown agent \"$client\"; use claude, codex, or neither" ;; esac
	done
	command -v curl >/dev/null || fail "this needs curl"

	os=$(uname -s | tr '[:upper:]' '[:lower:]')
	arch=$(uname -m | sed 's/x86_64/amd64/; s/aarch64/arm64/')
	case $os/$arch in
	darwin/amd64 | darwin/arm64 | linux/amd64 | linux/arm64) ;;
	*) fail "there is no download for $os on $arch here; see $repo/releases" ;;
	esac

	version=${WAYMARK_VERSION:-}
	if [ -z "$version" ]; then
		latest=$(curl -fsSL -o /dev/null -w '%{url_effective}' "$repo/releases/latest") || fail "could not reach $repo"
		version=${latest##*/v}
	fi
	version=${version#v}
	case $version in *[!0-9.]* | '') fail "could not find the latest version; see $repo/releases" ;; esac

	base=${WAYMARK_DOWNLOAD_URL:-$repo/releases/download}/v$version
	file=waymark_${version}_${os}_${arch}.tar.gz
	bin=${WAYMARK_BIN_DIR:-$HOME/.local/bin}
	tmp=$(mktemp -d)
	trap 'rm -rf "$tmp"' EXIT

	echo "Downloading waymark v$version for $os $arch..."
	curl -fsSL -o "$tmp/$file" "$base/$file" || fail "could not download $base/$file"
	curl -fsSL -o "$tmp/SHA256SUMS" "$base/SHA256SUMS" || fail "could not download the checksums"
	grep " $file\$" "$tmp/SHA256SUMS" >"$tmp/sum" || fail "the checksums don't list $file"
	if command -v shasum >/dev/null; then sum="shasum -a 256"; else sum=sha256sum; fi
	(cd "$tmp" && $sum -c sum >/dev/null 2>&1) || fail "the download doesn't match its checksum, so nothing was installed"

	tar -xzf "$tmp/$file" -C "$tmp" ./waymark
	mkdir -p "$bin"
	# Moving it into place also works while an older waymark is running.
	cp "$tmp/waymark" "$bin/.waymark-new"
	mv -f "$bin/.waymark-new" "$bin/waymark"
	echo "Installed $("$bin/waymark" version) in $bin"

	for client in "$@"; do
		"$bin/waymark" skill install --client "$client"
	done
	case :$PATH: in
	*:"$bin":*) ;;
	*) echo "To run it by name, add this to your shell profile: export PATH=\"$bin:\$PATH\"" ;;
	esac
}

main "$@"
