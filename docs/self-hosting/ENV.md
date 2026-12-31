# Settings reference

Complete reference for every environment variable, secret, and binding read
by Waymark, across all four runtime surfaces: the Go server, the Cloudflare
Workers control worker, the Cloudflare Workers content worker, and the
`waymark` CLI.

For a copy-pasteable starting point for the Go server and CLI, see
[`.env.example`](../../.env.example) at the repo root. For the full
Cloudflare Workers setup walkthrough, see
[`cloudflare-workers.md`](cloudflare-workers.md).

## Go server (`cmd/server`)

Source: `cmd/server/main.go`.

| Variable | Required? | Default | How to set | Notes |
|---|---|---|---|---|
| `WAYMARK_ADMIN_PASSCODE` | **Required** | none — server exits with `WAYMARK_ADMIN_PASSCODE is required` if empty | env | Signs the owner in to the control origin until the first passkey exists, then is refused as a sign-in. Always the key that signs sessions and codes, so keep it set. Never reaches the CLI. Generate with `openssl rand -base64 48`. |
| `PUBLIC_BASE_URL` | **Required** | none | env | Origin that serves published pages, e.g. `https://pages.example.com`. Must differ from `CONTROL_BASE_URL` (enforced at startup). |
| `CONTROL_BASE_URL` | **Required** | none | env | Origin that serves the API and admin UI, e.g. `https://control.example.com`. Must differ from `PUBLIC_BASE_URL`. |
| `WAYMARK_TOKEN_TTL_DAYS` | Optional | `90` | env | Days a device stays connected without use. Each use moves the end to this many days from now. Lowering it does not shorten access that already lasts longer. Must parse as an integer in `1..365` or the server exits at startup. |
| `WAYMARK_TRUST_FORWARDED_IP` | Optional | `"false"` | env | Only the literal string `"true"` enables trusting a valid `X-Real-IP` for rate-limit keying. Set it only when a trusted reverse proxy overwrites that header with the genuine client address; otherwise the server uses the TCP peer address. |
| `DB_PATH` | Optional | `./waymark.db` | env | Path to the SQLite database file (pure-Go SQLite, no CGo). On Railway or similar, point this at a mounted persistent volume. |
| `PORT` | Optional | `8080` | env | TCP port the HTTP server listens on. |
| `SSH_CONNECTION`, `DISPLAY`, `WAYLAND_DISPLAY` | Optional | unset | set by your system | Read only by `server owner-link`, to decide whether to open a browser or print the link. |
| `RAILWAY_ENVIRONMENT_ID` | Optional | unset | env | Injected by Railway. It does not change forwarded-IP trust; use `WAYMARK_TRUST_FORWARDED_IP` to opt in. |

`server owner-link` reads `DB_PATH` and `CONTROL_BASE_URL`. Give it the same values
as the running server.

## Cloudflare Workers — control worker

Source: `workers/wrangler.control.toml`, `workers/src/types.ts` (`ControlEnv`), `workers/src/config.ts`.
Config file: `workers/wrangler.control.toml`.

| Variable/Binding | Required? | Default | How to set | Notes |
|---|---|---|---|---|
| `WAYMARK_ADMIN_PASSCODE` | **Required** | none — `loadControlConfig` throws `WAYMARK_ADMIN_PASSCODE is required` | **secret**, made by `npm run setup` or `wrangler secret put` | Same semantics as the Go server. Must never go in `[vars]` or be committed. |
| `PUBLIC_BASE_URL` | **Required** | none | `[vars]` in `wrangler.control.toml` | Must match the content worker's `PUBLIC_BASE_URL` and differ from `CONTROL_BASE_URL`. |
| `CONTROL_BASE_URL` | **Required** | none | `[vars]` in `wrangler.control.toml` | Must match the content worker's `CONTROL_BASE_URL` and differ from `PUBLIC_BASE_URL`. |
| `WAYMARK_TOKEN_TTL_DAYS` | Optional | `90` | `[vars]` in `wrangler.control.toml` | Days a device stays connected without use. Each use moves the end to this many days from now. Lowering it does not shorten access that already lasts longer. String in the TOML (e.g. `"90"`); parsed to an integer and validated to `1..365`. |
| `WAYMARK_TRUST_FORWARDED_IP` | Optional | `"false"` | `[vars]` in `wrangler.control.toml` | Only the literal string `"true"` enables it. Set `"true"` only if you run something in front of Cloudflare that overwrites the true client IP; that upstream must set `X-Real-IP` to the genuine client address. |
| `WAYMARK_LEGACY_HOSTS` | Optional | none | `[vars]` in `wrangler.control.toml` | Written for you by `npm run configure` when you [change your domain](../domains.md). Comma-separated bare hostnames this worker used to live on (e.g. its `*.workers.dev` host after moving to a custom domain). Requests on a legacy host get a 308 redirect to `CONTROL_BASE_URL` with the path and query preserved. Entries must not be URLs and must not equal either canonical host. Workers-only — the Go server has no equivalent. |
| `DB` (D1 binding) | **Required** | none | `[[d1_databases]]` block, `database_id` field | Both workers must bind the **same** D1 database. See the [Cloudflare guide](cloudflare-workers.md#set-it-up-by-hand). |

## Cloudflare Workers — content worker

Source: `workers/wrangler.content.toml`, `workers/src/types.ts` (`BaseEnv`).
Config file: `workers/wrangler.content.toml`.

The content worker never handles admin credentials by design (it must not
share trust with the control worker), so it only needs the two shared
origins and the D1 binding — it does **not** read
`WAYMARK_ADMIN_PASSCODE`, `WAYMARK_TOKEN_TTL_DAYS`, or
`WAYMARK_TRUST_FORWARDED_IP`.

| Variable/Binding | Required? | Default | How to set | Notes |
|---|---|---|---|---|
| `PUBLIC_BASE_URL` | **Required** | none | `[vars]` in `wrangler.content.toml` | Must match the control worker's value. |
| `CONTROL_BASE_URL` | **Required** | none | `[vars]` in `wrangler.content.toml` | Must match the control worker's value. |
| `WAYMARK_LEGACY_HOSTS` | Optional | none | `[vars]` in `wrangler.content.toml` | Same semantics as the control worker's entry, but redirects to `PUBLIC_BASE_URL`. Keeps previously shared page links working after a domain move. |
| `DB` (D1 binding) | **Required** | none | `[[d1_databases]]` block, `database_id` field | Same database as the control worker. |

## `waymark` CLI (`cmd/waymark`)

Source: `cmd/waymark/config.go`, `cmd/waymark/device_login.go`.

| Variable | Required? | Default | How to set | Notes |
|---|---|---|---|---|
| `WAYMARK_URL` | Optional | none — falls back to the server URL saved by `waymark login` in `config.json` | env | Overrides the saved server URL for a single invocation. Precedence: `--server` flag > `WAYMARK_URL` env > saved config. |
| `WAYMARK_TOKEN` | Optional | none — falls back to the device token saved by `waymark login` | env | Overrides the saved device API token. Precedence: `WAYMARK_TOKEN` env > saved config. |
| `WAYMARK_CONFIG_DIR` | Optional | `$XDG_CONFIG_HOME/waymark`, else `~/.config/waymark` | env | Directory holding `config.json` (server URL + device token, written with `0600`/`0700` permissions). |
| `XDG_CONFIG_HOME` | Optional | unset | env | Standard XDG base-directory var. Only consulted if `WAYMARK_CONFIG_DIR` is unset. |
