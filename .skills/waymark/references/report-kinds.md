# Report Kinds

Recipes for common Waymark pages. Each pins exact versions that were checked
to resolve on jsDelivr in November 2026; newer versions are fine once you
confirm the URL and API. Combine recipes freely: a Tailwind layout with an
ECharts dashboard, a Mermaid diagram, and a Three.js figure is one page.

Every page starts from the same skeleton:

```html
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Q3 revenue review</title>
<meta name="description" content="Revenue up 18% on enterprise expansion; churn flat.">
<meta property="og:title" content="Q3 revenue review">
<meta property="og:description" content="Revenue up 18% on enterprise expansion; churn flat.">
<meta property="og:image" content="https://CONTENT-ORIGIN/a/ID/cover.png">
<meta name="color-scheme" content="light dark">
<!-- styles and libraries -->
</head>
<body>
<main><!-- answer first, then evidence --></main>
</body>
</html>
```

Replace `https://CONTENT-ORIGIN/a/ID/...` with URLs from
`waymark asset upload --json`.

## Choosing The Form

| Reader needs to... | Use |
|---|---|
| Get a conclusion and its reasoning | Written report: semantic HTML, strong typography |
| See a trend, distribution, or comparison | Chart (Chart.js, ECharts, Observable Plot, Vega-Lite) |
| Look up or compare exact values | Table, sortable/filterable when long |
| Explore data themselves | Dashboard with filters; DuckDB-WASM for large data |
| Understand structure, flow, or sequence | Mermaid diagram; Cytoscape for large graphs |
| Understand place | Leaflet or MapLibre map with GeoJSON |
| Understand shape or space | Three.js scene or `<model-viewer>` |
| Follow a talk or pitch | Reveal.js slides |
| Read equations or code | KaTeX, highlight.js |
| Watch or listen | `<video>`/`<audio>` with uploaded media and captions |

## Styling

### Hand-written CSS

The most robust choice: no dependency, prints exactly, renders instantly.
Use CSS custom properties for a palette, `clamp()` for fluid type,
`light-dark()` or `prefers-color-scheme` for dark mode, and grid for layout.

### Tailwind CSS v4 (browser build)

```html
<script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4.3.5"></script>
<style type="text/tailwindcss">
  @theme { --color-brand: oklch(0.62 0.19 256); --font-sans: "Inter", system-ui, sans-serif; }
</style>
```

Utility classes work immediately, including `dark:` variants (which follow
`prefers-color-scheme`). The browser build compiles at load time, so text
can appear unstyled for a moment; keep critical layout CSS inline when the
first paint matters. Fonts: link Google Fonts, or upload `woff2` assets and
declare `@font-face` with their URLs.

### Interactivity without a framework

Alpine.js adds tabs, toggles, and filters in markup:

```html
<script defer src="https://cdn.jsdelivr.net/npm/alpinejs@3.17.5/dist/cdn.min.js"></script>
<div x-data="{ tab: 'summary' }">
  <button @click="tab = 'summary'" :aria-pressed="tab === 'summary'">Summary</button>
  <section x-show="tab === 'summary'">...</section>
</div>
```

Plain `<details>`/`<summary>` and `<dialog>` need no script at all. For a
larger app, ES modules from `https://esm.sh/` or jsDelivr's `+esm` work with
import maps (Preact + htm needs no build step).

## Charts

Always add a caption stating the takeaway and a table or text equivalent.

### Chart.js — quick, polished standard charts

```html
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.6.1/dist/chart.umd.min.js"></script>
<canvas id="rev" role="img" aria-label="Revenue by quarter, rising from 1.2M to 1.9M"></canvas>
<script>
new Chart(document.getElementById("rev"), {
  type: "line",
  data: { labels: ["Q4", "Q1", "Q2", "Q3"], datasets: [{ label: "Revenue ($M)", data: [1.2, 1.4, 1.6, 1.9] }] },
  options: { responsive: true, maintainAspectRatio: false },
});
</script>
```

Give the canvas a sized parent (for example `height: 320px`) when
`maintainAspectRatio` is false.

### ECharts — dense dashboards, large series, rich interaction

```html
<script src="https://cdn.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js"></script>
<div id="c" style="height:360px"></div>
<script>
const chart = echarts.init(document.getElementById("c"),
  matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : null);
chart.setOption({ xAxis: { type: "category", data: ["Mon", "Tue"] }, yAxis: {}, series: [{ type: "bar", data: [5, 8] }], tooltip: {} });
addEventListener("resize", () => chart.resize());
</script>
```

### Observable Plot — statistical and exploratory graphics

```html
<div id="plot"></div>
<script type="module">
import * as Plot from "https://cdn.jsdelivr.net/npm/@observablehq/plot@0.6.19/+esm";
const data = await (await fetch("https://CONTENT-ORIGIN/a/ID/measurements.json")).json();
document.getElementById("plot").append(
  Plot.plot({ marks: [Plot.dot(data, { x: "weight", y: "height", stroke: "group" })], color: { legend: true } }));
</script>
```

