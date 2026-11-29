# Waymark

Waymark is a small self-hosted service for publishing HTML pages and getting
back a shareable URL. A page can be anything a browser renders: a written
report, a Tailwind-styled comparison, an ECharts dashboard, a Mermaid diagram,
a MapLibre map, a Three.js scene, or a Reveal.js deck. Images, data, fonts,
3D models, and media upload alongside as assets. It includes a Go server,
SQLite storage, the `waymark` CLI, a legacy report theme, and an embedded agent
skill.

```text
agent -> waymark CLI -> authenticated API -> SQLite
                                      |
browser <- public unguessable URL <---+
```

Published pages are public to anyone who has their URL. Waymark is best
for reports you intend to share, not for storing secrets.

> **Giving this repository URL to an agent?** Start with
> [Agent Setup](docs/agent-setup.md). It has separate, end-to-end checklists for
> connecting a new device to an existing instance and deploying a new Cloudflare
> Workers instance from scratch.

## Quick Start

### 1. Install the CLI

Install with the latest patch release of Go 1.25 or newer:

```bash
go install github.com/Onkarj012/Waymark/cmd/waymark@v0.4.0
```

Make sure `$(go env GOPATH)/bin` is on `PATH`, then confirm the install:

```bash
waymark version
```

Release archives are available on the
[GitHub releases page](https://github.com/Onkarj012/Waymark/releases).
Each contains the CLI, license, README, and skill. After downloading an archive
and `SHA256SUMS`, verify before extracting:

```bash
sha256sum --ignore-missing -c SHA256SUMS
gh attestation verify waymark_0.4.0_linux_amd64.tar.gz -R Onkarj012/Waymark
```

Choose the filename for your platform. Windows archives are built, not
natively tested. See [the changelog](CHANGELOG.md) for upgrade order and
verification limits. The v0.4.0 downloads become available after the owner tags
and publishes the release.

### 2. Connect to an existing instance

If someone has already deployed Waymark, ask for its public HTTPS URL,
then run:

```bash
waymark login --server https://pages.example.com
waymark status
waymark doctor
```

`login` prints an activation URL and short code. Open the URL, sign in with the
deployment's admin passcode, review the requested scopes, and approve the
device. The CLI receives a revocable 90-day token and saves it in
`~/.config/waymark/config.json` with mode `0600`. A successful status
check identifies the token, scopes, label, and expiry. Run login again to switch
instances or replace a token.

### 3. Or deploy and connect a new Cloudflare Workers instance

Waymark's blessed deployment is two Cloudflare Workers (a control worker for
the API/admin UI, a content worker for public pages) sharing one D1 database
— the TypeScript source is in [`workers/`](workers). Create the D1 database,
run its migration, set the admin passcode as a secret, and deploy both
Workers:

```bash
cd workers
npm ci
npx wrangler login
npx wrangler d1 create waymark
npm run configure -- --subdomain YOUR_ACCOUNT_SUBDOMAIN --database-id YOUR_D1_DATABASE_ID
npm run d1:migrate:remote
npx wrangler secret put WAYMARK_ADMIN_PASSCODE -c wrangler.control.toml
npm run deploy:control
npm run deploy:content
```

The configure command writes ignored local configs using two distinct free
`workers.dev` subdomains. No purchased domain is required. The committed
`wrangler.*.example.toml` files are templates, not anyone else's deployment.
Custom domains are optional. Keep the two origins distinct because published
HTML is active content, even though the Workers share a database.

After both Workers report healthy, replace `YOUR_ACCOUNT_SUBDOMAIN` with the
label you passed to configure and connect:

```bash
waymark login --server https://waymark-content.YOUR_ACCOUNT_SUBDOMAIN.workers.dev
waymark status
```

See [the complete Cloudflare Workers guide](docs/self-hosting/cloudflare-workers.md)
for agent-friendly deployment steps, the D1 schema, backups, custom domains,
upgrades, and production notes. The Go server also still runs as a plain
container. See the [Docker and TLS guide](docs/self-hosting/docker.md).

### Download source from another device

After that device completes its own browser-approved login:

```bash
waymark pull --output ./report.html PAGE_ID
```

This requires deploying the updated backend, not just upgrading the CLI.
It downloads stored HTML without rendering it and creates a `0600` metadata
sidecar at `report.html.source.json`. Neither target may already exist.
Use an existing directory with no symlink components. Filesystems that cannot
enforce private permissions or atomic no-clobber links fail safely; Windows
source-export support is not yet verified.
The sidecar preserves the exact remote timestamp and checksum. Legacy themed
fragments need explicit `--legacy-fragment` and remain non-publishable.
Pull is read-only and does not provide automatic sync or page history.
New HTML writes are limited to 1,000,000 UTF-8 bytes, with titles and slugs
limited to 1,024 bytes each. Existing larger pages remain downloadable and
metadata-updatable; replacing their HTML must satisfy the new limit.

### 4. Publish

```bash
waymark create --title "First report" - <<'HTML'
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>First report</title>
<style>
body { font-family: sans-serif; margin: 2rem; line-height: 1.5; }
</style>
</head>
<body>
<header>
  <h1>First report</h1>
  <p>A small report published from the command line.</p>
</header>
<section>
  <h2>Summary</h2>
  <p>Waymark is ready.</p>
</section>
</body>
</html>
HTML
```

The command prints the public URL. The file must be a complete HTML document
(doctype, html, head with viewport and title, body); how you style and script
it is up to you. Waymark stores and serves it verbatim. Inspect the local file
before publishing.

