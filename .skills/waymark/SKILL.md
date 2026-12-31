---
name: waymark
description: Publish and safely maintain hosted HTML artifacts with the waymark CLI. Use when a report, dashboard, comparison, data table, diagram, map, 3D scene, slide deck, interactive explainer, status page, or approved visual plan would be clearer as a shareable page than inline chat.
---

# Waymark

Waymark hosts one HTML document per page and returns a public, unguessable
link. You are the designer and the engineer. Waymark imposes no theme, no
component library, and no framework: build whatever best communicates the
work — a crisp memo, a filterable dashboard, a Three.js scene, a Reveal.js
deck, a MapLibre map, a DuckDB-powered data explorer. Waymark stores and
serves your document byte for byte.

## The Contract

A page is one HTML document with `<!DOCTYPE html>`, `<html>`, `<head>`
containing a `<title>` and `<meta name="viewport" content="width=device-width, initial-scale=1">`,
and `<body>`. Everything else is your choice:

- Style with inline CSS, Tailwind's browser build, a linked stylesheet,
  CSS-in-JS, or nothing.
- Script freely: ES modules, import maps, CDN libraries, WebGL/WebGPU, Web
  Workers, WebAssembly. Pages run with full JavaScript on an isolated
  content origin.
- Put local files a page needs (images, textures, fonts, JSON/CSV/Parquet
  data, GLB models, audio, video, large scripts) in **assets**; see below.

Rejected: body-only fragments, a `<link>` to the legacy house `/theme.css`,
and `data-plan-profile` attributes. Limits: 1,000,000 UTF-8 bytes per page,
1,500,000 bytes per asset.

Pick the medium per report kind, then read the matching recipe in
[references/report-kinds.md](references/report-kinds.md). It has pinned,
verified CDN setups for Tailwind, charts (Chart.js, ECharts, Observable
Plot, Vega-Lite, D3, Plotly), tables, Mermaid diagrams, maps, Three.js and
`<model-viewer>`, slides, math, code, in-browser SQL, and media.

## Make It Great

Hold every page to this bar, whatever its style:

- **Lead with the answer.** The first screen states the conclusion, the
  key numbers, or the decision needed. Detail follows.
- **Choose the right form.** Use a chart when shape matters, a table when
  values matter, a diagram for structure, a map for place, 3D only when
  spatial understanding needs it, interactivity when the reader must
  explore. Do not decorate.
- **Works everywhere.** Readable at 360 px wide and on a desktop; respects
  `prefers-color-scheme` and `prefers-reduced-motion`; prints cleanly
  (`@media print`: hide controls, expand collapsed content, avoid
  splitting figures).
- **Accessible.** Semantic landmarks and headings, sufficient contrast,
  keyboard-reachable controls, alt text, and a text summary or data table
  beside every chart, canvas, or 3D view.
- **Degrades gracefully.** If a CDN or WebGL fails, the page still shows
  its text, key numbers, and a static fallback (`<noscript>`, an `<img>`
  poster, or a table).
- **Durable.** Pin exact library versions; pages may be read for months.
  Prefer jsDelivr or unpkg. Upload private or irreplaceable files as
  assets rather than hotlinking third-party URLs.
- **Shares well.** Set `<meta name="description">` and Open Graph tags
  (`og:title`, `og:description`, and `og:image` pointing to an uploaded
  asset) so links preview in chat apps. Pages are served `noindex`.
- **Fast.** Keep the first render light; lazy-load heavy libraries and
  media; compress images (WebP/AVIF) and models (Draco/meshopt GLB).

## Assets

Upload files first, then reference the returned absolute URLs:

```bash
waymark asset upload --ttl 7 --json hero.webp scene.glb sales.parquet
```

- Each URL looks like `https://<content-origin>/a/<id>/<name>`, is public
  and unguessable like a page, and is immutable: re-upload to change a file
  and update the page to the new URL.
- The extension sets the served type. Supported: images (png, jpg, gif,
  webp, avif, svg, ico, ktx2, hdr, exr), fonts (woff2, woff, ttf, otf), data
  (json, geojson, csv, tsv, txt, md, xml, parquet, arrow), 3D (glb, gltf,
  bin, obj, mtl, stl, ply, usdz), media (mp3, ogg, wav, m4a, mp4, webm, vtt),
  and code (js, mjs, css, wasm). Use `--name` to rename a file with an
  unsupported or unsafe name.
- Assets send `Access-Control-Allow-Origin: *` and support byte ranges, so
  `fetch`, WebGL textures, fonts, and video seeking all work, including
  from a local `file://` preview of the page.
- Give assets the same TTL as the page that uses them. Assets are not tied
  to pages: deleting a page does not delete its assets. Use
  `waymark asset list` and `waymark asset delete <id>` to clean up.
- Over the limit: resize or re-encode, split data into several files, or
  host large media elsewhere and link to it.

Images that are only a few KB can stay inline as `data:` URIs.

## Two-pass publishing

When a page needs local assets, finish the asset URLs before creating the page:

1. Get approval covering the named assets, page title, and TTL. Upload the
   assets with `waymark asset upload --ttl 7 --json hero.webp data.csv`.
