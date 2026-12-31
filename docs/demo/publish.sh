#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

TMPDIR_STAGE=""
cleanup() {
  if [[ -n "$TMPDIR_STAGE" && -d "$TMPDIR_STAGE" ]]; then
    rm -rf "$TMPDIR_STAGE"
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage: publish.sh [OPTIONS]

Upload demo assets and publish the Waymark demo HTML pages in dependency order,
rewriting local asset paths and relative page links to live Waymark URLs.

Options:
  --ttl N           Auto-delete uploaded assets and pages after N days (0 = never)
  --permanent       Keep pages permanently (--permanent) and assets with --ttl 0
  --server URL      Override the Waymark server URL (passed to status/upload/create)
  --manifest FILE   Write a JSON manifest of published asset and page URLs to FILE
  -h, --help        Show this help message and exit

Environment:
  WAYMARK_BIN         Path or command name for the waymark CLI (default: waymark)
  WAYMARK_CONFIG_DIR  CLI config directory override
  WAYMARK_URL         Server URL override (WAYMARK_SERVER is also honored as fallback)
  WAYMARK_TOKEN       Device token override
EOF
}

TTL_DAYS=""
PERMANENT=0
SERVER_URL=""
MANIFEST_FILE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ttl)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "error: --ttl requires an integer argument" >&2
        exit 2
      fi
      TTL_DAYS="$2"
      shift 2
      ;;
    --ttl=*)
      TTL_DAYS="${1#*=}"
      shift
      ;;
    --permanent)
      PERMANENT=1
      shift
      ;;
    --server)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "error: --server requires a URL argument" >&2
        exit 2
      fi
      SERVER_URL="$2"
      shift 2
      ;;
    --server=*)
      SERVER_URL="${1#*=}"
      shift
      ;;
    --manifest)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "error: --manifest requires a file path" >&2
        exit 2
      fi
      MANIFEST_FILE="$2"
      shift 2
      ;;
    --manifest=*)
      MANIFEST_FILE="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$PERMANENT" -eq 1 && -n "$TTL_DAYS" ]]; then
  echo "error: choose --ttl or --permanent, not both" >&2
  exit 2
fi

if [[ -n "$TTL_DAYS" && ! "$TTL_DAYS" =~ ^[0-9]+$ ]]; then
  echo "error: --ttl must be a non-negative integer, got: $TTL_DAYS" >&2
  exit 2
fi

WAYMARK="${WAYMARK_BIN:-waymark}"
WAYMARK_RESOLVED="$(command -v "$WAYMARK" 2>/dev/null || true)"
if [[ -z "$WAYMARK_RESOLVED" || ! -x "$WAYMARK_RESOLVED" ]]; then
  echo "error: waymark CLI not found or not executable: '$WAYMARK'" >&2
  echo "hint: add waymark to PATH or set WAYMARK_BIN=/path/to/waymark" >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "error: python3 is required for HTML rewriting and JSON processing" >&2
  exit 1
fi

if [[ -z "$SERVER_URL" && -z "${WAYMARK_URL:-}" && -n "${WAYMARK_SERVER:-}" ]]; then
  SERVER_URL="$WAYMARK_SERVER"
fi

# ${ARR[@]+...} keeps empty arrays working under set -u in macOS Bash 3.2.
SERVER_ARGS=()
if [[ -n "$SERVER_URL" ]]; then
  SERVER_ARGS=("--server" "$SERVER_URL")
fi

ASSET_TTL_ARGS=()
CREATE_TTL_ARGS=()
if [[ "$PERMANENT" -eq 1 ]]; then
  ASSET_TTL_ARGS=("--ttl" "0")
  CREATE_TTL_ARGS=("--permanent")
elif [[ -n "$TTL_DAYS" ]]; then
  ASSET_TTL_ARGS=("--ttl" "$TTL_DAYS")
  CREATE_TTL_ARGS=("--ttl" "$TTL_DAYS")
fi

echo "==> Checking Waymark authentication..."
"$WAYMARK_RESOLVED" status ${SERVER_ARGS[@]+"${SERVER_ARGS[@]}"}

