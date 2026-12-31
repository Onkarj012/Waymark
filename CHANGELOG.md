# Changelog

## v0.4.0 (2026-12-31)

### Added

- Immutable assets for images, fonts, data, models, media, and scripts, with
  CORS, byte ranges, expiry, and a 1,500,000-byte limit. Assets have separate
  IDs and are not deleted with pages.
- `waymark pull` downloads stored HTML with a private source metadata sidecar.
- `waymark doctor` checks authentication, expiry, origin isolation, skill
  installation, and backend asset capabilities. JSON has `schema_version: 1`
  and stable check codes.
- The CLI embeds the agent skill. `waymark skill install --client claude` and
  `--client codex` install managed copies without a clone. Explicit `--source`
  retains source-symlink installation.
- `npm run setup` creates an instance on Cloudflare with one command: database,
  configs, tables, signing key, both Workers, owner link, and this computer's
  access. It can be run again after a failure, and asks before it uses a
  database, Worker or hostname that already exists. `--dry-run` shows the plan and
  `--json` is for agents.
- `npm run configure` accepts `--account-id`, for people with several accounts.
- Free `workers.dev` configuration for two Workers sharing D1, and a Docker
  guide with a non-root Compose override, TLS proxy, and consistent backups.
- `npm run configure` accepts `--pages-host` and `--control-host`. On a new
  instance it sets up your own domain. On an existing one it changes only the
  addresses, backs up both configs, and keeps old links redirecting. `--dry-run`
  previews the change and `--json` prints it for agents.
- Guides for joining an instance, domains, looking after an instance, and fixing
  problems, plus a roadmap, a code of conduct, and issue and PR templates.
- A tag-triggered draft release pipeline for CLI archives on Linux, macOS, and
  Windows, amd64 and arm64, with bundled skill files, checksums, and provenance.
- Passkey sign-in for the owner. Add, list, and remove passkeys at
  `/admin/passkeys`. They work only on the exact control address.
- `waymark login pages.example.com` takes the address as an argument, opens the
  approval page in your browser, and uses this computer's name. It stops if this
  computer is already connected, and removes the access it replaces. New options:
  `--no-browser` and `--force`.
- Invites. The owner makes one on the Devices page, and the other person runs
  `waymark join '<link>'`. It works once, expires after 24 hours, and gives
  read-only or full access. Open invites can be cancelled.
- One-time owner links for first setup and lost access. `npm run owner-link` makes
  one on Cloudflare and `server owner-link` does it for Docker and the Go server.
  A link works once, within 10 minutes.

### Changed

- Device access renews while you use it, and ends after `WAYMARK_TOKEN_TTL_DAYS`
  days unused. Existing devices and CI tokens renew on their next use. A stolen
  token that stays in use no longer runs out, so remove devices you don't
  recognise at `/admin/tokens`, which now shows when each was last used.
- `waymark doctor --json` adds `credential.renewal_days`. `schema_version` is
  still 1. The `credential-expiry` check passes when access renews.
- New owner pages for signing in, approving, devices, and passkeys, with a light and
  a dark look. Errors are pages too. Removing a computer or passkey asks once more.
  The device list shows only devices that have access.
- Signing in opens the Devices page unless you were on your way to another one.
- The admin passcode stops working as a sign-in once you add a passkey. Keep
  `WAYMARK_ADMIN_PASSCODE` set, because it still signs sessions. Connected devices
  and signed-in browsers carry over.
- `configure` warns that passkeys stop working when the control address changes.
- Building from source needs Go 1.26.
- New logo. The favicon follows the light or dark setting.
- New pages require a complete raw HTML document. Validation checks structure
  and permits Tailwind-only pages, linked CSS, CDN scripts, and WebGL without
  requiring an inline `<style>` element. Legacy themed pages remain readable.
- HTML writes are capped at 1,000,000 UTF-8 bytes. Existing larger documents
  remain downloadable and metadata-updatable. Titles and slugs have 1,024-byte
  limits. Replacing legacy HTML converts the page to raw atomically.
- CLI flags must precede positional arguments. Updates support opt-in
  `--if-updated-at` conflict detection; there is no revision history.
- Public pages and assets send `X-Robots-Tag: noindex, nofollow`.
  `/favicon.ico` redirects to `/favicon.svg` on the content origin.
- Discovery advertises additive asset and size-limit capabilities. Older
  backends remain usable for existing commands, with a doctor warning.
- Go forwarded-IP trust now requires `WAYMARK_TRUST_FORWARDED_IP=true`.
  Railway detection no longer enables it automatically. Only valid `X-Real-IP`
  values are honored, and only behind a trusted proxy that overwrites them.
- `ttl_days` is limited to 36,500 for pages and assets. Larger values could
  store an expiry in the past.
- Refreshing a managed skill stops if you edited it or added files.
- CLI version output uses a release build stamp or the Go module version.

### Security

- The Go server keeps rate limits in its database, as the Workers do. Both count
  IPv6 visitors by /64 network.
- Control pages allow one script, one font, and the favicon, all served from the
  control address. Inline and third-party scripts stay blocked.
- Device tokens remain scoped, expiring, revocable, and bound to the control
  origin. The CLI refuses credential forwarding through redirects and
  non-loopback plain HTTP, and identifies itself with a User-Agent.
- Active page HTML remains isolated from administration by distinct origins,
  host-only admin cookies, exact-origin checks, and CSRF protection.
  Asset responses include `nosniff` and a sandbox CSP.

### Upgrading from 0.3.x

Upgrade the server before the CLI and skill. Prepare the server release first,
then follow this order:

1. Pause writers and back up the complete database state and deployment configs.
2. For Workers, check out the new server release and run `npm ci`. Apply
   `npm run d1:migrate:remote` before deploying. This applies
   `0002_assets.sql`, `0003_passkeys.sql`, and `0004_invites.sql`. Without them,
   uploads, sign-in, and the Devices page fail.
3. Deploy both Workers, control then content, and verify health and existing
   pages. For Go, replace and start the server on the backed-up SQLite volume;
   migrations run at startup. Opt in to forwarded IPs explicitly if required.
4. Upgrade the CLI to v0.4.0 and run `waymark status` and `waymark doctor`.
5. Refresh the skill with `waymark skill install --client claude` or
   `waymark skill install --client codex`, then resume writers.

Old CLIs can still publish pages with inline styles to the new server. Old
CLIs and old servers reject style-less pages, so do not refresh the skill first.
New asset commands need the updated backend and migration. Existing valid
device tokens normally survive the upgrade. Keep previous code and a database
backup for rollback; the additive assets table can remain with old code.

### Known verification limits

- Windows binaries are built, not natively tested. Windows source export
  through `pull`, filesystem permissions, and no-clobber behavior need native
  verification. macOS binaries also need native release smoke checks.
- Real D1 atomicity and race behavior are unproven. The fake D1 unit-test
  implementation is sequential; local Wrangler smoke tests do not establish
  concurrent production transaction behavior.
- The Docker guide was tested locally with Caddy's local certificate authority.
  Public DNS and Let's Encrypt certificates were not tested.
- Live Cloudflare deployment, native agent skill discovery, link unfurls,
  downloaded release checksums, and published provenance require owner checks
  after deployment and tagging.
