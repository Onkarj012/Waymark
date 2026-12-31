# AGENTS.md

Guidance for AI agents and human contributors working **on** this codebase.
(For how an agent *uses* the tool to publish pages, see
`.skills/waymark/SKILL.md`.)

## Setup and onboarding

If the user gave you this repository URL to install Waymark, connect a
new device, or deploy a new instance, read
[`docs/agent-setup.md`](docs/agent-setup.md) before exploring the implementation.
It separates the existing-instance and first-deployment paths, identifies the
owner-only browser steps, and defines the verification required before setup is
complete.

## What this is

**Waymark** is a small self-hosted service for publishing shareable HTML
pages and getting back a public link. A page can be anything a browser can
render: a written report, a data dashboard, a Tailwind-styled comparison, a
Mermaid diagram, a map, a Three.js scene, a slide deck. It's designed to be
driven by an AI agent through the `waymark` CLI, and it deliberately does not
constrain how capable models style or build pages.

Pieces:
- a **Go HTTP server** (scoped-token JSON API + public page and asset views),
- **SQLite** storage with page HTML and asset bytes stored inline (one file,
  no blob store),
- a **`waymark` CLI** the agent calls,
- a **house theme** (`theme/theme.css`) still used for legacy themed reads and
  `theme/demo.html`,
- an **agent skill** that teaches agents when and how to publish, with
  recipes for each kind of report.

## Data flow

```
owner browser ──▶ passkey or owner link ──▶ control origin /activate ──▶ scoped device token
                                                     │
agent uploads local files ──▶ waymark asset upload ──▶ control origin /api/assets ──▶ server
agent writes complete HTML ──▶ waymark create ──▶ control origin /api/pages ──▶ server
                                                                           │
                                                SQLite (HTML + asset bytes) │
browser ◀── content origin /p/{id} and /a/{id}/{name} (public) ◀── served verbatim ┘
```

**New pages are raw only.** Create requires explicit `raw:true` and a complete
HTML document (doctype, html, head with viewport and title, body). Styling and
scripting are the publisher's choice: inline CSS, Tailwind's browser build,
linked stylesheets, CDN libraries, WebGL. **Assets** are immutable files a
page references (images, fonts, data, 3D models, media, scripts), each with its
own unguessable ID, served at `/a/{id}/{name}` on the content origin. A **legacy themed** page stores only body content;
the server still wraps it (`Hosted` in `internal/render`) inside
`<main class="page">` and links `/theme.css`. Replacing a legacy themed page's
HTML converts it atomically to raw.

## Repo layout