TMPDIR_STAGE="$(mktemp -d)"
ASSETS_MAP="$TMPDIR_STAGE/assets-map.json"
PAGES_MAP="$TMPDIR_STAGE/pages-map.json"
PAGES_META="$TMPDIR_STAGE/pages-meta.json"
STAGE_HTML_DIR="$TMPDIR_STAGE/html"
mkdir -p "$STAGE_HTML_DIR"

printf '{}\n' > "$ASSETS_MAP"
printf '{}\n' > "$PAGES_MAP"
printf '[]\n' > "$PAGES_META"

# --- Upload assets ---------------------------------------------------------

ASSET_FILES=()
if [[ -d "$SCRIPT_DIR/assets" ]]; then
  while IFS= read -r -d '' file; do
    ASSET_FILES+=("$file")
  done < <(find "$SCRIPT_DIR/assets" -maxdepth 1 -type f ! -name '.*' -print0 | LC_ALL=C sort -z)
fi

ASSET_COUNT="${#ASSET_FILES[@]}"
if [[ "$ASSET_COUNT" -gt 0 ]]; then
  echo "==> Uploading $ASSET_COUNT asset(s)..."
  ASSET_JSON="$("$WAYMARK_RESOLVED" asset upload ${SERVER_ARGS[@]+"${SERVER_ARGS[@]}"} ${ASSET_TTL_ARGS[@]+"${ASSET_TTL_ARGS[@]}"} --json "${ASSET_FILES[@]}")"
  python3 - "$ASSETS_MAP" "$ASSET_JSON" <<'PY'
import json
import sys

map_path, raw_json = sys.argv[1], sys.argv[2]
items = json.loads(raw_json)
mapping = {}
for item in items:
    name = item.get("name", "")
    url = item.get("url", "")
    if not name or not url:
        raise SystemExit(f"Unexpected asset upload response item: {item!r}")
    mapping[f"assets/{name}"] = url

with open(map_path, "w", encoding="utf-8") as fh:
    json.dump(mapping, fh, indent=2)
    fh.write("\n")
PY
  echo "    Uploaded $ASSET_COUNT asset(s)."
else
  echo "==> No assets found in $SCRIPT_DIR/assets; skipping asset upload."
fi

# --- Discover and stage HTML pages -----------------------------------------

ALL_HTML_FILES=()
while IFS= read -r -d '' file; do
  ALL_HTML_FILES+=("$file")
done < <(find "$SCRIPT_DIR" -maxdepth 1 -type f -name '*.html' ! -name '.*' -print0 | LC_ALL=C sort -z)

if [[ "${#ALL_HTML_FILES[@]}" -eq 0 ]]; then
  echo "error: no HTML files found in $SCRIPT_DIR" >&2
  exit 1
fi

for src_html in "${ALL_HTML_FILES[@]}"; do
  cp "$src_html" "$STAGE_HTML_DIR/$(basename "$src_html")"
done

# Determine ordered list of pages to publish:
#   Tier 1: leaf showcase pages
#   Extras: any other .html files not in Tier 1, Tier 2, or Tier 3
#   Tier 2: composite/slides/comparison pages linking to Tier 1
#   Tier 3: landing page (index.html)
ORDERED_PAGES=()
tier1=("incident-opus.html" "incident-neon.html" "rollout.html" "design-review.html")
tier2=("design-review-slides.html" "gallery.html" "compare.html")
tier3=("index.html")

is_known_tier() {
  local target="$1"
  local item
  for item in "${tier1[@]}" "${tier2[@]}" "${tier3[@]}"; do
    if [[ "$item" == "$target" ]]; then
      return 0
    fi
  done
  return 1
}

for name in "${tier1[@]}"; do
  if [[ -f "$STAGE_HTML_DIR/$name" ]]; then
    ORDERED_PAGES+=("$name")
  fi
done

for src_html in "${ALL_HTML_FILES[@]}"; do
  name="$(basename "$src_html")"
  if ! is_known_tier "$name"; then
    ORDERED_PAGES+=("$name")
  fi
done

for name in "${tier2[@]}"; do
  if [[ -f "$STAGE_HTML_DIR/$name" ]]; then
    ORDERED_PAGES+=("$name")
  fi
done

for name in "${tier3[@]}"; do
  if [[ -f "$STAGE_HTML_DIR/$name" ]]; then
    ORDERED_PAGES+=("$name")
  fi
