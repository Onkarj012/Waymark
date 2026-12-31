# Security Policy

## Reporting a Vulnerability

Use GitHub private vulnerability reporting for this repository. Do not open a
public issue containing exploit details, credentials, unlisted page URLs, or
deployment configuration.

Include the affected version, deployment assumptions, reproduction steps,
impact, and any suggested mitigation.

## Supported Versions

Only the latest `v0.4.x` release is supported. There is no response-time SLA.

## Content Trust Model

Waymark stores and serves publisher-supplied HTML. It does not sanitize
HTML, and raw pages may contain JavaScript. Treat publishing
credentials as trusted-code-authority for the page origin.

Public page URLs are unguessable but are not access control. Anyone with a URL
can view the page. Do not publish secrets or information that requires identity-
based authorization.

The management API uses scoped device tokens that renew on use and end after a
set time without use, 90 days by default. **A stolen token that stays in use does
not run out by itself, so the owner has to remove it.** Check "Last used" at
`/admin/tokens` and remove any device you don't recognise or no longer use. This
includes tokens stored in CI.

The owner signs in on the control origin with a passkey or a one-time owner link.
The deployment admin passcode signs the owner in only until the first passkey
exists, and stays the key that signs sessions. It is never returned to the CLI.
Use HTTPS outside loopback development and rotate the passcode after suspected
exposure.

Whoever can write to the database can become the owner. On Cloudflare that is
anyone with D1 write access to the account. With the Go server it is anyone who
can run commands on the host or in the container. Treat an unused owner link
like a password.

Treat an unused invite link like a password too. Whoever uses it first gets the
access that the owner chose. It works once, expires after 24 hours, and can be
cancelled at `/admin/tokens`. If the wrong person used it, the invite's name is in
the device list. Remove it there. An invite never gives owner access.

## Browser Authentication

Browser sessions, approval cookies, administrative UI, and device tokens are
accepted only on `CONTROL_BASE_URL`. Active published HTML is served only from
`PUBLIC_BASE_URL`. The server rejects requests sent to the wrong or an unknown
host with HTTP 421. See [`docs/device-authorization.md`](docs/device-authorization.md).

The free Workers setup uses
`waymark-control.<account>.workers.dev` and
`waymark-content.<account>.workers.dev`. These are different origins but
same-site siblings under the account's subdomain. Passkeys are bound to the full
control hostname, so neither the content Worker nor another account's Worker can
request them. Sibling custom hosts such
as `control.example.com` and `pages.example.com` are also same-site.
`SameSite` cookies alone do not protect administration from active HTML on a
sibling host. Keep HTTPS host-only `__Host-` admin cookies without a `Domain`
attribute, exact control-origin validation and CSRF tokens on admin posts,
and host gating. The control CSP allows one script, `/admin/sign-in.js`, fonts from the
control origin, and one image, the favicon. Never merge these hosts behind one public origin or forward
control credentials to the content Worker.

See the [Workers setup guide](docs/self-hosting/cloudflare-workers.md#address-security)
for the free hostname model, quota limits, and Cloudflare's production guidance.

## Deployment

- For the Go container, mount persistent storage at `/data`.
- Use a unique, high-entropy `WAYMARK_ADMIN_PASSCODE`.
- Set distinct HTTPS `PUBLIC_BASE_URL` and `CONTROL_BASE_URL` origins.
- For Go, back up the complete SQLite volume consistently, including WAL state.
  For Workers, back up the shared D1 database and check Time Travel retention.
  After any restore, revoke again the devices you had removed.
- Keep real `workers/wrangler.control.toml` and `workers/wrangler.content.toml`
  configs ignored and local. Share only sanitized `.example.toml` templates.
  Preserve existing configs before upgrades; do not overwrite custom routes or
  database bindings with free setup defaults. Ignore rules do not erase Git
  history. Database IDs are deployment metadata, not API credentials.
- Do not bake `.env`, databases, credentials, or local build output into images.
- The Go server honors `X-Real-IP` only when `WAYMARK_TRUST_FORWARDED_IP`
  is the literal `true`. Enable it only behind a trusted proxy that overwrites
  that header and prevents direct access. Otherwise rate limits use the raw
  network peer. Workers use Cloudflare's edge-verified `CF-Connecting-IP` by
  default, with the same explicit opt-in for an `X-Real-IP` override.
