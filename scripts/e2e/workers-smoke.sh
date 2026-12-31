#!/usr/bin/env bash
# Local Workers parity smoke: two `wrangler dev` processes sharing one local D1.
# Uses a throwaway passcode in .dev.vars inside the /tmp clean copy. Never prints it.
set -u
R=/tmp/wm-release
WD=$R/clean/workers
BIN=$R/bin
PP=18601; CP=18602
P=http://pages.localhost:$PP
C=http://control.localhost:$CP
RES=(--resolve pages.localhost:$PP:127.0.0.1 --resolve control.localhost:$CP:127.0.0.1)
export WAYMARK_CONFIG_DIR=$R/wcfg
W=$R/wwork
rm -rf "$R/wcfg" "$R/wcfg-ro" "$R"/wcfg-inv* "$W" "$R/wjar" "$R/d1state" && mkdir -p "$W"
umask 077
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; }
hdr() { curl -s "${RES[@]}" -o /dev/null -D - "$@" | tr -d '\r'; }
code() { curl -s "${RES[@]}" -o /dev/null -w '%{http_code}' "$@"; }

cd "$WD" || exit 1
rm -f wrangler.control.toml wrangler.content.toml
npm run -s configure -- --subdomain local-smoke --database-id 00000000-0000-4000-8000-000000000001 >/dev/null
printf 'WAYMARK_ADMIN_PASSCODE="%s"\n' "$(cat $R/passcode)" > .dev.vars
echo "### local D1 migrate"
npx wrangler d1 migrations apply waymark --local --persist-to "$R/d1state" -c wrangler.control.toml 2>&1 | grep -E '0001|0002|0003|0004|✅|applied|error' | head -10
VARS=(--var "PUBLIC_BASE_URL:$P" --var "CONTROL_BASE_URL:$C")
npx wrangler dev -c wrangler.content.toml --ip 127.0.0.1 --port $PP --inspector-port 18611 --persist-to "$R/d1state" "${VARS[@]}" > $R/wd-content.log 2>&1 &
CPID=$!
# Starting both at once can fail with SQLITE_BUSY on the shared local D1.
curl -s "${RES[@]}" -o /dev/null --retry 60 --retry-delay 1 --retry-connrefused --max-time 60 $P/healthz
npx wrangler dev -c wrangler.control.toml --ip 127.0.0.1 --port $CP --inspector-port 18612 --persist-to "$R/d1state" --test-scheduled "${VARS[@]}" > $R/wd-control.log 2>&1 &
KPID=$!
echo "$CPID $KPID" > $R/wd.pids
for _ in $(seq 1 120); do [ "$(code $C/healthz)" = 200 ] && [ "$(code $P/healthz)" = 200 ] && break; sleep 0.5; done
[ "$(code $C/healthz)" = 200 ] && pass "both workers healthy" || { fail "workers not healthy"; tail -20 $R/wd-control.log; kill $CPID $KPID; exit 1; }

cd $R

echo "### Host isolation"
for t in "$P/api/pages 421" "$P/admin/login 421" "$C/p/abcdefghijkl 421" "$C/theme.css 421" "$P/favicon.ico 301"; do
  set -- $t; got=$(code $1); [ "$got" = "$2" ] && pass "$1 -> $got" || fail "$1 -> $got (want $2)"
done
echo "  favicon location: $(hdr $P/favicon.ico | grep -i '^location')"
echo "  discovery: $(curl -s "${RES[@]}" $P/.well-known/waymark)"

approve() {
  local lf=$1 dec=${2:-approved} ucode jar=$R/wjar
  for _ in $(seq 1 60); do grep -qE '[A-Z0-9]{4}-[A-Z0-9]{4}' "$lf" && break; sleep 0.2; done
  ucode=$(grep -oE '\b[A-Z0-9]{4}-[A-Z0-9]{4}\b' "$lf" | head -1)
  if [ ! -s "$jar" ]; then
    local page csrf
    page=$(curl -s "${RES[@]}" -c "$jar" -b "$jar" "$C/admin/login?next=/activate")
    csrf=$(echo "$page" | grep -oE 'name="csrf" value="[^"]+"' | sed 's/.*value="//;s/"$//')
    curl -s "${RES[@]}" -c "$jar" -b "$jar" -o /dev/null -H "Origin: $C" \
      --data-urlencode "csrf=$csrf" --data-urlencode "next=/activate" --data-urlencode "passcode@$R/passcode" "$C/admin/login"
  fi
  local page2 csrf2
  page2=$(curl -s "${RES[@]}" -c "$jar" -b "$jar" "$C/activate?code=$ucode")
  echo "$page2" | grep -q 'Approve' && pass "activate page shows grant" || fail "activate page"
  csrf2=$(echo "$page2" | grep -oE 'name="csrf" value="[^"]+"' | head -1 | sed 's/.*value="//;s/"$//')
  echo "  decision=$dec -> HTTP $(curl -s "${RES[@]}" -c "$jar" -b "$jar" -o /dev/null -w '%{http_code}' -H "Origin: $C" \
    --data-urlencode "csrf=$csrf2" --data-urlencode "code=$ucode" --data-urlencode "decision=$dec" "$C/activate")"
}