done

# macOS Bash 3.2 cannot parse these heredocs inside $(...), so they are functions.
rewrite_page() {
  python3 - "$@" <<'PY'
import html
import json
import re
import sys

html_path, assets_map_path, pages_map_path, page_name = sys.argv[1:5]

with open(html_path, "r", encoding="utf-8") as fh:
    content = fh.read()

with open(assets_map_path, "r", encoding="utf-8") as fh:
    assets_map = json.load(fh)

with open(pages_map_path, "r", encoding="utf-8") as fh:
    pages_map = json.load(fh)

# Rewrite asset references longest-first so prefix collisions cannot happen.
# Matches quoted or CSS url(...) references to assets/<name> (or ./assets/<name>),
# leaving prose mentions like `assets/...` or <code>assets/...</code> untouched.
asset_entries = sorted(assets_map.items(), key=lambda kv: len(kv[0]), reverse=True)
for rel_path, asset_url in asset_entries:
    if not rel_path.startswith("assets/"):
        continue
    fname = rel_path[len("assets/"):]
    pattern = re.compile(
        r'(?:(?<=["\'(]))(?:\./)?assets/'
        + re.escape(fname)
        + r'(?=["\'),?#])'
    )
    content = pattern.sub(lambda _m, u=asset_url: u, content)

# Rewrite relative page links in quoted href/src attributes longest-first.
page_entries = sorted(pages_map.items(), key=lambda kv: len(kv[0]), reverse=True)
for target_name, page_url in page_entries:
    pattern = re.compile(
        r'((?i:href|src)\s*=\s*["\'])(?:\./)?'
        + re.escape(target_name)
        + r'((?:[#?][^"\']*)?["\'])'
    )
    content = pattern.sub(lambda m, u=page_url: m.group(1) + u + m.group(2), content)

with open(html_path, "w", encoding="utf-8") as fh:
    fh.write(content)

title_match = re.search(r'<title\b[^>]*>(.*?)</title>', content, re.IGNORECASE | re.DOTALL)
if title_match:
    title = " ".join(html.unescape(title_match.group(1)).split())
else:
    title = ""
if not title:
    title = page_name

stem = page_name[:-5] if page_name.endswith(".html") else page_name
slug_stem = re.sub(r'[^a-z0-9-]+', '-', stem.lower()).strip('-') or "page"
slug = f"demo-{slug_stem}"

print(json.dumps({"title": title, "slug": slug}))
PY
}

rewrite_page_links() {
  python3 - "$@" <<'PY'
import json, re, sys
html_path, pages_map_path = sys.argv[1:3]
with open(html_path, "r", encoding="utf-8") as fh:
    orig = fh.read()
with open(pages_map_path, "r", encoding="utf-8") as fh:
    pages_map = json.load(fh)
content = orig
for target_name, page_url in sorted(pages_map.items(), key=lambda kv: len(kv[0]), reverse=True):
    pattern = re.compile(
        r'((?i:href|src)\s*=\s*["\'])(?:\./)?'
        + re.escape(target_name)
        + r'((?:[#?][^"\']*)?["\'])'
    )
    content = pattern.sub(lambda m, u=page_url: m.group(1) + u + m.group(2), content)
if content != orig:
    with open(html_path, "w", encoding="utf-8") as fh:
        fh.write(content)
    print("1")
else:
    print("0")
PY
}

# --- Rewrite and publish each page in dependency order ---------------------

echo "==> Publishing ${#ORDERED_PAGES[@]} page(s) in dependency order..."

for page_name in "${ORDERED_PAGES[@]}"; do
  staged_file="$STAGE_HTML_DIR/$page_name"

  # Rewrite assets/<filename> and already-published page links in staged HTML,
  # and extract <title> + clean slug.
  meta_out="$(rewrite_page "$staged_file" "$ASSETS_MAP" "$PAGES_MAP" "$page_name")"

  page_title="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["title"])' "$meta_out")"
  page_slug="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["slug"])' "$meta_out")"

  page_json="$("$WAYMARK_RESOLVED" create ${SERVER_ARGS[@]+"${SERVER_ARGS[@]}"} ${CREATE_TTL_ARGS[@]+"${CREATE_TTL_ARGS[@]}"} --json --title "$page_title" --slug "$page_slug" "$staged_file")"

  python3 - "$PAGES_MAP" "$PAGES_META" "$page_name" "$page_json" <<'PY'
