#!/usr/bin/env bash
# Stops a release whose tag is malformed, not on main, or missing from the changelog.
set -euo pipefail

tag=${1:?usage: scripts/check-release-tag.sh <tag>}
cd "$(dirname "${BASH_SOURCE[0]}")/.."

fail() { echo "release tag check: $*" >&2; exit 1; }

[[ $tag =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || fail "$tag must look like v1.2.3"
commit=$(git rev-parse --verify --quiet "refs/tags/$tag^{commit}") || fail "$tag does not exist"
[[ $commit == "$(git rev-parse HEAD)" ]] || fail "$tag is not the checked-out commit"
git merge-base --is-ancestor "$commit" origin/main || fail "$tag is not on main"
grep -qE "^## ${tag//./\\.} \([0-9]{4}-[0-9]{2}-[0-9]{2}\)$" CHANGELOG.md ||
	fail "CHANGELOG.md needs a heading such as '## $tag (2027-01-15)'"
