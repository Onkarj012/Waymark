# Agent setup

For an AI agent asked to set up Waymark from this repository. The guides below
hold the commands. This page says which one to follow, what only the owner may
do, and when you are finished.

The guides use the `waymark` command. If it isn't there, look in
`~/.local/bin/waymark`. Once the user has picked a path, install it with the skill
for the agent you are:

- **Claude Code**, or **Codex** with `codex` at the end. On macOS and Linux:

  ```bash
  curl -fsSL https://raw.githubusercontent.com/Onkarj012/Waymark/main/install.sh | sh -s -- claude
  ```

- **Any other agent.** Leave out `-s -- claude`, then run
  `npx skills add Onkarj012/Waymark`.

## 1. Pick the path

Ask the user which applies, unless they already said. Ask one question at a
time.

| Situation | Follow |
|---|---|
| An instance exists and this computer needs access | [Join an instance](join.md) |
| No instance yet | [Run on Cloudflare](self-hosting/cloudflare-workers.md). It is free and needs no domain |
| No instance yet, and the user wants their own server | [Run with Docker](self-hosting/docker.md) |
| An instance exists and its address should change | [Choose and change your domain](domains.md) |
| An instance exists and needs an upgrade | [Look after your instance](operations.md#upgrade) |

For a new Cloudflare instance, ask whether they want their own domain. Default to
the free addresses. Clone the release as the guide shows, into a folder the owner
will keep, because upgrades need it. Then, from `workers/`:

1. Run `npm ci`, then `npm run -s setup -- --dry-run --json`. If `ok` is `false`,
   `error` says what is missing. Ask the owner for it, add it to the command, and
   run it again.
2. Show the owner `account` and `plan`, and get a yes.
3. Run the same command with `--yes` in place of `--dry-run`. If it fails, `next`
   is the command to run.
4. Give the owner the commands in `owner_steps`. They run `npm run owner-link`
   themselves, in their own terminal.

If the output has `needs_yes`, something with the same name already exists. Show
the owner every line. Add `--use-existing` only if they agree to it.

## 2. Leave these to the owner

- **The signing key**, `WAYMARK_ADMIN_PASSCODE`. On Cloudflare, setup makes it and
  shows it to nobody. Never ask for it, print it, or replace it.
- **Owner links.** Never run `npm run owner-link` or `server owner-link` yourself.
  Whoever sees the link can become the owner. `npm run setup` doesn't make one
  when it runs without a terminal, so don't give it one.
- **Browser approvals**, both `wrangler login` and `waymark login`. Give the
  owner the link and wait. Both commands print a link and then keep running, so
  start them in the background, read the link from the output, and leave them
  running until the owner approves. `waymark login` prints its link and code
  before it opens a browser. Give the owner both. Add `--no-browser` if the owner
  is not at this computer.
- **Invites.** Only the owner makes them, in the browser. An invite link is a
  secret until it is used. Ask the owner to run `waymark join` themselves. If they
  give you the link, use it only in that command, and never repeat it or save it.
- **Permission.** Get a yes before you create Cloudflare resources, deploy,
  change a domain, or publish a page.

## 3. Protect what is there

- Before changing an existing checkout, run `git status --short --branch` and
  keep any local changes.
- Keep existing `workers/wrangler.control.toml` and `wrangler.content.toml`.
  They describe a live instance. `npm run setup` never changes them. To change addresses, run `configure` with
  `--dry-run --json` first and show the result. Use `--force` only when the
  owner asks to replace the files.
- Keep the two addresses separate.
- Never print the contents of `~/.config/waymark/config.json`.

## 4. Finish

Setup is complete when all of these are true:

- `waymark status` says `authenticated` and shows the expected scopes.
- `waymark doctor` reports no failures.
- For a new or changed instance, `/healthz` returns 200 on both addresses, and
  `/api/pages` on the pages address returns 421.
- For a new instance, a one-day test page opens in a browser, after the owner
  approves publishing it.
- For a changed domain, an old page link lands on the new address.

Report the instance address, device name, scopes, and test page link. Leave out
tokens and the signing key.