import json
import sys

pages_map_path, pages_meta_path, page_name, raw_json = sys.argv[1:5]
resp = json.loads(raw_json)
page_id = resp.get("id", "")
page_url = resp.get("url", "")
page_title = resp.get("title", "")
if not page_id or not page_url:
    raise SystemExit(f"Unexpected page create response for {page_name}: {resp!r}")

with open(pages_map_path, "r", encoding="utf-8") as fh:
    pages_map = json.load(fh)
pages_map[page_name] = page_url
with open(pages_map_path, "w", encoding="utf-8") as fh:
    json.dump(pages_map, fh, indent=2)
    fh.write("\n")

with open(pages_meta_path, "r", encoding="utf-8") as fh:
    pages_meta = json.load(fh)
pages_meta.append({
    "file": page_name,
    "title": page_title,
    "id": page_id,
    "url": page_url,
})
with open(pages_meta_path, "w", encoding="utf-8") as fh:
    json.dump(pages_meta, fh, indent=2)
    fh.write("\n")
PY
done

# --- Second pass: wire back-links (e.g. href="index.html") -----------------

INDEX_URL="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("index.html",""))' "$PAGES_MAP")"
if [[ -n "$INDEX_URL" ]]; then
  echo "==> Wiring back-links to landing page..."
  while IFS=$'\t' read -r page_name page_id; do
    [[ -z "$page_name" ]] && continue
    staged_file="$STAGE_HTML_DIR/$page_name"
    changed="$(rewrite_page_links "$staged_file" "$PAGES_MAP")"
    if [[ "$changed" == "1" ]]; then
      "$WAYMARK_RESOLVED" update ${SERVER_ARGS[@]+"${SERVER_ARGS[@]}"} --json "$page_id" "$staged_file" >/dev/null
      echo "    Updated links in $page_name ($page_id)"
    fi
  done < <(python3 - "$PAGES_META" <<'PY'
import json, sys
for p in json.load(open(sys.argv[1])):
    if p["file"] != "index.html":
        print(f"{p['file']}\t{p['id']}")
PY
)
fi

# --- Write manifest if requested -------------------------------------------

if [[ -n "$MANIFEST_FILE" ]]; then
  manifest_dir="$(dirname "$MANIFEST_FILE")"
  mkdir -p "$manifest_dir"
  python3 - "$ASSETS_MAP" "$PAGES_MAP" "$MANIFEST_FILE" <<'PY'
import json
import sys

assets_map_path, pages_map_path, manifest_path = sys.argv[1:4]
with open(assets_map_path, "r", encoding="utf-8") as fh:
    assets_map = json.load(fh)
with open(pages_map_path, "r", encoding="utf-8") as fh:
    pages_map = json.load(fh)

with open(manifest_path, "w", encoding="utf-8") as fh:
    json.dump({"assets": assets_map, "pages": pages_map}, fh, indent=2)
    fh.write("\n")
PY
fi

# --- Summary ---------------------------------------------------------------

python3 - "$ASSET_COUNT" "$PAGES_META" "$MANIFEST_FILE" <<'PY'
import json
import sys

asset_count = int(sys.argv[1])
pages_meta_path = sys.argv[2]
manifest_file = sys.argv[3]

with open(pages_meta_path, "r", encoding="utf-8") as fh:
    pages = json.load(fh)

print()
print("============================================================")
print("Waymark Demo Publish Summary")
print("============================================================")
print(f"Assets uploaded: {asset_count}")
print(f"Pages published: {len(pages)}")
print()
for p in pages:
    print(f"  - {p['file']}")
    print(f"    title: {p['title']}")
    print(f"    id:    {p['id']}")
    print(f"    url:   {p['url']}")

if manifest_file:
    print()
    print(f"Manifest written: {manifest_file}")

landing = next((p for p in pages if p["file"] == "index.html"), None)
if landing is not None:
    print()
    print("------------------------------------------------------------")
    print(f"Landing page URL: {landing['url']}")
    print("------------------------------------------------------------")
PY