2. Insert the returned absolute URLs in the local HTML. Inspect that exact
   file, then create it with `waymark create --json --title "Review" --ttl 7 review.html`.

Keep a record of asset IDs separately from the page ID. Replacing an asset
requires another upload and an approved page update with `--if-updated-at`.
If creation fails after upload, report the unused assets and ask before deleting
unless the user's standing instruction already covers that cleanup.

## Make an og:image with headless Chrome

Use a local Chrome or Chromium installation when available. Finish the local
page and its asset URLs first, then render a 1200 by 630 screenshot:

```bash
CHROME=chromium  # replace with the installed Chrome executable
"$CHROME" --headless --screenshot=/tmp/review-og.png \
  --window-size=1200,630 --hide-scrollbars --virtual-time-budget=5000 \
  "file://$(pwd)/review.html"
cwebp -q 82 /tmp/review-og.png -o /tmp/review-og.webp
```

`cwebp` is an optional local conversion tool, not a Waymark dependency. If it
is missing, use another installed image encoder or upload PNG within the
1,500,000-byte limit. Check the image for clipping, loaded fonts, charts, and
private content. Scripted pages may need more time or a browser automation
wait for their ready state.

After upload approval, run `waymark asset upload --ttl 7 --json /tmp/review-og.webp`
and put its absolute URL in `<meta property="og:image" content="…">`.
Inspect the final HTML and create the page. If the screenshot must show a
published page, the order is create, capture, upload, then approved CAS update
using the current `updated_at`. That requires approval covering both writes.
External unfurl services may cache previews, and Cloudflare Browser Integrity
Check can block unfurl bots on `workers.dev`. Verify cards in the intended
chat service before claiming they work.

## Resolve The CLI

Resolve the executable with `command -v waymark`. If it is missing, follow
`docs/agent-setup.md` in the checkout or ask where it is installed. Do not
guess an owner's machine path.

Before any remote operation, run `waymark status` and continue only when it
reports `Auth: authenticated`. If needed:

```bash
waymark login <owner-provided-instance-address>
```

Run it in the background. It prints a link and a code at once, opens the link
when this computer has a browser, and waits. Give the owner the link and code.
The owner approves in a browser, on this computer or a phone. Flags such as
`--read-only` or `--device-name "<name>"` go before the address. If it says this
computer is already connected, continue. Access renews while it is used. Never
request, print, or store the admin passcode or an owner link.

An invite link, `https://.../join#...`, is a secret. Prefer that the user runs
`waymark join '<invite link>'` themselves. If they give you the link, use it only in
that command, and never repeat, save, or publish it.

## Inspect Before Publishing

Open the exact local file in a browser (or a headless browser and
screenshot, when you have one) at a phone and a desktop width. Check that
the title, section order, links, charts, and 3D views render; that the
console has no errors; and that nothing is clipped. Iterate until it meets
the bar above. There is no `waymark preview` command.

Visual plans follow the planning skill's three-file contract: canonical
`<slug>.md`, self-contained `<slug>.html`, and `<slug>.waymark.json`.

## Approval Boundary

Pages and assets are public to anyone with the link. Never publish
credentials or secrets. Include private, personal, or non-public material
only when the user clearly intends it to become public.

Creating local files does not authorize a remote write. Before creating or
updating a page or uploading assets, get approval naming the action: what
will be published, the title, and the TTL or permanence. A standing
instruction from the user (for example "publish reports freely with a
7-day TTL") counts as approval for actions within its terms; follow it
without asking again. Approval to publish does not cover later updates,
deletions, or unrelated downstream actions such as commits or issues.

## Publish

```bash
waymark create --json --title "Quarterly review" --ttl 7 quarterly-review.html
```

Use `--permanent` (or `--ttl 0`) only when the user wants a permanent page.
Return the URL. For a page you will maintain, record its ID, URL, TTL, and
the JSON `updated_at` beside the local source.

## Update Without Overwriting Others

Updates replace the whole document; there is no revision history.

1. If the local copy may be stale, download the current source:
   `waymark pull --output ./report.html PAGE_ID` (writes the HTML plus a
   `.source.json` sidecar with timestamp and checksum; both must be new).
   Do not run downloaded scripts outside a browser.
2. Use the sidecar's `updated_at` as `EXPECTED_UPDATED_AT` for edits to that
   downloaded HTML. For a local source you already maintain, use the timestamp
   saved with that exact source version. Keep this timestamp while editing.
   A fresh `waymark get --json <id>` can detect a change, but must not replace
   the expected timestamp for stale HTML. If it differs, pull into new files
   and reconcile your edits with that source first.
3. After approval, update the edited file with a compare-and-swap:

```bash
waymark update --json --if-updated-at "$EXPECTED_UPDATED_AT" <id> report.html
```

On a 409 conflict, pull the current HTML into new files and reconcile your
edits. Retry with that pull's sidecar timestamp after approval. Record the new `updated_at` from the JSON
response. Metadata-only updates omit the file. Never delete a page or asset
unless the user asks.

## Hard Rules

- Put every flag before positional arguments.
- Escape external or user-provided text before inserting it into HTML;
  Waymark does not sanitize publisher content.
- Do not invent authorship, dates, data, confidentiality labels, or status.
- Do not publish someone else's copyrighted media or data without the
  user's go-ahead.
