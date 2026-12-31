# Device Authorization

Waymark implements owner-approved device authorization for the `waymark`
CLI. An agent receives a scoped, revocable token and never holds an owner
credential.

## Security Boundary

Published HTML is active publisher-controlled content. Themed content is not
sanitized, and raw pages may execute JavaScript. Every device-enabled deployment
therefore needs two different origins routed to the same service:

```text
CONTROL_BASE_URL  admin login, activation UI, JSON API
PUBLIC_BASE_URL   public pages and theme
```

The server host-gates both surfaces. Device tokens and the host-only admin
cookie are accepted only on the control origin. Public content is served only
on the content origin. Unknown or misdirected hosts receive HTTP 421. `/healthz`
works on every host for platform health checks.

## Owner Sign-In

The owner signs in on the control origin in one of three ways. Each starts a
30-day session in that browser.

- **Passkey.** Bound to the exact control hostname, never a parent domain, so a
  published page can't ask for it. User verification (fingerprint, face, or PIN)
  is required. Add and remove passkeys at `/admin/passkeys`. The last one that
  works can't be removed until another is added.
- **Owner link.** `npm run owner-link` in `workers/`, or `server owner-link` for
  the Go server, makes a link that works once within 10 minutes. The secret sits
  after `#`, so it never reaches a server log. Opening the page doesn't use the
  link up. Pressing its button does. The database keeps only a SHA-256 hash.
- **Passcode.** `WAYMARK_ADMIN_PASSCODE` signs the owner in only while no passkey
  exists. After that the server refuses it, even when it is right. It stays the
  signing key, so existing sessions and device tokens carry over.

Every sign-in replaces the session cookie, so one copied from before it stops
working. Waymark pages already open in other tabs have to be reloaded.

A passkey challenge is random, lasts 5 minutes, belongs to one session, and is
deleted by the first attempt that uses it.

## CLI Flow

```bash
waymark login pages.example.com
```

1. The CLI reads `/.well-known/waymark` from either configured origin.
2. It generates a 256-bit device secret and requests a ten-minute grant.
3. It prints the activation URL and an eight-character user code, then opens the
   URL in a browser.
4. The owner opens the control URL, signs in as above, reviews the device label and
   scopes, then approves or denies it.
5. The CLI polls at the server-provided interval and saves the returned token.

A bare host means HTTPS, or HTTP for loopback names. `--server` takes the same
address. Flags go before the address:

- `--device-name` sets the approval label. The default is the computer's name.
- `--read-only` requests only `pages:read`. The default is
  `pages:read pages:write`.
- `--no-browser` only prints the URL. The CLI also doesn't open a browser over
  SSH, without a display, or in CI. The URL is not a secret: approving it needs
  the owner's sign-in.
- `--force` connects again. Without it, the CLI stops if the saved token already
  works on this instance with the same scopes.

The CLI opens the URL only if it is on the control origin from discovery, and
never through a shell. When a login replaces a token for the same instance, the
CLI saves the new token first, then revokes the old one.

Polling uses `authorization_pending`, `slow_down`, `access_denied`, and
`expired_token` responses. Grants are single-use; approval and token issuance
are committed atomically, so concurrent or replayed polls cannot mint a second
token.

## Tokens And Sessions

A device token ends after 90 days without use. Configure a value from 1 through
365 with `WAYMARK_TOKEN_TTL_DAYS`. Using a token moves its end to that many days
from now. The server writes this at most once a day per token, or every 12 hours
when the setting is 1, so "Last used" can lag by a day. Renewal never shortens an
expiry and never revives a revoked or expired token.

**The trade-off:** a stolen token that stays in use does not run out by itself.
The owner has to revoke it at `/admin/tokens`, which shows when each device was
last used and when unused access ends.

`GET /api/auth` returns `renewal_days`. Servers without it have fixed expiries.
`waymark status` reports the credential kind, label, scopes, and how long access
lasts. `waymark logout` attempts server-side revocation and
always removes the local config, even when the service is unreachable.

The admin UI lists active and revoked tokens at `/admin/tokens`. Owner sessions
last 30 days and use an opaque database-backed, host-only, `HttpOnly`,
`SameSite=Strict` cookie. Production cookies are `Secure`. Every state-changing
form requires an HMAC CSRF token bound to the session and an exact control-origin
`Origin` header.

The database stores only SHA-256 hashes of high-entropy device and API secrets.
User-code, source, and session lookup values use HMAC-SHA256 keyed by
`WAYMARK_ADMIN_PASSCODE`. Changing it invalidates pending codes and sessions, but
not passkeys, owner links, or device tokens.

## Abuse Controls

- Device grants expire after 10 minutes.
- Polling begins at 5 seconds and progressively slows premature clients.
- Creation, polling, code lookup, passcode and passkey sign-in, owner links, and
  passkey changes are rate limited. The counts are in the database, so a restart
  doesn't reset them. If one can't be read, the request is refused.
- Limits count each IPv4 address, and each /64 network for IPv6.
- Pending grants are capped per source and per instance.
- The CSP allows one script by its full address, `/admin/sign-in.js` on the
  control origin. Inline and third-party scripts are blocked.
- At most 256 browsers that haven't signed in keep a session. A new one replaces
  the oldest, so visitors can't use up the sessions the owner needs.
- Control responses are non-cacheable and include a restrictive CSP,
  `Referrer-Policy: same-origin`, framing protection, and MIME sniffing
  protection.

## Local Development

Use distinct loopback hostnames without editing `/etc/hosts`:

```text
PUBLIC_BASE_URL=http://pages.localhost:8080
CONTROL_BASE_URL=http://control.localhost:8080
```

Plain HTTP is accepted only for `localhost`, `*.localhost`, and IP loopback
origins. Production origins must use HTTPS. Passkeys work on `*.localhost` names
but not on IP addresses.