| Path | What |
|---|---|
| `cmd/server/main.go` | server entrypoint: config, expiry sweeper, graceful shutdown |
| `cmd/server/owner_link.go` | `server owner-link`: makes a one-time owner link in the server's database |
| `cmd/waymark/main.go` | CLI commands (`create`/`list`/`get`/`update`/`delete`/`login`/…) |
| `cmd/waymark/asset.go` | `waymark asset upload/list/get/delete` |
| `cmd/waymark/join.go` | `waymark join`: exchanges an invite for a device token |
| `cmd/waymark/config.go` | CLI token storage and server/token resolution |
| `internal/asset/asset.go` | asset contract: name rules, extension → Content-Type table, size limit |
| `internal/render/render.go` | raw complete-document validator and legacy hosted wrapper |
| `internal/store/store.go` | SQLite persistence; `Page`/`Meta` models; CRUD + expiry sweep |
| `internal/store/assets.go` | asset persistence (bytes inline as BLOB) + expiry sweep |
| `internal/web/server.go` | host gating, scoped auth, legacy themed rendering, JSON handlers |
| `internal/web/assets.go` | asset API handlers and public serving (ranges, CORS, sandbox CSP) |
| `internal/web/admin.go` | owner pages: sign-in, device approval, device tokens, control CSP |
| `internal/web/invites.go` | one-time invites: make, cancel, the `/join` page, and `/api/auth/join` |
| `internal/web/owner-pages.html`, `owner_pages.go` | HTML and wording of the owner pages. `workers/src/owner-pages.ts` holds the same in TypeScript |
| `internal/web/owner.css`, `overpass.woff2` | stylesheet and font of the owner pages; the Workers port embeds these same files |
| `internal/web/passkeys.go` | passkey sign-in and management, one-time owner links |
| `internal/web/sign-in.js` | the only script on control pages; the Workers port embeds this same file |
| `internal/store/passkeys.go` | passkeys, single-use challenges, owner-link hashes |
| `internal/browser/browser.go` | opens a link in the local browser; used by `waymark login` and `server owner-link` |
| `internal/store/ratelimit.go` | request limits; `workers/src/ratelimit.ts` runs the same statement |
| `internal/web/id.go` | unguessable base62 page IDs (crypto/rand) |
| `theme/theme.css` | **the** house stylesheet (source of truth) |
| `theme/theme.go` | embeds `theme.css` and `favicon.svg` |
| `theme/favicon.svg` | favicon for both servers; follows the light or dark setting |
| `theme/logo.svg`, `theme/logo-dark.svg` | logo for light and dark backgrounds |
| `theme/demo.html` | standalone design preview linked to the source CSS |
| `.skills/waymark/SKILL.md` | how the agent uses the tool (source of truth) |
| `.skills/waymark/references/report-kinds.md` | pinned, verified recipes per report kind (charts, maps, 3D, slides, …) |
| `.claude/skills/waymark` | symlink → `../../.skills/waymark` so Claude Code loads the skill in-repo |
| `docs/` | user guides, one per reader: `join.md`, `self-hosting/`, `domains.md`, `operations.md`, `troubleshooting.md`. `agent-setup.md` only points to them, so change a step in its guide |
| `scripts/e2e/` | end-to-end scripts for throwaway local instances |
| `Dockerfile` | container build (self-host anywhere that runs a container) |
| `workers/scripts/setup.mjs` | `npm run setup`: creates or continues an instance on Cloudflare. Reuses `configure.mjs` and `owner-link.mjs` |
| `workers/` | Cloudflare Workers + D1 port of the server (TypeScript); a from-scratch, drop-in replacement the `waymark` CLI also talks to unchanged — see `workers/` and [`docs/self-hosting/cloudflare-workers.md`](docs/self-hosting/cloudflare-workers.md) |

## Build, run, test

```bash
go mod tidy                       # resolve deps + go.sum
go test ./... && go vet ./...     # test + vet everything
go build -o bin/server ./cmd/server
go build -o bin/waymark ./cmd/waymark
```

Run locally:

```bash
PUBLIC_BASE_URL=http://pages.localhost:8080 \
CONTROL_BASE_URL=http://control.localhost:8080 \
WAYMARK_ADMIN_PASSCODE=dev-admin-secret \
WAYMARK_TOKEN_TTL_DAYS=90 \
DB_PATH=/tmp/cp.db PORT=8080 ./bin/server
```

Device tokens end after 90 days unused; the explicit TTL above makes that local
development behavior visible.

End-to-end smoke test (server must be running on :8080):

```bash
export WAYMARK_CONFIG_DIR=/tmp/cp-cfg     # isolate from your real login
./bin/waymark login --no-browser pages.localhost:8080
# Open the printed URL, sign in with dev-admin-secret, and approve the device.
cat > /tmp/smoke.html <<'HTML'
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Smoke</title>
<style>body { font-family: sans-serif; }</style>
</head>
<body>
<h1>Hi</h1>
<p>It works.</p>
</body>
</html>
HTML
./bin/waymark create --title "Smoke" /tmp/smoke.html   # prints the URL
./bin/waymark list
```

Inspect the local complete HTML file before publishing. There is no offline
`preview` command and no `--raw` flag; create always publishes a raw document.

Tests cover CLI credential handling, storage lifecycle and permissions, API
authentication, raw-document validation, asset upload/serving/ranges/expiry,
public framing and noindex headers, and page/asset-path log redaction. Add focused regression tests alongside behavior changes.

## Conventions & invariants — read before changing things

