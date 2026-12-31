#!/usr/bin/env bash
# Local end-to-end smoke test for Waymark against a throwaway Go server.
# Never prints the throwaway admin passcode or any token.
set -u
R=/tmp/wm-release
BIN=$R/bin
PORT=18517
P=http://pages.localhost:$PORT
C=http://control.localhost:$PORT
RES=(--resolve pages.localhost:$PORT:127.0.0.1 --resolve control.localhost:$PORT:127.0.0.1)
export WAYMARK_CONFIG_DIR=$R/cfg
rm -rf "$R/cfg" "$R/cfg-ro" "$R"/cfg-inv* "$R/db" "$R/work" "$R/jar" && mkdir -p "$R/db" "$R/work"
umask 077
openssl rand -base64 32 | tr -d '\n' > "$R/passcode"   # throwaway, never printed
W=$R/work
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; }
check() { local name=$1; shift; if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi; }
hdr() { curl -s "${RES[@]}" -o /dev/null -D - "$@" | tr -d '\r'; }
code() { curl -s "${RES[@]}" -o /dev/null -w '%{http_code}' "$@"; }

start_server() {
  WAYMARK_ADMIN_PASSCODE="$(cat $R/passcode)" PUBLIC_BASE_URL=$P CONTROL_BASE_URL=$C \
    DB_PATH=$R/db/wm.db PORT=$PORT WAYMARK_TOKEN_TTL_DAYS=${TTL_DAYS:-90} \
    "$BIN/server" >>"$R/server.log" 2>&1 &
  SERVER_PID=$!
  echo "$SERVER_PID" > "$R/server.pid"
  for _ in $(seq 1 50); do [ "$(code $C/healthz)" = 200 ] && return 0; sleep 0.1; done
  echo "server failed to start"; return 1
}
stop_server() { kill "$SERVER_PID" 2>/dev/null; wait "$SERVER_PID" 2>/dev/null; }