D3 for fully custom visuals: `import * as d3 from "https://cdn.jsdelivr.net/npm/d3@7.9.2/+esm";`

### Vega-Lite — declarative specs

```html
<script src="https://cdn.jsdelivr.net/npm/vega@6.4.0/build/vega.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/vega-lite@6.5.0/build/vega-lite.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/vega-embed@7.3.0/build/vega-embed.min.js"></script>
<div id="vis"></div>
<script>vegaEmbed("#vis", { data: { url: "https://CONTENT-ORIGIN/a/ID/sales.csv" }, mark: "bar",
  encoding: { x: { field: "region" }, y: { field: "revenue", type: "quantitative", aggregate: "sum" } } });</script>
```

### Plotly — scientific plots, 3D surfaces

`<script src="https://cdn.jsdelivr.net/npm/plotly.js-dist-min@4.2.0/plotly.min.js"></script>`
then `Plotly.newPlot(el, traces, layout, { responsive: true })`. It is about
4.5 MB; prefer the libraries above unless you need its chart types.

## Tables

Up to a few hundred rows: a semantic `<table>` with `<caption>`, `<th scope>`,
right-aligned numbers (`font-variant-numeric: tabular-nums`), a sticky
header, and a few lines of script for click-to-sort and a filter input.
Wrap wide tables in a horizontally scrollable container.

Large or editable grids: Tabulator.

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/tabulator-tables@6.7.1/dist/css/tabulator.min.css">
<script src="https://cdn.jsdelivr.net/npm/tabulator-tables@6.7.1/dist/js/tabulator.min.js"></script>
<div id="grid"></div>
<script>new Tabulator("#grid", { ajaxURL: "https://CONTENT-ORIGIN/a/ID/rows.json", autoColumns: true,
  layout: "fitDataStretch", pagination: true, paginationSize: 50 });</script>
```

## In-Browser Data (DuckDB-WASM)

For data too large to inline (up to 1.5 MB per asset; Parquet compresses
well), upload it and query it with SQL in the page:

```html
<script type="module">
import * as duckdb from "https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0/+esm";
const bundle = await duckdb.selectBundle(duckdb.getJsDelivrBundles());
const workerUrl = URL.createObjectURL(new Blob([`importScripts("${bundle.mainWorker}");`], { type: "text/javascript" }));
const db = new duckdb.AsyncDuckDB(new duckdb.ConsoleLogger(), new Worker(workerUrl));
await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
URL.revokeObjectURL(workerUrl);
const bytes = new Uint8Array(await (await fetch("https://CONTENT-ORIGIN/a/ID/sales.parquet")).arrayBuffer());
await db.registerFileBuffer("sales.parquet", bytes);
const conn = await db.connect();
const rows = (await conn.query(`SELECT region, sum(revenue) AS revenue FROM 'sales.parquet' GROUP BY 1 ORDER BY 2 DESC`)).toArray();
</script>
```

Show a loading state; the engine downloads several MB on first use.
Precompute the key figures into the static HTML so the answer does not wait
on WASM.

## Diagrams

### Mermaid — flowcharts, sequence, state, ER, Gantt, timelines

```html
<pre class="mermaid">
flowchart LR
  A[Request] --> B{Cached?}
  B -- yes --> C[Serve]
  B -- no --> D[Render] --> C
</pre>
<script type="module">
import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@12.3.0/dist/mermaid.esm.min.mjs";
mermaid.initialize({ startOnLoad: false,
  theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "default" });
await mermaid.run();
</script>
```

The diagram source doubles as the no-script fallback. For very large
networks use Cytoscape
(`https://cdn.jsdelivr.net/npm/cytoscape@3.34.4/dist/cytoscape.min.js`).
For precise custom figures, hand-write inline SVG with `<title>` and
`<desc>`.

## Maps

### Leaflet — markers, choropleths, GeoJSON

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css">
<script src="https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js"></script>
<div id="map" style="height:420px"></div>
<script>
const map = L.map("map").setView([51.505, -0.09], 12);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19, referrerPolicy: "strict-origin-when-cross-origin",
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);
fetch("https://CONTENT-ORIGIN/a/ID/sites.geojson").then((r) => r.json()).then((g) => L.geoJSON(g).addTo(map));
</script>
```

Waymark serves pages with `Referrer-Policy: no-referrer`, and without a
referrer the OpenStreetMap tile servers return an "Access blocked" image
instead of the map. Keep the `referrerPolicy` option above (it sends only
the origin, never the page URL), or use another tile provider. Always show
attribution.

### MapLibre GL — vector maps, 3D terrain, large datasets

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/maplibre-gl@5.24.0/dist/maplibre-gl.css">
<script src="https://cdn.jsdelivr.net/npm/maplibre-gl@5.24.0/dist/maplibre-gl.js"></script>
<div id="map" style="height:420px"></div>
<script>
const map = new maplibregl.Map({ container: "map", style: "https://tiles.openfreemap.org/styles/liberty",
  center: [-0.09, 51.505], zoom: 11 });
map.on("load", () => {
  map.addSource("sites", { type: "geojson", data: "https://CONTENT-ORIGIN/a/ID/sites.geojson" });
  map.addLayer({ id: "sites", type: "circle", source: "sites", paint: { "circle-radius": 6, "circle-color": "#2563eb" } });
});
</script>
```

