#!/usr/bin/env bash
set -u
R=/tmp/wm-release; D=$R/render; PORT=18520
P=http://pages.localhost:$PORT; C=http://control.localhost:$PORT
RES=(--resolve pages.localhost:$PORT:127.0.0.1 --resolve control.localhost:$PORT:127.0.0.1)
export WAYMARK_CONFIG_DIR=$D/cfg; rm -rf $D/cfg $D/db $D/jar; mkdir -p $D/db; umask 077
code() { curl -s "${RES[@]}" -o /dev/null -w '%{http_code}' "$@"; }
WAYMARK_ADMIN_PASSCODE="$(cat $R/passcode)" PUBLIC_BASE_URL=$P CONTROL_BASE_URL=$C DB_PATH=$D/db/wm.db PORT=$PORT setsid $R/bin/server >> $D/server.log 2>&1 < /dev/null &
echo $! > $D/server.pid
for _ in $(seq 50); do [ "$(code $C/healthz)" = 200 ] && break; sleep 0.1; done
$R/bin/waymark login --no-browser --server $P --device-name render-check > $D/l.out 2>&1 & LP=$!
for _ in $(seq 50); do grep -qE '[A-Z0-9]{4}-[A-Z0-9]{4}' $D/l.out && break; sleep 0.1; done
uc=$(grep -oE '\b[A-Z0-9]{4}-[A-Z0-9]{4}\b' $D/l.out | head -1); jar=$D/jar
page=$(curl -s "${RES[@]}" -c $jar -b $jar "$C/admin/login?next=/activate"); csrf=$(echo "$page" | grep -oE 'name="csrf" value="[^"]+"' | sed 's/.*value="//;s/"$//')
curl -s "${RES[@]}" -c $jar -b $jar -o /dev/null -H "Origin: $C" --data-urlencode "csrf=$csrf" --data-urlencode next=/activate --data-urlencode "passcode@$R/passcode" $C/admin/login
page=$(curl -s "${RES[@]}" -c $jar -b $jar "$C/activate?code=$uc"); csrf=$(echo "$page" | grep -oE 'name="csrf" value="[^"]+"' | head -1 | sed 's/.*value="//;s/"$//')
curl -s "${RES[@]}" -c $jar -b $jar -o /dev/null -H "Origin: $C" --data-urlencode "csrf=$csrf" --data-urlencode "code=$uc" --data-urlencode decision=approved $C/activate
wait $LP; echo "login exit=$?"
$R/bin/waymark asset upload --ttl 1 --json $D/tri.glb $D/measurements.json $D/rows.json $D/sales.csv $D/sites.geojson > $D/assets.json || exit 1
u() { jq -r --arg n "$1" '.[] | select(.name==$n) | .url' $D/assets.json; }
sed -e "s#ASSET_GLB#$(u tri.glb)#g" -e "s#ASSET_JSON#$(u measurements.json)#g" -e "s#ASSET_ROWS#$(u rows.json)#g" -e "s#ASSET_CSV#$(u sales.csv)#g" -e "s#ASSET_GEOJSON#$(u sites.geojson)#g" $D/kinds.tmpl.html > $D/kinds.html
cp $D/reveal.tmpl.html $D/reveal.html
$R/bin/waymark create --json --title "Report kinds" --ttl 1 $D/kinds.html | jq -r .url > $D/kinds.url
$R/bin/waymark create --json --title "Reveal" --ttl 1 $D/reveal.html | jq -r .url > $D/reveal.url
cat $D/kinds.url $D/reveal.url; echo "server pid $(cat $D/server.pid)"
