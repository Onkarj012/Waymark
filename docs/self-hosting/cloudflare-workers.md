# Run on Cloudflare

This is the recommended way to run Waymark. It works on Cloudflare's free plan,
and you don't need to buy a domain.

One command creates a database and two small services, called Workers. One Worker
shows public pages. The other handles sign-in and publishing. They stay on
separate addresses because published pages can run scripts.

## Before you start

- A Cloudflare account.
- Node.js 24. Version 22.19 or newer also works for setup, but three of the
  project's tests fail on it. Versions 18 and 20 don't work.
- To publish from this computer, the [Waymark CLI](../join.md#1-install-the-cli).
  You can also add it later.
- To use your own domain from the start, read
  [Choose and change your domain](../domains.md) first.

## Set it up

```bash
git clone https://github.com/Onkarj012/Waymark.git
cd Waymark
git switch --detach v0.4.0
cd workers
npm run setup
```

The command:

1. Installs its dependencies, and opens Cloudflare's sign-in page if you aren't
   signed in.
2. Asks for your `workers.dev` subdomain, and links to the page that shows it.
3. Shows what it will create and in which account, then asks once.
4. Creates the database, both config files, the tables and a random signing key,
   and deploys both Workers. You never see or save the key.
5. Waits until both addresses answer.
6. Opens a one-time owner link in your browser. Press the button and add a passkey.
7. Connects this computer, if the CLI is installed.

To use your own domain, add both names:

```bash
npm run setup -- --pages-host pages.example.com --control-host control.example.com
```

Keep the `Waymark` folder. You will use it to upgrade. Also keep a copy of
`workers/wrangler.control.toml` and `workers/wrangler.content.toml` somewhere
safe. Git ignores them, because they describe your account.

## If it stops

Run the command it prints. Setup looks at what is already there and does what is
missing. Until the instance has a passkey, a connected computer, a page or a file,
it also deploys both Workers again, because a failed deploy can look finished. It
never replaces a config file or a signing key.

If the account or the configs change while setup waits for your answer, it stops
and changes nothing. Don't run setup twice at the same time. It checks for a
signing key right before it stores one, but a key that appears in the second or
two after that check would be replaced.

If your account already has a database or Worker with the same name, setup
names it and waits for you to type `yes`. If the account already runs Waymark,
setup changes nothing and tells you how to connect to it.

## Publish a test page

```bash
cat > /tmp/waymark-test.html <<'HTML'
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Waymark test</title>
</head>
<body>
<h1>It works</h1>
</body>
</html>
HTML
waymark create --title "Waymark test" --ttl 1 /tmp/waymark-test.html
```

Open the URL it prints. The page deletes itself after a day. If something looks
wrong, run `waymark doctor`.

You're done. Next, you can [add the agent skill](../join.md#4-add-the-agent-skill),
[let other people join](../join.md), or read how to
[look after your instance](../operations.md).

---

The rest of this page is reference.

## Setup options

| Option | What it does |
|---|---|
| `--subdomain my-account` | Gives your `workers.dev` subdomain, so setup doesn't ask |
| `--pages-host`, `--control-host` | Use your own hostnames. Give both |
| `--account ID` | Picks the Cloudflare account, if you have several |
| `--dry-run` | Shows the plan and changes nothing |
| `--yes` | Skips the question about creating things |
| `--use-existing` | Agrees to use a database, Worker or hostname that already exists. `--yes` doesn't cover this |
| `--no-login` | Doesn't connect this computer |
| `--json` | Prints one JSON object and never asks. For scripts and agents |

Without a terminal, setup never waits for an answer. It stops and names the
missing option. It also never makes an owner link there, because whoever sees
the link can become the owner.

With your own hostnames and no terminal, setup also needs `--use-existing`.
Cloudflare then replaces any DNS record or Worker already on those names without
asking, so check first that nothing else uses them. In a terminal, Cloudflare's
tool asks you. The plan lists every hostname in your configs, also the old ones
that redirect after a domain change. Setup stops if it can't read a route.

Setup works on the Workers named in the configs, even if `CLOUDFLARE_ENV` or
`WRANGLER_CI_OVERRIDE_NAME` is set. It stops if one of these could send Wrangler or
your Cloudflare sign-in to another address: `CLOUDFLARE_API_BASE_URL`,
`CF_API_BASE_URL`, `WRANGLER_API_ENVIRONMENT`, `CLOUDFLARE_COMPLIANCE_REGION`,
`WRANGLER_AUTH_DOMAIN`, `WRANGLER_AUTH_URL`, `WRANGLER_TOKEN_URL` or
`WRANGLER_REVOKE_URL`. It checks the environment, and the `.env` files in
`workers/`. `npm run owner-link` does the same.

## Set it up by hand

These are the steps `npm run setup` runs. Run them from `workers/`, in this order:

```bash
npm ci
npx wrangler login
npx wrangler d1 create waymark
npm run configure -- --subdomain my-account \
  --database-id 00000000-0000-4000-8000-000000000001
npm run d1:migrate:remote
openssl rand -base64 48 | npx wrangler secret put WAYMARK_ADMIN_PASSCODE -c wrangler.control.toml
npm run deploy:control
npm run deploy:content
npm run owner-link
waymark login waymark-content.my-account.workers.dev
```

Use your own subdomain, and the `database_id` that `d1 create` prints. If you
have several Cloudflare accounts, add `--account-id` to `configure`, and set
`CLOUDFLARE_ACCOUNT_ID` before `d1 create`.

## Free hosting limits

Checked against Cloudflare's official documentation on November 9, 2026:

- [Workers Free limits](https://developers.cloudflare.com/workers/platform/limits/)
  include 100,000 requests per account per day, shared by the two Workers and
  other Workers in that account, and 10 ms CPU per HTTP request. Daily request
  allowance resets at midnight UTC; exceeding it returns Error 1027. The
  Free-plan Cron CPU limit is also 10 ms, so monitor expiry-sweep failures as
  data grows.
- [D1 Free pricing](https://developers.cloudflare.com/d1/platform/pricing/)
  includes 5 million rows read and 100,000 rows written per day, and 5 GB total
  storage per account. Queries fail when daily quotas are exhausted. Page
  views and database-backed abuse limits consume this allowance too; it is not
  a quota of 100,000 published pages.
- [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) include
  500 MB per Free database and 7 days of Time Travel recovery on Free, compared
  with 30 days on Paid. Keep independent backups.

Free does not mean unlimited capacity or guaranteed availability. Monitor
usage and failures, and review current limits before relying on it. Cloudflare
[recommends routes or custom domains for production](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)
and describes `workers.dev` as intended for personal or hobby projects that
are not business-critical. Paid usage and domain registration can add costs;
this setup does not switch your account's billing plan.

## Address security

The two default addresses are different origins, but browsers treat them as the
same site. So are pairs such as `pages.example.com` and `control.example.com`.
`SameSite` cookies alone don't separate them.

Waymark also uses host-only `__Host-` cookies over HTTPS, exact origin checks,
CSRF tokens, and refuses requests sent to the wrong address with HTTP 421. Keep
all of these. Never put a proxy in front that merges the two addresses.

## Expired pages

The control Worker runs once an hour to delete expired pages, files, sign-ins
and tokens. `wrangler.control.toml` already sets this up. Expired pages stop
loading on time even if this job is late.

## Trusting a proxy in front of Cloudflare

By default, both Workers use Cloudflare's edge-verified `CF-Connecting-IP`
header to key abuse-rate limits — the Workers equivalent of the Go server
reading the raw TCP peer address. If you additionally run something in front
of Cloudflare that overwrites the true client IP, set
`WAYMARK_TRUST_FORWARDED_IP = "true"` in `wrangler.control.toml`'s `[vars]`
and ensure that upstream proxy sets `X-Real-IP` to the genuine client address.
Leave it `"false"` (the default) for a standard Cloudflare-fronted deployment.

## Schema notes

`workers/migrations/` mirrors `internal/store/store.go`'s `migrate()`
column-for-column and index-for-index: `pages`, `device_authorizations`,
`api_tokens`, `admin_sessions`, `assets`, `passkeys`, `passkey_challenges`,
`owner_links`, `invites`, and `rate_limits` have identical names, types, and indexes in both
backends. Asset bytes live in a BLOB column; each asset is capped at 1,500,000
bytes so a row stays under D1's 2,000,000-byte limit.

The hourly cleanup deletes `rate_limits` rows a day after their window started.

Timestamps are ISO 8601 strings (millisecond precision) rather than Go's
`RFC3339Nano`; both sort and compare correctly as text, so behavior is
unaffected.
