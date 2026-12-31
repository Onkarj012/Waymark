# Fix problems

Start with this. It checks your setup and names what is wrong:

```bash
waymark doctor
```

## Installing

**`command not found: waymark`**
The folder holding the CLI isn't on your `PATH`. Add `~/.local/bin`, or
`$(go env GOPATH)/bin` if you used `go install`, then open a new terminal.

**The agent doesn't use the skill**
Start a new session after installing it. Then check that you ran
`waymark skill install` with the right `--client`.

**`refusing to overwrite existing file or symlink`**
The skill was installed as a link to a source checkout. Remove the link, then
run the command again.

**`refusing to overwrite unmanaged directory`**
A `waymark` skill folder that the CLI didn't create is already there. Move it
elsewhere and run the command again.

**`refusing to refresh the skill at ...`**
You changed a file in the installed skill, so the CLI kept it. Move that folder
elsewhere, then run the command again.

## Signing in

**`no server configured` or `not logged in`**
This computer hasn't joined an instance. Run `waymark login` with the instance's
address, such as `waymark login pages.example.com`.

**`server 401: unauthorized` or `device token authentication failed`**
The owner removed this computer, or it wasn't used for 90 days (or the time the
owner chose). Run `waymark login` with the address again.

**`This computer is already connected`**
The saved access still works, so there is nothing to do. To replace it, run
`waymark login --force` with the address.

**`WAYMARK_TOKEN is set, so other commands would ignore this login`**
That variable overrides the saved login. Run `unset WAYMARK_TOKEN`, then log in
again. If it comes back in a new terminal, remove it from your shell profile.

**`WAYMARK_URL is set to another address`**
That variable overrides the saved address. Run `unset WAYMARK_URL`, then run the
invite command again. The invite still works.

**`this invite was already used, was cancelled, or has expired`**
An invite works once, within 24 hours. Ask the owner for a new one. If you didn't use
it, tell them: they should remove that computer from their Devices page.

**`that is not a whole invite link`**
Copy the whole command from the owner, with the quotes around the link.

**The browser doesn't open during `waymark login`**
Open the printed link yourself, on any device where the owner can sign in. The
CLI doesn't open a browser over SSH, in CI, or without a display.

**`this computer's old access could not be removed`**
The new login worked. The owner can remove the older entry at `/admin/tokens`.

**`server 308`, `server returned HTTP 308`, or `saved token belongs to a different control origin`**
The instance moved to a new address. Ask the owner for it, then run
`waymark login` with the new one.

**`device authorization expired`**
The code lasts ten minutes. Run `waymark login` again and approve it sooner.

**`The passcode no longer signs you in`**
You have added a passkey, so only passkeys and owner links work now. See
[Lost access](operations.md#lost-access).

**The browser offers no passkey, or says it didn't work**
The passkey may be on another device, or made for an older control address. See
[Lost access](operations.md#lost-access).

**The owner page says there were too many attempts**
Wait 15 minutes. If it happens to everyone at once on Docker, the server is
probably seeing one address for all visitors. See the `X-Real-IP` line in the
[Docker guide](self-hosting/docker.md).

**`refusing to send credentials over plain HTTP`**
Use the `https://` address. Plain HTTP works only for local development.

## Publishing

**`is not a complete HTML document`**
The file needs a doctype, `<html>`, `<head>` with a `<title>` and a viewport
tag, and `<body>`.

**`put flags before positional arguments`**
Move options ahead of the file or page ID: `waymark create --title "A" --ttl 7 a.html`.

**`this device has read-only scope`**
This computer joined with `--read-only`. Run `waymark login` with
the address again, without that option.

**An update fails with HTTP 409**
Someone changed the page after you downloaded it. Pull the current version into
a new file, add your changes, and update again.

**An update replaced someone else's change**
A plain `waymark update` always overwrites. To stop when the page has changed,
pass the `updated_at` value that `waymark pull` saved beside the file:

```bash
waymark update --if-updated-at "2026-12-31T09:00:00Z" PAGE_ID report.html
```

**The page works but its images are gone**
Files expire on their own schedule. Upload them again with the same `--ttl` as
the page, then update the page with the new URLs.

## Running an instance

**`misdirected request` or HTTP 421**
The address doesn't match the config. Pages open on the pages address, and
sign-in and the API use the control address. Check `PUBLIC_BASE_URL` and
`CONTROL_BASE_URL`. On Cloudflare they must match in both files.

**`server misconfigured: WAYMARK_ADMIN_PASSCODE is required`**
The signing key is missing. On Cloudflare, run `npm run setup` from `workers/`. It
adds what is missing. With Docker, check `.env`.

**`npm run setup` stopped**
Run the command it printed. See
[If it stops](self-hosting/cloudflare-workers.md#if-it-stops).

**Pages work but uploads or sign-in fail after an upgrade**
A new table is missing. Run `npm run d1:migrate:remote` from `workers/`.

**A new domain shows a security error**
The certificate may still be on its way. Wait a few minutes. If it continues,
check that the domain is active in the same Cloudflare account.

**Old links stopped working after a domain change**
The old address must stay in the config. See
[Keep old links working](domains.md#keep-old-links-working).

**Error 1027**
The Cloudflare account has used its free requests for the day. They reset at
midnight UTC. See the
[free limits](self-hosting/cloudflare-workers.md#free-hosting-limits).

## Still stuck?

[Open an issue](https://github.com/Onkarj012/Waymark/issues/new/choose) with
your `waymark version`, how you run the server, and what `waymark doctor`
printed. Remove page links and addresses you want to keep private. Never paste
a token or the passcode.

For a security problem, follow [SECURITY.md](../SECURITY.md) instead.