- **Standard library first.** The server uses only stdlib, `modernc.org/sqlite`,
  and `go-webauthn/webauthn` for passkeys. The Workers port's one runtime
  dependency is `@simplewebauthn/server`.
  The CLI uses only the standard library.
- **`modernc.org/sqlite` is pure Go on purpose.** Do **not** swap in
  `mattn/go-sqlite3` — it needs cgo and would break the `CGO_ENABLED=0` static
  Docker build.
- **The `go` directive is `1.26`**, which `go-webauthn` needs. The Dockerfile build image must be at least
  that version (`golang:1.26-alpine`). If a dependency bumps it, bump the image
  too.
- **New writes are raw-only.** Create requires `raw:true` and a complete
  document (doctype, html, head, viewport meta, title, body). House-theme
  links and `data-plan-profile` are rejected. `raw:false` is never accepted.
  Legacy themed pages remain readable and metadata-updatable; replacing their
  HTML converts them to raw. `/theme.css` stays for those legacy reads.
- **Do not constrain how pages are built.** The validator checks document
  structure only. Never require a particular stylesheet, framework, or markup
  vocabulary; capable models should be free to use Tailwind, CDN libraries,
  WebGL, and anything else a browser runs. Put guidance in the skill, not in
  validation.
- **Assets are immutable and type-allowlisted.** The file extension decides the
  served Content-Type (`internal/asset/asset.go`; mirrored byte-for-byte in
  `workers/src/assets.ts`). HTML is deliberately not an asset type, so pages go
  through the document validator. Each asset is capped at 1,500,000 bytes to fit
  D1's 2,000,000-byte row limit. Asset responses carry
  `Access-Control-Allow-Origin: *`, `nosniff`, and a `sandbox` CSP so a
  directly opened SVG cannot run script. Assets are not tied to pages.
- **Public responses are `noindex`.** Pages and assets send
  `X-Robots-Tag: noindex, nofollow` so a leaked link is not search-indexed.
- **The theme lives in exactly one place: `theme/theme.css`.** It's embedded into
  the binary and served at `/theme.css`. `theme/demo.html` links the source file
  directly, so visual previews cannot drift from the embedded stylesheet.
- **Page and asset IDs are public and unguessable** (12 base62 chars,
  crypto/rand). The scoped credential protects the *API*, not viewing — anyone
  with a link can view a page or asset.
- **Auth uses scoped device tokens.** The control origin hosts APIs, owner
  sessions, approval, and revocation; the content origin hosts `/p/{id}`,
  `/a/{id}/{name}`, and `/theme.css`. Both origins and the admin passcode are required at startup.
- **Owner sign-in is passkey or owner link.** The RP ID is the exact control
  hostname, and user verification is required. The passcode signs in only while no
  passkey exists, checked on the server. `WAYMARK_ADMIN_PASSCODE` stays the HMAC
  key, so don't rename it. The last working passkey can't be removed.
- **Limits and one-time claims check inside the write.** In the Workers port, put
  the condition in the `INSERT`, `UPDATE`, or `db.batch()`, never in an earlier
  `SELECT`. Every sign-in goes through `signIn` in the store, which also replaces
  the session secret.
- **Owner links are spent by POST, never by GET**, so link previews can't use one
  up. The secret stays after `#` and only its hash is stored.
- **`npm run setup` decides from real state**, never a progress file. It must not
  replace a config or a signing key, and `--yes` must not cover using a database,
  Worker or hostname that already exists. The key goes to Wrangler through stdin
  only. Without a terminal it never asks and never makes an owner link.
- **Setup and owner-link call Wrangler only through `wranglerCommand`**, which picks
  the top-level environment and refuses another API or sign-in address. After the owner
  says yes, setup looks again and stops if anything changed.
- **Setup tests use only the fake Wrangler** in `workers/test/setup-fixture`, with an
  empty `HOME`. Never let a test or script run account commands with the real one.
- **Control pages run one script**, `/admin/sign-in.js`, allowed by its full URL in
  the CSP. No inline script or style, no third-party script, no front-end build step.
  The CSP also allows fonts from the same origin and `/favicon.svg`, nothing more.
