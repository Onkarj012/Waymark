# Look after your instance

- [Upgrade](#upgrade)
- [Back up](#back-up)
- [Restore](#restore)
- [Lost access](#lost-access)
- [Lost or stolen computer](#lost-or-stolen-computer)
- [Change the admin passcode](#change-the-admin-passcode)
- [Invite a person](#invite-a-person)
- [Remove a person](#remove-a-person)
- [Shut it down](#shut-it-down)

## Upgrade

Read the [changelog](../CHANGELOG.md) for the new version first. Upgrade the
server before the CLI and skill.

**Cloudflare**, from the `workers/` folder you deployed from:

1. [Back up](#back-up) the database and both `wrangler.*.toml` files.
2. Get the new version, using its tag:

   ```bash
   git fetch --tags
   git switch --detach v0.1.0
   npm ci
   ```

3. Update the tables, then deploy. Keep this order, because new code may need
   the new tables:

   ```bash
   npm run d1:migrate:remote
   npm run deploy:control
   npm run deploy:content
   ```

4. Run `waymark doctor` and open an existing page.

Don't run `configure` with `--subdomain` again. Your config files carry over.

**Docker:** follow [the Docker upgrade steps](self-hosting/docker.md#upgrade).

**Each computer**, after the server:

1. [Install the new CLI](join.md#1-install-the-cli).
2. Run `waymark skill install` again for each client you use.

If you changed files in the installed skill, the refresh stops and names the
file. Move that folder elsewhere, then run it again.

## Back up

**Cloudflare:**

```bash
npx wrangler d1 export waymark --remote --output ~/waymark-backup.sql -c wrangler.control.toml
```

This holds every page and file. Treat it as private. Cloudflare also keeps its
own history of the database, for 7 days on the free plan and 30 on paid plans.

**Know the limit of this file.** Cloudflare refuses to import a page or file
larger than about 100 KB from it, so you can't rely on it to rebuild an
instance. You can still get everything out with SQLite:

```bash
sqlite3 ~/waymark-copy.db < ~/waymark-backup.sql
sqlite3 ~/waymark-copy.db "SELECT html FROM pages WHERE id = 'PAGE_ID'" > page.html
```

Keep the original HTML of any page you can't afford to lose.

**Docker:** follow [the Docker backup steps](self-hosting/docker.md#back-up-and-restore-sqlite).

## Restore

**Cloudflare.** To go back to an earlier moment in the last 7 or 30 days, use
[Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/):

```bash
npx wrangler d1 time-travel restore waymark --timestamp=2026-12-29T09:00:00Z -c wrangler.control.toml
```

This replaces the whole database, so anything published after that moment is
lost. Export a backup first.

**After any restore, on Cloudflare or Docker,** open `/admin/tokens` and remove
again every device you had removed since that moment. A restore brings them
back with working access. Cancel any open invites too, because a used one can come
back. Check `/admin/passkeys` for removed passkeys too. A
restore also brings back deleted pages. If it predates your first passkey, the
passcode signs you in again until you add one.

Waymark keeps no history of a page. To undo one bad update without a restore,
publish your own copy of the file again.

## Lost access

If you have no passkey with you, or it stopped working, make a one-time owner
link.

**Cloudflare**, from the `workers/` folder you deployed from:

```bash
npm run owner-link
```

This uses your Cloudflare sign-in. If it has expired, run `npx wrangler login`
first.

**Docker**, from the folder with `compose.yaml`:

```bash
docker compose exec waymark /app/server owner-link
```

Then:

1. Open the link, unless your browser opened by itself. To print the link on
   Cloudflare, use `npm run owner-link -- --print`.
2. Press **Sign in as owner** within 10 minutes. The link works once.
3. Add a passkey for this device, then remove any you no longer have.

Never share the link. Whoever uses it becomes the owner.

## Lost or stolen computer

1. Open `/admin/tokens` on your control address and sign in.
2. Find the computer by name and choose **Remove**, then confirm. It loses access at
   once. Pages it published stay up.
3. From another computer, look for anything created or changed that you don't
   recognise. In the first list, check `updated_at` as well as the titles:

   ```bash
   waymark list --limit 0 --json
   waymark asset list --limit 0
   ```

4. If you signed in as the owner on that computer, open `/admin/passkeys` and
   remove its passkey. Add another one first if it is your only one.
5. Then [change the admin passcode](#change-the-admin-passcode). That signs out
   every browser, including the one on that computer.

## Change the admin passcode

Do this if someone may have seen it, or to sign out every browser. Once you have
a passkey, you never type the passcode, but Waymark still signs sessions with it.

**Cloudflare:**

```bash
npx wrangler secret put WAYMARK_ADMIN_PASSCODE -c wrangler.control.toml
```

**Docker:** change it in `.env`, then run `docker compose up -d`.

The new passcode signs out every owner session and cancels waiting approvals.
Passkeys keep working. **Approved devices keep working** too, so open
`/admin/tokens` and remove any you don't recognise. Open invites keep working too, so
cancel those you don't need.

## Invite a person

1. Open `/admin/tokens` on your control address.
2. Under **Invite a computer**, type a name and choose the access. Full access can
   change or delete every page.
3. Send the person the command. Use a private message, because whoever runs it first
   gets the access. Waymark shows it only once.
4. Once they have run it, the computer is in your list under the name you chose.

An invite works once and expires after 24 hours. To stop an unused one, choose
**Cancel** under **Open invites**. Make one invite for each computer.

## Remove a person

Remove each of their devices at `/admin/tokens`, and cancel their open invites. Their pages stay up until you
delete them. Waymark doesn't record which device published a page.

## Shut it down

Every shared link stops working, and this can't be undone. Export a backup
first, and check that you can open pages from it as shown in
[Back up](#back-up). On Cloudflare, delete the `waymark-content` and `waymark-control` Workers
and then the `waymark` database in the dashboard. With Docker, stop the
containers and delete the data folder.
