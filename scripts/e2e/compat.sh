#!/usr/bin/env bash
set -u
R=/tmp/wm-release; PORT=18519
P=http://pages.localhost:$PORT; C=http://control.localhost:$PORT
RES=(--resolve pages.localhost:$PORT:127.0.0.1 --resolve control.localhost:$PORT:127.0.0.1)
export WAYMARK_CONFIG_DIR=$R/ccfg; rm -rf $R/ccfg $R/cdb $R/cjar $R/cwork; mkdir -p $R/cdb $R/cwork; umask 077
code() { curl -s "${RES[@]}" -o /dev/null -w '%{http_code}' "$@"; }
start() { WAYMARK_ADMIN_PASSCODE="$(cat $R/passcode)" PUBLIC_BASE_URL=$P CONTROL_BASE_URL=$C DB_PATH=$R/cdb/wm.db PORT=$PORT "$1" >>$R/compat-server.log 2>&1 & SP=$!; for _ in $(seq 50); do [ "$(code $C/healthz)" = 200 ] && break; sleep 0.1; done; }
stop() { kill $SP; wait $SP 2>/dev/null; }
approve() { local lf=$1 uc jar=$R/cjar page csrf
  for _ in $(seq 50); do grep -qE '[A-Z0-9]{4}-[A-Z0-9]{4}' $lf && break; sleep 0.1; done
  uc=$(grep -oE '\b[A-Z0-9]{4}-[A-Z0-9]{4}\b' $lf | head -1)
  if [ ! -s $jar ]; then page=$(curl -s "${RES[@]}" -c $jar -b $jar "$C/admin/login?next=/activate"); csrf=$(echo "$page" | grep -oE 'name="csrf" value="[^"]+"' | sed 's/.*value="//;s/"$//')
    curl -s "${RES[@]}" -c $jar -b $jar -o /dev/null -H "Origin: $C" --data-urlencode "csrf=$csrf" --data-urlencode next=/activate --data-urlencode "passcode@$R/passcode" $C/admin/login; fi
  page=$(curl -s "${RES[@]}" -c $jar -b $jar "$C/activate?code=$uc"); csrf=$(echo "$page" | grep -oE 'name="csrf" value="[^"]+"' | head -1 | sed 's/.*value="//;s/"$//')
  curl -s "${RES[@]}" -c $jar -b $jar -o /dev/null -H "Origin: $C" --data-urlencode "csrf=$csrf" --data-urlencode "code=$uc" --data-urlencode decision=approved $C/activate; }

# The old CLI and server require an inline <style>. Reuses page.html and dot.png from smoke.sh.
sed 's#</head>#<style>body{margin:0}</style></head>#' $R/work/page.html > $R/work/page-style.html

echo "### OLD server (origin/main) + NEW CLI"
start $R/bin/server-main
$R/bin/waymark login --no-browser --server $P --device-name compat > $R/cwork/l.out 2>&1 & LP=$!; approve $R/cwork/l.out; wait $LP; echo "  login exit=$?"
$R/bin/waymark create --json --title Old --ttl 0 $R/work/page-style.html > $R/cwork/c.json 2>&1; echo "  create exit=$?"; OLDURL=$(jq -r .url $R/cwork/c.json); OLDID=$(jq -r .id $R/cwork/c.json)
$R/bin/waymark asset upload $R/work/dot.png > $R/cwork/a.out 2>&1; echo "  NEW CLI asset upload vs OLD server exit=$? msg: $(head -2 $R/cwork/a.out | tr '\n' ' ')"
$R/bin/waymark doctor > $R/cwork/d.out 2>&1; echo "  doctor vs old server exit=$? fails/warns: $(grep -E '^(FAIL|WARN)' $R/cwork/d.out | cut -c1-90 | tr '\n' '|')"
echo "  new status vs old server: $($R/bin/waymark status 2>&1 | grep -E '^(Expires|Access)' | cut -c1-60)"
echo "  old favicon.ico: $(code $P/favicon.ico)  old page X-Robots: $(curl -s "${RES[@]}" -D - -o /dev/null $OLDURL | grep -ci x-robots)"
stop
echo "### Upgrade in place: NEW server on the same DB"
# Make the old token end in an hour, so renewal has something to do.
python3 -I -c "
import sqlite3, sys, datetime
db = sqlite3.connect(sys.argv[1])
ends = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=1)
db.execute('UPDATE api_tokens SET expires_at = ?', (ends.strftime('%Y-%m-%dT%H:%M:%SZ'),)); db.commit()" $R/cdb/wm.db
start $R/bin/server
echo "  old page after upgrade: $(code $OLDURL)"
$R/bin/waymark asset upload --ttl 1 $R/work/dot.png > $R/cwork/a2.out 2>&1; echo "  asset upload after upgrade exit=$?"
$R/bin/waymark status > /dev/null 2>&1; echo "  token survives upgrade: exit=$?"
echo "### OLD CLI (origin/main) + NEW server"
$R/bin/waymark-main list > /dev/null 2>&1; echo "  old list exit=$?"
python3 -I -c "
import sqlite3, sys, datetime
ends = sqlite3.connect(sys.argv[1]).execute('SELECT expires_at FROM api_tokens').fetchone()[0]
days = (datetime.datetime.fromisoformat(ends[:19] + '+00:00') - datetime.datetime.now(datetime.timezone.utc)).days
print(('PASS' if days >= 89 else 'FAIL') + '  a token from before the upgrade was renewed on use: ends in', days, 'days')" $R/cdb/wm.db
$R/bin/waymark-main status > $R/cwork/os.out 2>&1; echo "  old status exit=$? $(grep -E '^Expires' $R/cwork/os.out)"
$R/bin/waymark-main create --title OldCLI --ttl 1 $R/work/page-style.html > $R/cwork/oc.out 2>&1; echo "  old create exit=$? $(head -1 $R/cwork/oc.out | cut -c1-80)"
$R/bin/waymark-main doctor > /dev/null 2>&1; echo "  old doctor exit=$?"
$R/bin/waymark-main asset upload x 2>&1 | head -1 | sed 's/^/  old CLI asset: /'
$R/bin/waymark delete $OLDID >/dev/null 2>&1; echo "  cleanup delete exit=$?"
$R/bin/waymark logout >/dev/null 2>&1; echo "  logout(valid, server revoke) exit=$?"; $R/bin/waymark status 2>&1 | grep -E '^Auth|Credential' | head -2
stop; echo done
