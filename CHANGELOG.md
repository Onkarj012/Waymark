# Changelog

## v0.1.0 (2026-12-31)

The first release. Waymark turns an HTML page into a link you can share, and you
run it yourself.

### Publishing

- `waymark create`, `update`, `pull`, `list` and `delete`. A page is a complete
  HTML document of up to 1,000,000 bytes, served exactly as you wrote it.
- `waymark asset upload` for images, fonts, data, 3D models, media and scripts, up
  to 1,500,000 bytes each. Files have their own expiry, and deleting a page
  doesn't delete them.
- `--ttl` deletes a page or file after a number of days. `--if-updated-at` stops an
  update that would overwrite someone else's change. Older versions aren't kept.
- Pages and files ask search engines not to list them. Anyone with the link can
  read them.
- An agent skill for Claude Code and Codex, installed with `waymark skill install`.

### Running it

- Cloudflare's free plan, with `npm run setup`. One command creates everything, asks
  first, and can be run again after a failure. No domain is needed.
- Your own server, with Docker or the Go binary, and SQLite.
- `npm run configure` moves an instance to your own domain and keeps old links
  working.
- `waymark doctor` checks an instance and says what to fix.

### Signing in and sharing access

- The owner signs in with a passkey: a fingerprint, face, device PIN, phone or
  security key. A one-time owner link covers first setup and lost passkeys.
- `waymark login` connects one of your own computers. The owner compares a code
  and approves it in a browser.
- Invites connect someone else's computer with one command, `waymark join`. They
  work once and expire after 24 hours.
- Access is read-only or full. It renews while it is used, ends after 90 days
  without use, and can be removed at any time. A stolen login that stays in use
  doesn't run out, so remove computers you don't recognise.

### Security

- Published pages run on a different address from sign-in and the API, and each
  address refuses the other's requests. [SECURITY.md](SECURITY.md) explains why.
- The database stores only hashes of access tokens, owner links and invites.
- Release downloads have checksums and proof that GitHub built them from this
  repository.

### What hasn't been tested

- A brand-new setup on a real Cloudflare account. An existing instance was upgraded
  on Cloudflare, and setup itself was tested against a stand-in.
- Many people using the same instance at the same moment on Cloudflare.
- The command on Windows. It is built for Windows but has not been run there.
- The Docker guide with public DNS and Let's Encrypt certificates. CI follows the
  guide with certificates that Caddy signs itself.

### If you ran Waymark before this release

Earlier code called itself 0.3 or 0.4 and was never released. Pages, connected
computers and settings carry over. Back up first, then follow
[Upgrade](docs/operations.md#upgrade), and update the server before the command
and the skill.