- **Device tokens renew on use.** Each use moves the expiry to now plus
  `WAYMARK_TOKEN_TTL_DAYS`, written at most once a day. The conditions live in the
  `UPDATE` (`UseAPIToken`, `useApiToken`): never shorten an expiry, never revive a
  revoked or expired token.
- **Invites are spent by POST, never by GET**, and give a normal device token. Only an
  owner session can make, list, or cancel them. The token INSERT checks the expiry
  and runs in one transaction with the DELETE that spends the invite.
- **Names come from other people.** On owner pages, show one only through
  `shownName` and inside `<bdi>`.
- **A person never gets an unstyled page on the control origin.** Use `s.problem`, or
  `problemPage` in the Workers port. `/api/` keeps JSON.
- **`waymark login` prints before it opens a browser**, and opens only a link on
  the discovered control origin, never through a shell. Tests replace
  `openBrowser`, and scripts pass `--no-browser`.
- **CLI credentials** are saved by device login to
  `~/.config/waymark/config.json` (mode `0600`). The server URL resolves
  by **flag → env → config**; tokens resolve by **environment token → saved
  token**. Never log or print credentials. The CLI refuses non-loopback plain
  HTTP.
- **Published HTML is active content.** Never collapse `CONTROL_BASE_URL` and
  `PUBLIC_BASE_URL` into one origin. Host gating and host-only admin cookies are
  security boundaries, not deployment conveniences.

## Common tasks

- **Change the owner pages** → edit `internal/web/owner.css` or both copies of the
  HTML, run `npm run generate:theme` in `workers/`, then `scripts/e2e/login-browser.mjs`
  against both servers. A changed font needs a new file name.
- **Change the look of legacy pages** → edit `theme/theme.css`, reopen `theme/demo.html` to
  inspect, rebuild the server (it re-embeds). Everything is driven by the CSS
  variables at the top of the file.
- **Add an API endpoint** → register the route in `NewConfigured()` (`internal/web/server.go`),
  write the handler, and wrap it with `s.auth(...)` and the narrowest scope it
  requires. Return JSON via `s.writeJSON` / `s.writeErr`.
- **Add a CLI command** → add a `case` in the `main()` switch, a `cmdX` function,
  and a line in `usage()` (`cmd/waymark/main.go`).
- **Add an asset type** → add the extension to both `internal/asset/asset.go`
  and `workers/src/assets.ts`, extend both tests, and list it in the skill's
  Assets section. Never add `html`/`htm`.
- **Keep the Go server and Workers in step** → any API, header, limit, or
  validation change lands in both, with matching error strings and tests.
  D1 schema changes are new numbered files in `workers/migrations/`.
- **Add a stored field** → update the schema in `migrate()` and the `Page`/`Meta`
  structs + `Create`/`Get`/`Save`/`List` in `internal/store/store.go`, then the
  API request/response structs in `internal/web/server.go`, then the CLI.

## Gotchas

- Don't commit secrets. `.env` and the SQLite files (`*.db`, `-wal`, `-shm`) are
  gitignored; the CLI's `config.json` lives outside the repo.
- Upgrading a Workers deployment needs `npm run d1:migrate:remote` before
  deploying. `0002_assets.sql` adds assets, `0003_passkeys.sql` adds sign-in, and
  `0004_invites.sql` adds invites.
- SQLite uses WAL mode. Back up the complete database state during a write
  pause instead of copying only the main `.db` file.

## Deploy

Cloudflare Workers + D1 is the blessed path: two Workers (control + content)
sharing one D1 database, each on its own domain — see `workers/` and
[`docs/self-hosting/cloudflare-workers.md`](docs/self-hosting/cloudflare-workers.md)
for `npm run setup`, the manual steps, and the expiry-sweep cron trigger.

The Go server also still runs as a container via the `Dockerfile` for anyone
self-hosting outside Cloudflare: mount a volume at `/data` (the image sets
`DB_PATH=/data/waymark.db`), attach distinct content and control domains, and
set the auth variables.
