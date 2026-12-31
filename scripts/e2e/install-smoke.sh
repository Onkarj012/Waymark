#!/usr/bin/env bash
# Runs install.sh against a release built from this checkout, in a throwaway home.
set -euo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*" >&2; exit 1; }

os=$(uname -s | tr '[:upper:]' '[:lower:]')
arch=$(uname -m | sed 's/x86_64/amd64/; s/aarch64/arm64/')
release=$work/release/v9.9.9
bash "$repo/scripts/release-cli.sh" build v9.9.9 "$os" "$arch" "$release"
bash "$repo/scripts/release-cli.sh" checksums "$release" >/dev/null

export HOME="$work/a home" WAYMARK_VERSION=9.9.9 WAYMARK_DOWNLOAD_URL="file://$work/release"
unset WAYMARK_BIN_DIR CODEX_HOME CLAUDE_CONFIG_DIR
mkdir -p "$HOME"
bin=$HOME/.local/bin/waymark
# Piped, as in the README.
install() { sh -s -- "$@" <"$repo/install.sh"; }

if install cursor >/dev/null 2>&1 || [[ -e $bin ]]; then fail "an unknown agent did not stop it"; fi
pass "an unknown agent stops it before anything is installed"

install >/dev/null
[[ $("$bin" version) == "waymark v9.9.9" ]] || fail "the command does not work"
[[ ! -e $HOME/.claude && ! -e $HOME/.codex ]] || fail "it touched an agent nobody named"
pass "it installs the command, and touches no agent unless asked"

install claude codex >/dev/null
[[ -f $HOME/.claude/skills/waymark/SKILL.md && -f $HOME/.codex/skills/waymark/SKILL.md ]] || fail "a skill is missing"
install claude codex >/dev/null || fail "it can't run twice"
pass "it installs both skills, and can run again"

rm "$bin"
echo tampered >>"$release/waymark_9.9.9_${os}_${arch}.tar.gz"
if install >/dev/null 2>&1 || [[ -e $bin ]]; then fail "a changed download was installed"; fi
pass "a changed download installs nothing"