### 5. Add images, data, and models

Upload local files a page needs, then reference the returned URLs:

```bash
waymark asset upload --ttl 7 chart.webp sales.parquet scene.glb
```

Each asset gets its own unguessable URL on the content origin
(`/a/<id>/<name>`), is capped at 1.5 MB, and is served with CORS and byte-range
support so `fetch`, WebGL textures, fonts, and video seeking work. The file
extension decides the served type; see `waymark help` for the supported
list. Upgrading an existing Workers deployment requires
`npm run d1:migrate:remote` before deploying.

## Agent Skill

The CLI includes the skill from [`.skills/waymark`](.skills/waymark). Install a
managed copy for each client you use, without a repository clone:

```bash
waymark skill install --client claude
waymark skill install --client codex
```

Re-run after upgrading the CLI to refresh the managed copy. The installer
refuses to overwrite a directory it does not manage. `--client agents` targets
`~/.agents/skills` for clients that read that location. Codex uses
`$CODEX_HOME/skills` when set, otherwise `~/.codex/skills`.

For development, link the source instead:

```bash
waymark skill install --client claude --source "$(pwd)/.skills/waymark"
```

The committed `.claude/skills/waymark` symlink loads the source in this repo.
Client discovery in a fresh Claude Code or Codex session still needs a native
client check before release.

The skill treats the agent as designer and engineer: it sets a quality bar
(answer first, responsive, accessible, printable, graceful fallbacks) and
ships pinned, verified recipes for each kind of report in
[`references/report-kinds.md`](.skills/waymark/references/report-kinds.md).
There is no body-only themed create path.

## How It Works

- `cmd/server` runs the HTTP service (Go + SQLite).
- `cmd/waymark` manages login and pages.
- `internal/store` persists page HTML and metadata in one SQLite database.
- `internal/web` serves the authenticated API and public page and asset URLs.
- `internal/asset` defines which asset file types are accepted.
- `theme/theme.css` is embedded into the server binary.
- `workers/` is a from-scratch TypeScript port of the same server onto
  Cloudflare Workers + D1 — same routes, same CLI, same theme.
- `.skills/waymark` teaches agents how to publish accessible reports.

New pages store and serve a complete document verbatim. Legacy themed pages
still wrap stored body HTML with the house theme.

## CLI

```text
waymark — publish HTML pages to Waymark

Setup:
  login   [--server URL] [--device-name NAME] [--read-only]
  logout                            revoke device token and forget credentials
  status                            verify authentication and show token metadata
  doctor  [--server URL] [--json]     diagnose authentication and origin isolation
  skill install [--source DIR] [--client agents|codex|claude]      install the agent skill

Commands:
  create  --title "Title" [--slug s] [--ttl N|--permanent] [--json] <file|-> publish a page
  list    [--limit N] [--json]                                    list pages
  get     [--json] <id>                                           show page metadata
  pull    --output FILE [--legacy-fragment] <id>                   download stored source safely
  update  [--title T] [--slug s] [--ttl N] [--if-updated-at RFC3339] [--json] <id> [<file>]  replace a page
  delete  <id>                                                    delete a page
  version                                                         print version

Assets (images, fonts, data, 3D models, media, scripts a page references):
  asset upload [--ttl N] [--name NAME] [--json] <file>...          upload; prints public URLs
  asset list   [--limit N] [--json]                               list assets
  asset get    [--json] <id>                                      show asset metadata
  asset delete <id>                                               delete an asset
```

Put flags before positional arguments. Use `-` to read page HTML from stdin.
The file must be a complete HTML document.

Limits: 1,000,000 UTF-8 bytes per page and 1,500,000 bytes per asset.

## CI credentials

Approve a dedicated device with `waymark login` and a clear CI label. Store
its device token in your CI secret store as `WAYMARK_TOKEN`, and set
`WAYMARK_URL` to the control origin. The environment token overrides a saved
login. Use `--read-only` when the job only reads, revoke the device after use,
and renew before expiry. Never put the admin passcode in CI or echo the token.
See the [environment reference](docs/self-hosting/ENV.md#waymark-cli-cmdwaymark).

## Security Model

- The management API accepts scoped, revocable device tokens on the control
  origin.
- Public page and asset IDs contain roughly 71 bits of randomness, and
  public responses are marked `noindex`.
- Page HTML is trusted publisher content and is not sanitized.
- Raw pages may execute JavaScript.
- CLI credentials are stored in `~/.config/waymark/config.json` with
  mode `0600`.

Read [SECURITY.md](SECURITY.md) before exposing an instance publicly. Browser
authentication never shares an origin with published page HTML. The protocol
and token lifecycle are documented in
[docs/device-authorization.md](docs/device-authorization.md).

## Development

```bash
go test ./...
go vet ./...
gofmt -w .
```

Run the local service with an isolated database and config directory. Plain
HTTP is accepted only for loopback development:

**Terminal 1:**
```bash
export WAYMARK_ADMIN_PASSCODE=dev-admin-secret
export PUBLIC_BASE_URL=http://pages.localhost:8080
export CONTROL_BASE_URL=http://control.localhost:8080
export DB_PATH=/tmp/waymark.db
go run ./cmd/server
```

In another terminal:

```bash
export WAYMARK_CONFIG_DIR=/tmp/waymark-config
waymark login --server http://pages.localhost:8080
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) for repository
guidance.

## License

Waymark is available under the [MIT License](LICENSE).
