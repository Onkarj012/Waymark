# Run on Cloudflare

This is the recommended way to run Waymark. It works on Cloudflare's free plan,
and you don't need to buy a domain.

You will create one database and two small services, called Workers. One Worker
shows public pages. The other handles sign-in and publishing. They stay on
separate addresses because published pages can run scripts.

## Before you start

- A Cloudflare account.
- Node.js 24. Version 22.19 or newer also works for setup, but three of the
  project's tests fail on it. Versions 18 and 20 don't work.
- The [Waymark CLI](../join.md#1-install-the-cli).
- To use your own domain from the start, read
  [Choose and change your domain](../domains.md) first.

## 1. Get the code and sign in to Cloudflare

```bash
git clone https://github.com/Onkarj012/Waymark.git
cd Waymark
git switch --detach v0.4.0
cd workers
npm ci
npx wrangler login
```

Keep this folder. You will use it to upgrade. Run every command below from
`workers/`.

In the Cloudflare dashboard, open **Workers & Pages** and find your
`workers.dev` subdomain. New accounts choose one there. If yours is
`my-account.workers.dev`, you need the `my-account` part.

## 2. Create the database

```bash
npx wrangler d1 create waymark
```

Copy the `database_id` it prints.

## 3. Write the config

```bash
npm run configure -- --subdomain my-account \
  --database-id 00000000-0000-4000-8000-000000000001
```

Replace both values with yours. To use your own domain, also add `--pages-host`
and `--control-host`.

This writes `wrangler.control.toml` and `wrangler.content.toml`, and prints
your two addresses. Git ignores both files, because they describe your account.
Keep a copy somewhere safe.

## 4. Create the tables

```bash
npm run d1:migrate:remote
```

## 5. Set the admin passcode

Generate a long passcode and save it in your password manager:

```bash
openssl rand -base64 48
```

Then paste it at the prompt:

```bash
npx wrangler secret put WAYMARK_ADMIN_PASSCODE -c wrangler.control.toml
```

If Wrangler offers to create the Worker, say yes. You use this passcode only in
the browser, until you add a passkey. Never give it to an AI agent or commit it.

## 6. Deploy

```bash
npm run deploy:control
npm run deploy:content
```

## 7. Connect this computer

Use the **Pages** address that `configure` printed. If you set your own domain,
that is the one to use, because the free address won't answer:

```bash
waymark login --server https://waymark-content.my-account.workers.dev
```

Open the link it prints, sign in with the passcode, and approve. Then open
`/admin/passkeys` on the control address and add a passkey. After that, the
passcode no longer signs you in. If you get locked out, see
[Lost access](../operations.md#lost-access).

Check everything:

```bash
waymark doctor
```

## 8. Publish a test page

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

Open the URL it prints. The page deletes itself after a day.

You're done. Next, you can [add the agent skill](../join.md#4-add-the-agent-skill),
[let other people join](../join.md), or read how to
[look after your instance](../operations.md).

---

The rest of this page is reference.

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
`api_tokens`, `admin_sessions`, `assets`, `passkeys`, `passkey_challenges`, and
`owner_links` have identical names, types, and
indexes in both backends. Asset bytes live in a BLOB column; each asset is
capped at 1,500,000 bytes so a row stays under D1's 2,000,000-byte limit. One addition exists only in the
Workers schema:

- **`rate_limits`** — the Go server keeps its abuse-rate limiter in an
  in-process map (`internal/web/auth.go`'s `rateLimiter`). Workers isolates
  are ephemeral and not memory-shared across Cloudflare's edge, so the
  Workers port keeps the same fixed-window algorithm but persists counters in
  D1 instead. The hourly cron prunes buckets whose window closed more than a
  day ago, the same way the Go limiter evicts stale entries once its
  in-memory map grows past a size cap.

Timestamps are ISO 8601 strings (millisecond precision) rather than Go's
`RFC3339Nano`; both sort and compare correctly as text, so behavior is
unaffected.