MapLibre 6 ships ES modules only; 5.24.0 is the last UMD build.

## 3D

### Three.js — custom scenes, data in space, simulations

```html
<script type="importmap">
{ "imports": {
  "three": "https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.js",
  "three/addons/": "https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/"
} }
</script>
<canvas id="scene" style="width:100%;height:480px;display:block" aria-label="Rotatable model of the bracket"></canvas>
<script type="module">
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

const canvas = document.getElementById("scene");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
camera.position.set(2, 1.5, 3);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2));
new GLTFLoader().load("https://CONTENT-ORIGIN/a/ID/bracket.glb", (gltf) => scene.add(gltf.scene));

function resize() {
  const { clientWidth: w, clientHeight: h } = canvas;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(canvas);
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
renderer.setAnimationLoop(() => { controls.update(); if (!still) scene.rotation.y += 0.002; renderer.render(scene, camera); });
</script>
```

- Textures load cross-origin from assets with no extra setup
  (`TextureLoader` requests anonymous CORS, and assets allow it).
- A `.gltf` with external `.bin` and texture files resolves them relative
  to its own URL, which breaks with per-asset IDs. Export a single
  self-contained `.glb` instead.
- Compressed models: add `DRACOLoader` with
  `setDecoderPath("https://www.gstatic.com/draco/versioned/decoders/1.5.7/")`.
- Provide a poster image and a text description for readers without WebGL.

### `<model-viewer>` — show one model with AR, no code

```html
<script type="module" src="https://cdn.jsdelivr.net/npm/@google/model-viewer@4.4.0/dist/model-viewer.min.js"></script>
<model-viewer src="https://CONTENT-ORIGIN/a/ID/chair.glb" poster="https://CONTENT-ORIGIN/a/ID/chair.webp"
  alt="Oak chair, three-quarter view" camera-controls auto-rotate ar shadow-intensity="1"
  style="width:100%;height:480px"></model-viewer>
```

## Slides (Reveal.js)

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/reveal.js@6.0.2/dist/reveal.css">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/reveal.js@6.0.2/dist/theme/black.css">
<div class="reveal"><div class="slides">
  <section><h1>Q3 Review</h1><p>Revenue +18%</p></section>
  <section><h2>Why</h2><ul><li class="fragment">Enterprise expansion</li></ul></section>
</div></div>
<script src="https://cdn.jsdelivr.net/npm/reveal.js@6.0.2/dist/reveal.js"></script>
<script>Reveal.initialize({ hash: true });</script>
```

Add `?print-pdf` to the URL for PDF export. Put speaker notes in
`<aside class="notes">`.

## Math And Code

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.19.1/dist/katex.min.css">
<script defer src="https://cdn.jsdelivr.net/npm/katex@0.19.1/dist/katex.min.js"></script>
<script defer src="https://cdn.jsdelivr.net/npm/katex@0.19.1/dist/contrib/auto-render.min.js"
  onload="renderMathInElement(document.body)"></script>

<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@highlightjs/cdn-assets@11.12.0/styles/github-dark.min.css">
<script src="https://cdn.jsdelivr.net/npm/@highlightjs/cdn-assets@11.12.0/highlight.min.js"></script>
<script>hljs.highlightAll();</script>
```

Write math as `$$...$$` or `\(...\)`, and code as
`<pre><code class="language-go">`. Escape `<`, `>`, and `&` inside code.

## Media

Upload images as WebP or AVIF with explicit `width`/`height`,
`loading="lazy"`, and meaningful `alt`. Use `<picture>` for art direction.

```html
<video controls preload="metadata" poster="https://CONTENT-ORIGIN/a/ID/demo.webp" style="width:100%">
  <source src="https://CONTENT-ORIGIN/a/ID/demo.mp4" type="video/mp4">
  <track kind="captions" src="https://CONTENT-ORIGIN/a/ID/demo.vtt" srclang="en" label="English" default>
</video>
```

Assets support byte ranges, so seeking and Safari playback work. Keep clips
short (1.5 MB cap); link longer videos from a video host.

## Interactive Explainers And Simulations

Use `<canvas>` 2D or WebGL with `requestAnimationFrame`. Expose parameters
with labeled `<input type="range">` controls and live `<output>` values.
Pause when the tab is hidden, honor `prefers-reduced-motion`, and state in
text what the reader should notice. Heavy computation belongs in a Web
Worker created from a `Blob` URL or an uploaded `.js` asset.

## Status Pages And Living Documents

Put the overall status and last-updated time at the top in plain text.
Use color plus a text label for each state. Keep the page ID stable and
update it with `waymark update --if-updated-at` instead of creating new
pages, so the shared link keeps working.
