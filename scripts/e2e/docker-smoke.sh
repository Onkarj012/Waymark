#!/usr/bin/env bash
# Follows docs/self-hosting/docker.md on this machine, using the compose.yaml and
# Caddyfile from the guide itself, so the guide can't drift from what works.
# Needs Docker Compose, sudo, and free ports 80 and 443. CI runs it on Linux.
set -euo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
guide=$repo/docs/self-hosting/docker.md
pages=https://pages.example.com
control=https://control.example.com
work=$(mktemp -d)
cd "$work"

cleanup() {
	status=$?
	if [[ $status -ne 0 ]]; then docker compose logs --tail 40 || true; fi
	docker compose down --volumes >/dev/null 2>&1 || true
	sudo rm -rf "$work"
	exit "$status"
}
trap cleanup EXIT

pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*" >&2; exit 1; }
# Prints the guide's first code block of a language that contains some text.
block() {
	awk -v lang="$1" -v text="$2" '
		$0 == "```" lang { inside = 1; out = ""; next }
		inside && $0 == "```" { if (index(out, text)) { printf "%s", out; exit } inside = 0 }
		inside { out = out $0 "\n" }' "$guide"
}
# -k: Caddy signs these names itself here, because they aren't really ours.
web() { curl -sk --resolve pages.example.com:443:127.0.0.1 --resolve control.example.com:443:127.0.0.1 --max-time 20 "$@"; }
code() { web -o /dev/null -w '%{http_code}' "$@"; }
want() { got=$(code "$2"); [[ $got == "$1" ]] || fail "$2 answered $got, want $1"; pass "$2 -> $got"; }

block yaml 'services:' > compose.yaml
{ printf '{\n    local_certs\n}\n'; block caddyfile reverse_proxy; } > Caddyfile
grep -q 'user: "10001:10001"' compose.yaml || fail "compose.yaml was not found in the guide"
grep -q 'reverse_proxy waymark:8080' Caddyfile || fail "the Caddyfile was not found in the guide"
image=$(awk '$1 == "image:" { print $2; exit }' compose.yaml)

docker build -q -t "$image" "$repo" >/dev/null
pass "the image builds as $image"
mkdir data
chmod 700 data
sudo chown 10001:10001 data
(umask 077; echo "WAYMARK_ADMIN_PASSCODE=$(openssl rand -hex 32)" > .env)

docker compose up -d --wait --wait-timeout 120 || fail "the containers did not become healthy"
pass "both containers run, and Waymark's health check passes"
[[ $(docker compose exec -T waymark id -u) == 10001 ]] || fail "Waymark does not run as UID 10001"
pass "Waymark runs without root"

web -o /dev/null --retry 20 --retry-delay 1 --retry-all-errors "$control/healthz"
want 200 "$control/healthz"
want 200 "$pages/healthz"
want 421 "$pages/api/pages"
want 421 "$control/p/abcdefghijkl"

sign_in() { # $1 = owner link secret, $2 = cookie jar
	local csrf
	csrf=$(web -c "$2" -b "$2" "$control/admin/owner-link" | grep -oE 'name="csrf" value="[^"]+"' | head -1 | sed 's/.*value="//;s/"$//')
	web -c "$2" -b "$2" -o /dev/null -H "Origin: $control" --data-urlencode "csrf=$csrf" --data-urlencode "secret=$1" "$control/admin/owner-link"
}
link=$(docker compose exec -T waymark /app/server owner-link | grep -oE '^https://control\.example\.com/admin/owner-link#.+$') || fail "no owner link was printed"
sign_in "${link#*#}" jar
[[ $(code -b jar "$control/admin/passkeys") == 200 ]] || fail "the owner link did not sign in"
sign_in "${link#*#}" jar2
[[ $(code -b jar2 "$control/admin/passkeys") == 303 ]] || fail "the owner link worked twice"
pass "the owner link signs in once"

docker compose restart waymark >/dev/null 2>&1
docker compose up -d --wait --wait-timeout 120
[[ $(code --retry 20 --retry-delay 1 --retry-all-errors -b jar "$control/admin/passkeys") == 200 ]] || fail "the data did not survive a restart"
pass "the data survives a restart"
