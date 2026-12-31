# Choose and change your domain

Every instance has two addresses:

| Address | Used for | Example |
|---|---|---|
| Pages | The links you share | `pages.example.com` |
| Control | The API and owner sign-in | `control.example.com` |

They must be different. Published pages can run scripts, so they must never
share an address with owner sign-in.

## Which should I use?

| | Free `workers.dev` | Your own domain |
|---|---|---|
| Cost | Nothing | The price of the domain |
| Good for | Trying Waymark, personal use | Links that must last, work use |
| Looks like | `waymark-content.my-account.workers.dev` | `pages.example.com` |
| If you leave Cloudflare | The links stop working | You can take the domain with you |

If you plan to share permanent links and already own a domain, set it up first.
Otherwise start free. You can move later, and old links keep working.

With Docker you always use your own names. Any DNS name you control works.

## Use your own domain on Cloudflare

You need a domain that is active in the same Cloudflare account as your
Workers. If yours isn't there yet, follow Cloudflare's guide to
[add a site](https://developers.cloudflare.com/fundamentals/manage-domains/add-site/).
You don't need to create DNS records or certificates, because Cloudflare makes
both when you deploy.

Pick two names that have no DNS record yet. Cloudflare refuses a name that
already has a CNAME.

### On a new instance

Add both names to the `configure` command in step 3 of the
[Cloudflare guide](self-hosting/cloudflare-workers.md):

```bash
npm run configure -- --subdomain my-account \
  --database-id 00000000-0000-4000-8000-000000000001 \
  --pages-host pages.example.com --control-host control.example.com
```

### Move an existing instance

Run these from `workers/`, in the checkout you deploy from.

1. Preview the change. This writes nothing:

   ```bash
   npm run configure -- --pages-host pages.example.com \
     --control-host control.example.com --dry-run
   ```

2. Run the same command without `--dry-run`. It saves a backup beside each
   config and changes only the addresses.
3. Deploy both Workers:

   ```bash
   npm run deploy:control
   npm run deploy:content
   ```

4. Open an old link. It should land on the new address.
5. If the control address changed, your passkeys stop working, because each one
   is tied to the address it was made for. Run `npm run owner-link`, sign in, and
   add a new passkey. You can then remove the old ones. If you move back, the old
   ones work again.
6. If the control address changed, sign in again on every computer. Saved
   access only works with the address it was made for, and the CLI doesn't
   follow redirects. Send the new address to anyone who uses the instance:

   ```bash
   waymark login --server https://pages.example.com
   ```

7. Update `WAYMARK_URL` and `WAYMARK_TOKEN` in any CI that uses them, then
   revoke the old devices at `/admin/tokens` on the control address.

A new certificate can take a few minutes. Until it is ready, the new address
may show a security error.

You can change one address at a time by passing only `--pages-host` or only
`--control-host`.

### Keep old links working

The command turns each old address into a redirect, however many times you move.
This works while both of these stay true:

- The Workers still exist, with their old addresses left in the config.
- You still own the old domain, if it was a custom one.

### Go back

Run the command again with the old names. For the free addresses, those are
`waymark-content.my-account.workers.dev` and
`waymark-control.my-account.workers.dev`. Then deploy again. Links shared
since the move will redirect too.

Restore the backup files only if you haven't deployed the change yet. They
don't know about the new address, so links that use it would stop working.

## Change your domain with Docker

1. Point the new DNS names at your server.
2. Change `PUBLIC_BASE_URL`, `CONTROL_BASE_URL` and the health check's `Host`
   in `compose.yaml`.
3. Replace the names in your `Caddyfile`, and add a redirect for the old pages
   address:

   ```caddyfile
   old-pages.example.com {
       header Access-Control-Allow-Origin *
       redir https://pages.example.com{uri} 308
   }
   ```

   The `header` line lets existing pages keep loading data and fonts from
   their old file links.
4. Apply it:

   ```bash
   docker compose up -d
   docker compose restart caddy
   ```

5. Open an old link.
6. If the control address changed, your passkeys stop working. Run
   `docker compose exec waymark /app/server owner-link`, sign in, and add a new
   passkey. Then sign in again on every computer.

## For agents and scripts

`configure` never deploys and never prompts when `--json` is set. Use `-s` so
npm prints only the JSON:

```bash
npm run -s configure -- --pages-host pages.example.com \
  --control-host control.example.com --dry-run --json
```

| Field | Meaning |
|---|---|
| `ok` | `false` on failure, with the reason in `error` and exit code 1 |
| `changed` | `false` when the configs already match, so a repeat run is safe |
| `dry_run` | `true` when nothing was written |
| `files` | Each config's `path`, `backup`, and the lines `removed` and `added` |
| `redirects` | Each old address and where it now goes |
| `warnings` | What stops working, such as passkeys after a control address change |
| `next` | The commands to run next, in order |

Show the owner the dry run before writing, and get approval before you deploy.
If `error` says to edit the file by hand, the config has settings this command
won't guess about. Leave it as it is and show the owner.
