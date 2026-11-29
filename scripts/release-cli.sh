#!/usr/bin/env bash
set -euo pipefail

usage() {
	cat >&2 <<'EOF'
Usage:
  scripts/release-cli.sh build <tag> <os> <arch> <output-dir>
  scripts/release-cli.sh checksums <release-dir>
EOF
}

if [[ $# -lt 1 ]]; then
	usage
	exit 2
fi

command=$1
shift
repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

case "$command" in
build)
	if [[ $# -ne 4 ]]; then usage; exit 2; fi
	tag=$1
	goos=$2
	goarch=$3
	output_dir=$4
	if [[ ! $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
		echo "invalid release tag: $tag" >&2
		exit 2
	fi
	case "$goos/$goarch" in
		linux/amd64|linux/arm64|darwin/amd64|darwin/arm64|windows/amd64|windows/arm64) ;;
		*) echo "unsupported release target: $goos/$goarch" >&2; exit 2 ;;
	esac
	version=${tag#v}
	archive="waymark_${version}_${goos}_${goarch}"
	if [[ $goos == windows ]]; then archive+=".zip"; else archive+=".tar.gz"; fi
	mkdir -p "$output_dir"
	output_dir=$(cd "$output_dir" && pwd)
	stage=$(mktemp -d)
	trap 'rm -rf "$stage"' EXIT
	mkdir -p "$stage/skill"
	cp "$repo_root/LICENSE" "$repo_root/README.md" "$stage/"
	cp -R "$repo_root/.skills/waymark/." "$stage/skill/"
	rm -rf "$stage/skill/references/archive"
	binary=waymark
	if [[ $goos == windows ]]; then binary+=.exe; fi
	(
		cd "$repo_root"
		GOOS="$goos" GOARCH="$goarch" CGO_ENABLED=0 go build \
			-trimpath -ldflags "-s -w -X main.version=$tag" \
			-o "$stage/$binary" ./cmd/waymark
	)
	if [[ $goos == windows ]]; then
		(cd "$stage" && zip -qr "$output_dir/$archive" .)
	else
		tar -C "$stage" -czf "$output_dir/$archive" .
	fi
	;;
checksums)
	if [[ $# -ne 1 ]]; then usage; exit 2; fi
	release_dir=$1
	(
		cd "$release_dir"
		shopt -s nullglob
		files=(waymark_*.tar.gz waymark_*.zip)
		if [[ ${#files[@]} -eq 0 ]]; then
			echo "no release archives found in $release_dir" >&2
			exit 1
		fi
		sha256sum "${files[@]}" > SHA256SUMS
	)
	;;
*)
	usage
	exit 2
	;;
esac