echo "### Login"
"$BIN/waymark" login --no-browser --server $P --device-name "w-smoke" > $W/login.out 2>&1 & LP=$!
approve $W/login.out; wait $LP; echo "  login exit=$?"
"$BIN/waymark" status > $W/status.out 2>&1; echo "  status exit=$? $(grep -E 'Auth|Scopes' $W/status.out | tr '\n' ' ')"
grep -q "stays connected while you use it" $W/status.out && pass "status explains renewal" || fail "status does not explain renewal"
"$BIN/waymark" doctor > $W/doctor.out 2>&1; echo "  doctor exit=$? fails: $(grep -c '^FAIL' $W/doctor.out)"

echo "### Pages"
cp $R/work/page.html $W/page.html
"$BIN/waymark" create --json --title "W Smoke" --ttl 1 $W/page.html > $W/create.json 2>&1; echo "  create exit=$?"
ID=$(jq -r .id $W/create.json); URL=$(jq -r .url $W/create.json); UA=$(jq -r .updated_at $W/create.json)
echo "  create json keys: $(jq -c keys $W/create.json)"
cmp -s <(curl -s "${RES[@]}" "$URL") $W/page.html && pass "served bytes identical" || fail "served bytes differ ($(code "$URL"))"
echo "  page headers: $(hdr "$URL" | grep -iE '^(content-type|x-robots|referrer|content-security|x-frame|x-content)' | tr '\n' '|')"
sed 's/Hi/Hi again/' $W/page.html > $W/page2.html
"$BIN/waymark" update --if-updated-at "$UA" $ID $W/page2.html > /dev/null 2>&1; echo "  CAS update exit=$?"
"$BIN/waymark" update --if-updated-at "$UA" $ID $W/page.html > $W/conf.out 2>&1; echo "  stale CAS exit=$? msg: $(head -1 $W/conf.out)"
"$BIN/waymark" pull --output $W/pulled.html $ID > /dev/null 2>&1; echo "  pull exit=$?"; cmp -s $W/pulled.html $W/page2.html && pass "pull bytes" || fail "pull bytes"
"$BIN/waymark" create --title Big $R/work/big.html > $W/big.out 2>&1; echo "  1,000,001-byte exit=$? msg: $(head -1 $W/big.out)"
"$BIN/waymark" create --title F $R/work/nov.html > $W/nov.out 2>&1; echo "  no-viewport exit=$? msg: $(head -1 $W/nov.out)"
# Server-side validator parity: bypass CLI validation with a raw API call is not possible without the token; skip.

echo "### Assets"
"$BIN/waymark" asset upload --ttl 1 --json $R/work/dot.png $R/work/data.json $R/work/data.csv $R/work/model.glb $R/work/clip.mp4 $R/work/evil.svg > $W/assets.json 2>$W/assets.err; echo "  upload exit=$? err=$(head -2 $W/assets.err | tr '\n' ' ')"
for u in $(jq -r '.. | .url? // empty' $W/assets.json 2>/dev/null); do
  echo "  $(basename $u): $(hdr "$u" | grep -iE '^(HTTP|content-type|access-control-allow-origin|content-security|x-robots|accept-ranges)' | tr '\n' '|')"
done
MP4=$(jq -r '.. | .url? // empty' $W/assets.json | grep mp4 | head -1)
[ -n "$MP4" ] && echo "  range 0-99: $(curl -s "${RES[@]}" -r 0-99 -o /dev/null -w '%{http_code} %{size_download}' "$MP4") $(hdr -r 0-99 "$MP4" | grep -i content-range)"
[ -n "$MP4" ] && echo "  range unsatisfiable: $(code -r 999999999- "$MP4")"
"$BIN/waymark" asset upload $R/work/huge.bin > $W/a3.out 2>&1; echo "  1,500,001-byte asset exit=$? msg: $(head -1 $W/a3.out)"