echo "### Misconfiguration messages"
for spec in "nopass|" "same|$P" "httpnonloop|"; do
  case $spec in
    nopass*) out=$(PUBLIC_BASE_URL=$P CONTROL_BASE_URL=$C DB_PATH=$R/db/x.db PORT=18518 timeout 3 "$BIN/server" 2>&1) ;;
    same*) out=$(WAYMARK_ADMIN_PASSCODE=x PUBLIC_BASE_URL=$P CONTROL_BASE_URL=$P DB_PATH=$R/db/x.db PORT=18518 timeout 3 "$BIN/server" 2>&1) ;;
    httpnonloop*) out=$(WAYMARK_ADMIN_PASSCODE=x PUBLIC_BASE_URL=http://pages.example.com CONTROL_BASE_URL=http://control.example.com DB_PATH=$R/db/x.db PORT=18518 timeout 3 "$BIN/server" 2>&1) ;;
  esac
  echo "  [$spec] -> $(echo "$out" | tail -1 | cut -c1-160)"
done
out=$(WAYMARK_ADMIN_PASSCODE=x PUBLIC_BASE_URL=$P CONTROL_BASE_URL=$C WAYMARK_TOKEN_TTL_DAYS=999 DB_PATH=$R/db/x.db PORT=18518 timeout 3 "$BIN/server" 2>&1); echo "  [ttl999] -> $(echo "$out" | tail -1 | cut -c1-160)"
rm -f $R/db/x.db*

echo "### Server start"
: > "$R/server.log"
start_server || exit 1
pass "server healthy on :$PORT (pid recorded)"

echo "### Host isolation"
[ "$(code $P/healthz)" = 200 ] && pass "content /healthz 200" || fail "content /healthz"
[ "$(code $P/api/pages)" = 421 ] && pass "content /api/pages 421" || fail "content /api/pages $(code $P/api/pages)"
[ "$(code $P/admin/login)" = 421 ] && pass "content /admin/login 421" || fail "content /admin/login $(code $P/admin/login)"
[ "$(code $C/p/abcdefghijkl)" = 421 ] && pass "control /p/* 421" || fail "control /p/* $(code $C/p/abcdefghijkl)"
[ "$(code $C/theme.css)" = 421 ] && pass "control /theme.css 421" || fail "control /theme.css $(code $C/theme.css)"
[ "$(code -H 'Host: evil.localhost:'$PORT http://127.0.0.1:$PORT/p/x)" = 421 ] && pass "unknown host 421" || fail "unknown host"
echo "  discovery(content): $(curl -s "${RES[@]}" $P/.well-known/waymark | head -c 300)"
fav=$(hdr $P/favicon.ico | grep -iE '^(HTTP|location)' | tr '\n' ' '); echo "  favicon.ico: $fav"

echo "### CLI pre-login errors"
echo "  status (no config): $("$BIN/waymark" status 2>&1 | head -3 | tr '\n' ' ')"
echo "  create (no config): $("$BIN/waymark" create --title x /dev/null 2>&1 | head -2 | tr '\n' ' ')"
echo "  login non-loopback http: $("$BIN/waymark" login --server http://pages.example.com 2>&1 | head -2 | tr '\n' ' ')"
echo "  login unreachable: $(timeout 20 "$BIN/waymark" login --server http://pages.localhost:18518 2>&1 | head -2 | tr '\n' ' ')"
echo "  doctor (no config): $("$BIN/waymark" doctor --server $P 2>&1 | tr '\n' ' ' | cut -c1-400)"

approve() { # $1 = login output file, $2 = decision
  local lf=$1 dec=${2:-approved} url ucode
  for _ in $(seq 1 50); do grep -qE '[A-Z0-9]{4}-[A-Z0-9]{4}' "$lf" && break; sleep 0.1; done
  ucode=$(grep -oE '\b[A-Z0-9]{4}-[A-Z0-9]{4}\b' "$lf" | head -1)
  url=$(grep -oE 'http://control[^ ]*/activate[^ ]*' "$lf" | head -1)
  echo "  activation URL shape: ${url%%\?*} code-shape: ${ucode:+XXXX-XXXX}"
  local jar=$R/jar
  if [ ! -s "$jar" ]; then
    local page csrf
    page=$(curl -s "${RES[@]}" -c "$jar" -b "$jar" "$C/admin/login?next=/activate")
    csrf=$(echo "$page" | grep -oE 'name="csrf" value="[^"]+"' | sed 's/.*value="//;s/"$//')
    curl -s "${RES[@]}" -c "$jar" -b "$jar" -o /dev/null -H "Origin: $C" \
      --data-urlencode "csrf=$csrf" --data-urlencode "next=/activate" \
      --data-urlencode "passcode@$R/passcode" "$C/admin/login"
  fi
  local page2 csrf2
  page2=$(curl -s "${RES[@]}" -c "$jar" -b "$jar" "$C/activate?code=$ucode")
  echo "$page2" | grep -q 'Approve' && pass "activate page shows grant" || fail "activate page: $(echo "$page2" | grep -oE '<p>[^<]*</p>' | head -2)"
  csrf2=$(echo "$page2" | grep -oE 'name="csrf" value="[^"]+"' | head -1 | sed 's/.*value="//;s/"$//')
  local st
  st=$(curl -s "${RES[@]}" -c "$jar" -b "$jar" -o /dev/null -w '%{http_code}' -H "Origin: $C" \
    --data-urlencode "csrf=$csrf2" --data-urlencode "code=$ucode" --data-urlencode "decision=$dec" "$C/activate")
  echo "  decision=$dec -> HTTP $st"
}

echo "### Device login (scripted owner approval via admin form)"
"$BIN/waymark" login --no-browser --server $P --device-name "smoke-rw" > $W/login.out 2>&1 &
LP=$!
approve $W/login.out approved
wait $LP; echo "  login exit=$? last: $(tail -1 $W/login.out)"
echo "  status: $("$BIN/waymark" status 2>&1 | grep -v -i token: | tr '\n' ' ' | cut -c1-300)"
ls -la $R/cfg/config.json | awk '{print "  config perms:", $1}'
echo "  doctor: $("$BIN/waymark" doctor 2>&1 | tr '\n' ' ' | cut -c1-600)"
"$BIN/waymark" doctor --json > $W/doctor.json 2>&1; echo "  doctor --json exit=$? status=$(jq -r '.status // .overall // "?"' $W/doctor.json 2>/dev/null) checks=$(jq -c '[.checks[]? | {code,status}]' $W/doctor.json 2>/dev/null | cut -c1-500)"
grep -qiE 'wm_|bearer|"token"' $W/doctor.json && fail "doctor json may contain token" || pass "doctor json has no token-looking strings"

out=$("$BIN/waymark" login --no-browser ${P#http://} 2>&1); echo "$out" | grep -q 'already connected' && pass "a second login stops: already connected" || fail "second login: $out"
"$BIN/waymark" status | grep -q 'stays connected while you use it' && pass "status explains renewal" || fail "status does not explain renewal"

echo "### Denied login"
WAYMARK_CONFIG_DIR=$R/cfg-deny "$BIN/waymark" login --no-browser --server $P --device-name "smoke-deny" > $W/deny.out 2>&1 &
LP=$!; approve $W/deny.out denied; wait $LP; echo "  denied login exit=$? last: $(tail -1 $W/deny.out)"

echo "### Page lifecycle"
cat > $W/page.html <<'HTML'
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Smoke</title>
<script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4.3.5"></script>
</head>
<body class="p-8"><h1 class="text-3xl">Hi</h1></body>
</html>
HTML
"$BIN/waymark" create --json --title "Smoke" --slug smoke --ttl 1 $W/page.html > $W/create.json 2>&1; echo "  create exit=$?"
ID=$(jq -r .id $W/create.json); URL=$(jq -r .url $W/create.json); UA=$(jq -r .updated_at $W/create.json)
echo "  create json keys: $(jq -c 'keys' $W/create.json) url-host: $(echo $URL | cut -d/ -f3)"
[ "$(code "$URL")" = 200 ] && pass "public page 200" || fail "public page $(code "$URL")"
cmp -s <(curl -s "${RES[@]}" "$URL") $W/page.html && pass "served bytes identical" || fail "served bytes differ"
echo "  page headers: $(hdr "$URL" | grep -iE '^(content-type|x-robots|referrer|content-security|x-frame|cache-control|x-content)' | tr '\n' '|')"
echo "  list: $("$BIN/waymark" list 2>&1 | head -3 | tr '\n' '|')"
echo "  get: $("$BIN/waymark" get $ID 2>&1 | tr '\n' '|' | cut -c1-300)"
"$BIN/waymark" create --title T $W/page.html --ttl 7 > $W/trail.out 2>&1; echo "  trailing-flag create exit=$? msg: $(head -1 $W/trail.out)"
sed 's/Hi/Hi again/' $W/page.html > $W/page2.html
"$BIN/waymark" update --json --if-updated-at "$UA" $ID $W/page2.html > $W/upd.json 2>&1; echo "  CAS update exit=$?"
"$BIN/waymark" update --if-updated-at "$UA" $ID $W/page.html > $W/conf.out 2>&1; echo "  stale CAS update exit=$? msg: $(head -1 $W/conf.out)"
"$BIN/waymark" update --title "Smoke renamed" $ID > $W/meta.out 2>&1; echo "  metadata-only update exit=$?"
"$BIN/waymark" pull --output $W/pulled.html $ID > $W/pull.out 2>&1; echo "  pull exit=$? sidecar=$(ls $W/pulled.html.source.json 2>/dev/null && stat -c %a $W/pulled.html.source.json)"
cmp -s $W/pulled.html $W/page2.html && pass "pulled bytes equal latest" || fail "pulled bytes differ"
"$BIN/waymark" pull --output $W/pulled.html $ID > $W/pull2.out 2>&1; echo "  pull over existing exit=$? msg: $(head -1 $W/pull2.out)"

echo "### Validator"
printf '<h1>body only</h1>' > $W/frag.html
"$BIN/waymark" create --title F $W/frag.html > $W/v1.out 2>&1; echo "  body-only exit=$? msg: $(head -1 $W/v1.out | cut -c1-200)"
sed 's#<title>Smoke</title>#<title>Smoke</title><link rel="stylesheet" href="/theme.css">#' $W/page.html > $W/theme.html
"$BIN/waymark" create --title F $W/theme.html > $W/v2.out 2>&1; echo "  theme link exit=$? msg: $(head -1 $W/v2.out | cut -c1-200)"
grep -v viewport $W/page.html > $W/nov.html
"$BIN/waymark" create --title F $W/nov.html > $W/v3.out 2>&1; echo "  no viewport exit=$? msg: $(head -1 $W/v3.out | cut -c1-200)"
python3 -I -c "
import sys
head=open(sys.argv[1]).read().split('</body>')[0]
pad=1_000_001-len((head+'</body>\n</html>\n').encode())
open(sys.argv[2],'w').write(head+'<!--'+'x'*(pad-7)+'-->'+'</body>\n</html>\n')" $W/page.html $W/big.html
echo "  big file bytes: $(stat -c %s $W/big.html)"
"$BIN/waymark" create --title Big $W/big.html > $W/v4.out 2>&1; echo "  1,000,001-byte page exit=$? msg: $(head -1 $W/v4.out | cut -c1-200)"

echo "### Assets"
python3 -I -c "
import zlib,struct,sys
def chunk(t,d): return struct.pack('>I',len(d))+t+d+struct.pack('>I',zlib.crc32(t+d)&0xffffffff)
raw=b''.join(b'\x00'+b'\xff\x00\x00'*4 for _ in range(4))
open(sys.argv[1]+'/dot.png','wb').write(b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',4,4,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(raw))+chunk(b'IEND',b''))
open(sys.argv[1]+'/data.json','w').write('{\"a\":1}')
open(sys.argv[1]+'/data.csv','w').write('a,b\n1,2\n')
open(sys.argv[1]+'/model.glb','wb').write(b'glTF'+struct.pack('<II',2,12))
open(sys.argv[1]+'/clip.mp4','wb').write(bytes(range(256))*400)
open(sys.argv[1]+'/evil.svg','w').write('<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>')
open(sys.argv[1]+'/page.html.txt','w').write('x')
open(sys.argv[1]+'/huge.bin','wb').write(b'0'*1_500_001)
" $W
"$BIN/waymark" asset upload --ttl 1 --json $W/dot.png $W/data.json $W/data.csv $W/model.glb $W/clip.mp4 $W/evil.svg > $W/assets.json 2>$W/assets.err; echo "  upload exit=$? err=$(head -2 $W/assets.err | tr '\n' ' ')"
head -c 400 $W/assets.json; echo
for u in $(jq -r '.. | .url? // empty' $W/assets.json 2>/dev/null); do
  echo "  $(basename $u): $(hdr "$u" | grep -iE '^(HTTP|content-type|access-control-allow-origin|content-security|x-robots|accept-ranges|x-content-type)' | tr '\n' '|')"
done
MP4=$(jq -r '.. | .url? // empty' $W/assets.json | grep mp4 | head -1)
[ -n "$MP4" ] && echo "  range 0-99: $(curl -s "${RES[@]}" -r 0-99 -o $W/r.bin -w '%{http_code} %{size_download}' "$MP4") $(hdr -r 0-99 "$MP4" | grep -i content-range)"
[ -n "$MP4" ] && echo "  range unsatisfiable: $(code -r 999999999- "$MP4")"
[ -n "$MP4" ] && echo "  CORS preflight-ish: $(hdr -H 'Origin: https://elsewhere.example' "$MP4" | grep -i access-control | tr '\n' '|')"
"$BIN/waymark" asset upload $W/page.html > $W/a2.out 2>&1; echo "  .html upload exit=$? msg: $(head -1 $W/a2.out | cut -c1-200)"
"$BIN/waymark" asset upload $W/huge.bin > $W/a3.out 2>&1; echo "  1,500,001-byte asset exit=$? msg: $(head -1 $W/a3.out | cut -c1-200)"
echo "  asset list: $("$BIN/waymark" asset list 2>&1 | head -3 | tr '\n' '|' | cut -c1-300)"
AID=$(jq -r '.. | .id? // empty' $W/assets.json | head -1)
echo "  asset get: $("$BIN/waymark" asset get $AID 2>&1 | tr '\n' '|' | cut -c1-200)"
"$BIN/waymark" asset delete $AID > /dev/null 2>&1; echo "  asset delete exit=$?"

echo "### Read-only device"
WAYMARK_CONFIG_DIR=$R/cfg-ro "$BIN/waymark" login --no-browser --server $P --device-name smoke-ro --read-only > $W/ro.out 2>&1 &
LP=$!; approve $W/ro.out approved; wait $LP
echo "  ro list exit: $(WAYMARK_CONFIG_DIR=$R/cfg-ro "$BIN/waymark" list >/dev/null 2>&1; echo $?)"
WAYMARK_CONFIG_DIR=$R/cfg-ro "$BIN/waymark" create --title RO $W/page.html > $W/ro2.out 2>&1; echo "  ro create exit=$? msg: $(head -1 $W/ro2.out)"
WAYMARK_CONFIG_DIR=$R/cfg-ro "$BIN/waymark" asset upload $W/data.json > $W/ro3.out 2>&1; echo "  ro asset upload exit=$? msg: $(head -1 $W/ro3.out)"

echo "### Admin token revoke (UI) of the read-only token"
tokpage=$(curl -s "${RES[@]}" -b $R/jar $C/admin/tokens)
echo "  tokens page lists labels: $(echo "$tokpage" | grep -oE '<h2><bdi>[^<]+</bdi>' | tr '\n' ' ')"
rid=$(echo "$tokpage" | python3 -I -c "
import sys,re
h=sys.stdin.read()
for art in re.findall(r'<li>.*?</li>', h, re.S):
    if 'smoke-ro' in art:
        m=re.search(r'action=\"(/admin/tokens/[^\"]+/revoke)\"', art); c=re.search(r'name=\"csrf\" value=\"([^\"]+)\"', art)
        if m and c: print(m.group(1)+' '+c.group(1)); break")
if [ -n "$rid" ]; then
  st=$(curl -s "${RES[@]}" -b $R/jar -o /dev/null -w '%{http_code}' -H "Origin: $C" --data-urlencode "csrf=${rid#* }" "$C${rid%% *}")
  echo "  revoke POST -> $st"
  echo "  ro status after revoke: $(WAYMARK_CONFIG_DIR=$R/cfg-ro "$BIN/waymark" status 2>&1 | head -2 | tr '\n' ' ')"
else fail "could not find revoke form"; fi
st=$(curl -s "${RES[@]}" -b $R/jar -o /dev/null -w '%{http_code}' -H "Origin: $P" --data "csrf=x" "$C/admin/tokens/x/revoke"); echo "  revoke with foreign Origin -> $st"

echo "### Invite (two computers use one invite at the same time)"
make_invite() { # $1 = name; prints the link
  local csrf
  csrf=$(curl -s "${RES[@]}" -b "$R/jar" $C/admin/tokens | grep -oE 'name="csrf" value="[^"]+"' | head -1 | sed 's/.*value="//;s/"$//')
  curl -s "${RES[@]}" -b "$R/jar" -H "Origin: $C" --data-urlencode "csrf=$csrf" --data-urlencode "name=$1" --data-urlencode "access=read" "$C/admin/invites" |
    grep -oE "$C/join#[A-Za-z0-9_-]{43}" | head -1
}
INVITE=$(make_invite smoke-invite)
[ "$(code "$INVITE")" = 200 ] && pass "invite link opens in a browser" || fail "invite link: $(code "$INVITE")"
WAYMARK_CONFIG_DIR=$R/cfg-inv1 "$BIN/waymark" join "$INVITE" > $W/inv1.out 2>&1 & J1=$!
WAYMARK_CONFIG_DIR=$R/cfg-inv2 "$BIN/waymark" join "$INVITE" > $W/inv2.out 2>&1 & J2=$!
wait $J1; E1=$?; wait $J2; E2=$?
case "$E1 $E2" in "0 1"|"1 0") pass "one invite connects one computer" ;; *) fail "invite exits: $E1 $E2" ;; esac
cat $W/inv1.out $W/inv2.out | grep -q "not change them" && pass "join says what the computer can do" || fail "join output: $(cat $W/inv1.out $W/inv2.out)"
cat $W/inv1.out $W/inv2.out | grep -qF -- "${INVITE#*#}" && fail "join printed the secret" || pass "join never prints the secret"
[ "$(ls $R/cfg-inv1/config.json $R/cfg-inv2/config.json 2>/dev/null | wc -l | tr -d ' ')" = 1 ] && pass "one computer saved access" || fail "saved configs"

echo "### Owner link (two browsers use one link at the same time)"
LINK=$(DB_PATH=$R/db/wm.db CONTROL_BASE_URL=$C "$BIN/server" owner-link --print | grep -E '^http.*#')
use_link() { # $1 = cookie jar, $2 = secret
  local csrf
  csrf=$(curl -s "${RES[@]}" -c "$1" -b "$1" "$C/admin/owner-link" | grep -oE 'name="csrf" value="[^"]+"' | sed 's/.*value="//;s/"$//')
  curl -s "${RES[@]}" -c "$1" -b "$1" -o /dev/null -H "Origin: $C" --data-urlencode "csrf=$csrf" --data-urlencode "secret=$2" "$C/admin/owner-link"
}
rm -f "$R/link1" "$R/link2"
use_link "$R/link1" "${LINK#*#}" & U1=$!; use_link "$R/link2" "${LINK#*#}" & U2=$!; wait $U1 $U2
got="$(code -b "$R/link1" $C/admin/passkeys) $(code -b "$R/link2" $C/admin/passkeys)"
case $got in "200 303"|"303 200") pass "one owner link signs in one browser" ;; *) fail "owner link sessions: $got" ;; esac

echo "### Expiry sweep + token expiry (DB clock moved back while server stopped)"
stop_server
python3 -I - "$R/db/wm.db" "$ID" <<'PY'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
cols = [r[1] for r in db.execute("PRAGMA table_info(pages)")]
db.execute("UPDATE pages SET expires_at='2000-01-01T00:00:00Z' WHERE id=?", (sys.argv[2],))
db.execute("UPDATE assets SET expires_at='2000-01-01T00:00:00Z'")
db.execute("UPDATE api_tokens SET expires_at='2000-01-01T00:00:00Z' WHERE device_label='smoke-rw'")
db.commit()
print("  rows: pages", db.execute("select count(*) from pages").fetchone()[0], "assets", db.execute("select count(*) from assets").fetchone()[0])
PY
start_server
echo "  sweep log: $(grep -i sweep $R/server.log | tail -3 | tr '\n' '|')"
echo "  expired page: $(code "$URL")  expired asset: $( [ -n "$MP4" ] && code "$MP4")"
echo "  status with expired token: $("$BIN/waymark" status 2>&1 | head -2 | tr '\n' ' ')"
echo "  create with expired token: $("$BIN/waymark" create --title X $W/page.html 2>&1 | head -1)"

echo "### Logout revocation"
"$BIN/waymark" logout > $W/logout.out 2>&1; echo "  logout(expired token) exit=$? msg: $(head -2 $W/logout.out | tr '\n' ' ')"
ls $R/cfg/config.json >/dev/null 2>&1 && fail "config remains after logout" || pass "config removed after logout"

echo "### Server log redaction"
grep -qF -- "${LINK#*#}" $R/server.log && fail "owner link secret in server log" || pass "no owner link secret in server log"
grep -qF -- "${INVITE#*#}" $R/server.log && fail "invite secret in server log" || pass "no invite secret in server log"
grep -cE '/p/[A-Za-z0-9]{12}|/a/[A-Za-z0-9]{12}' $R/server.log | sed 's/^/  page\/asset ids in server log: /'
stop_server
echo "done"