echo "### Read-only + revoke"
WAYMARK_CONFIG_DIR=$R/wcfg-ro "$BIN/waymark" login --no-browser --server $P --device-name w-ro --read-only > $W/ro.out 2>&1 & LP=$!
approve $W/ro.out; wait $LP
WAYMARK_CONFIG_DIR=$R/wcfg-ro "$BIN/waymark" create --title RO $W/page.html > $W/ro2.out 2>&1; echo "  ro create exit=$? msg: $(head -1 $W/ro2.out)"
WAYMARK_CONFIG_DIR=$R/wcfg-ro "$BIN/waymark" logout > $W/ro-logout.out 2>&1; echo "  ro logout(valid) exit=$? msg: $(tr '\n' ' ' < $W/ro-logout.out)"

echo "### Invite (two computers use one invite at the same time)"
make_invite() { # $1 = name; prints the link
  local csrf
  csrf=$(curl -s "${RES[@]}" -b "$R/wjar" $C/admin/tokens | grep -oE 'name="csrf" value="[^"]+"' | head -1 | sed 's/.*value="//;s/"$//')
  curl -s "${RES[@]}" -b "$R/wjar" -H "Origin: $C" --data-urlencode "csrf=$csrf" --data-urlencode "name=$1" --data-urlencode "access=read" "$C/admin/invites" |
    grep -oE "$C/join#[A-Za-z0-9_-]{43}" | head -1
}
INVITE=$(make_invite smoke-invite)
[ "$(code "$INVITE")" = 200 ] && pass "invite link opens in a browser" || fail "invite link: $(code "$INVITE")"
WAYMARK_CONFIG_DIR=$R/wcfg-inv1 "$BIN/waymark" join "$INVITE" > $W/inv1.out 2>&1 & J1=$!
WAYMARK_CONFIG_DIR=$R/wcfg-inv2 "$BIN/waymark" join "$INVITE" > $W/inv2.out 2>&1 & J2=$!
wait $J1; E1=$?; wait $J2; E2=$?
case "$E1 $E2" in "0 1"|"1 0") pass "one invite connects one computer" ;; *) fail "invite exits: $E1 $E2" ;; esac
cat $W/inv1.out $W/inv2.out | grep -q "not change them" && pass "join says what the computer can do" || fail "join output: $(cat $W/inv1.out $W/inv2.out)"
cat $W/inv1.out $W/inv2.out | grep -qF -- "${INVITE#*#}" && fail "join printed the secret" || pass "join never prints the secret"
[ "$(ls $R/wcfg-inv1/config.json $R/wcfg-inv2/config.json 2>/dev/null | wc -l | tr -d ' ')" = 1 ] && pass "one computer saved access" || fail "saved configs"

echo "### Owner link (two browsers use one link at the same time)"
LINK=$(cd "$WD" && npm run -s owner-link -- --local --persist-to "$R/d1state" --print | grep -E '^http.*#')
use_link() { # $1 = cookie jar, $2 = secret
  local csrf
  csrf=$(curl -s "${RES[@]}" -c "$1" -b "$1" "$C/admin/owner-link" | grep -oE 'name="csrf" value="[^"]+"' | sed 's/.*value="//;s/"$//')
  curl -s "${RES[@]}" -c "$1" -b "$1" -o /dev/null -H "Origin: $C" --data-urlencode "csrf=$csrf" --data-urlencode "secret=$2" "$C/admin/owner-link"
}
rm -f "$R/wlink1" "$R/wlink2"
use_link "$R/wlink1" "${LINK#*#}" & U1=$!; use_link "$R/wlink2" "${LINK#*#}" & U2=$!; wait $U1 $U2
got="$(code -b "$R/wlink1" $C/admin/passkeys) $(code -b "$R/wlink2" $C/admin/passkeys)"
case $got in "200 303"|"303 200") pass "one owner link signs in one browser" ;; *) fail "owner link sessions: $got" ;; esac

echo "### Expiry via scheduled handler"
echo "  scheduled trigger: $(code "$C/__scheduled?cron=0+*+*+*+*")"
sleep 1; grep -iE 'sweep' $R/wd-control.log | tail -3 | sed 's/^/  /'
"$BIN/waymark" delete $ID > /dev/null 2>&1; echo "  delete exit=$?; page now: $(code "$URL")"

echo "### Logs redaction"
grep -qF -- "${LINK#*#}" $R/wd-control.log && fail "owner link secret in control log" || pass "no owner link secret in control log"
grep -qF -- "${INVITE#*#}" $R/wd-control.log && fail "invite secret in control log" || pass "no invite secret in control log"
echo "  page ids in content log: $(grep -cE "/p/$ID|/a/[A-Za-z0-9]{12}/" $R/wd-content.log)"

killtree() { local c; for c in $(ps -o pid= --ppid "$1"); do killtree "$c"; done; kill "$1" 2>/dev/null; }
killtree $CPID; killtree $KPID; wait $CPID $KPID 2>/dev/null
rm -f "$WD/.dev.vars"
echo done
