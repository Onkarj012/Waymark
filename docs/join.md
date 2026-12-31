# Join an instance

Use this when someone already runs Waymark, or when you are adding another
computer to your own instance. You need the instance's address, such as
`https://pages.example.com`.

No instance yet? [Run your own on Cloudflare](self-hosting/cloudflare-workers.md)
with one command. It also connects the computer you run it on, if you do step 1
first.

## 1. Install the CLI

**macOS and Linux.** This downloads the latest release, checks it, and installs it
in `~/.local/bin`:

```bash
curl -fsSL https://raw.githubusercontent.com/Onkarj012/Waymark/main/install.sh | sh
```

To add the agent skill at the same time, end the line with `| sh -s -- claude`,
`| sh -s -- codex`, or both names.

**By hand**, to see each step or pick a version:

```bash
VERSION=0.1.0
OS=$(uname -s | tr '[:upper:]' '[:lower:]')
ARCH=$(uname -m | sed 's/x86_64/amd64/; s/aarch64/arm64/')
BASE=https://github.com/Onkarj012/Waymark/releases/download/v$VERSION
FILE=waymark_${VERSION}_${OS}_${ARCH}.tar.gz

cd "$(mktemp -d)"
curl -fsSLO "$BASE/$FILE"
curl -fsSLO "$BASE/SHA256SUMS"
mkdir -p ~/.local/bin
grep " $FILE\$" SHA256SUMS | shasum -a 256 -c - &&
  tar -xzf "$FILE" -C ~/.local/bin ./waymark
```

The check prints `OK`, and nothing is installed if it fails. If your system has
no `shasum`, use `sha256sum -c -` in its place.

**Windows.** Download the `.zip` from the
[releases page](https://github.com/Onkarj012/Waymark/releases). Windows builds
have not been tested on Windows yet.

**With Go 1.26 or newer:**

```bash
go install github.com/Onkarj012/Waymark/cmd/waymark@v0.1.0
```

Check that it works:

```bash
waymark version
```

If the command is not found, add `~/.local/bin` to your `PATH`. With
`go install`, add `$(go env GOPATH)/bin`.

To also check that GitHub built the file from this repository, run
`gh attestation verify "$FILE" -R Onkarj012/Waymark`.

## 2. Connect

**With an invite.** Use this to join someone else's instance. The owner makes an
invite on the Devices page and sends you a command. Run it with the quotes:

```bash
waymark join 'https://control.example.com/join#...'
```

It works once, within 24 hours. It says what this computer can do, which the owner
chose. Keep the link private: whoever runs it first gets the access. If this
computer is connected to another instance, `join` asks before it switches.

**With approval.** Use this for your own computers, or when you have no invite:

```bash
waymark login pages.example.com
```

This prints a link and a short code, and opens the link in your browser when it
can. If you are the owner, approve there or open the link on your phone. If not,
send the link and code to the owner. The owner signs in, checks the name and
code, and approves. The code lasts ten minutes.

The owner sees this computer's name. To use another one, put
`--device-name "Asha's laptop"` before the address.

Add `--read-only` before the address if this computer should list and download
pages but never change them.

## 3. Check it

```bash
waymark status
waymark doctor
```

`status` should say `authenticated`. You stay connected while you use Waymark.
Access ends after 90 days without use, unless the owner chose another length.
Run `login` again if that happens.

## 4. Add the agent skill

Skip this if you don't use an AI agent. Run the line for your client:

```bash
waymark skill install --client claude
waymark skill install --client codex
```

## Good to know

- Your access lets you change or delete **every** page on the instance, unless
  it is read-only.
- The CLI saves your access in `~/.config/waymark/config.json`. Don't copy that
  file to another computer. Run `login` there instead.
- `waymark logout` ends this computer's access and removes the file.
- To switch to another instance, run `login` with its address, or `join` with an
  invite.
- If this computer is already connected, `login` says so and stops. Use `--force`
  to connect it again. The old access is removed when the new one is saved.

## Use it in CI

Give CI its own access, so you can remove it without touching your computer's.
This example uses GitHub Actions and never prints the token:

```bash
export WAYMARK_CONFIG_DIR=$(mktemp -d)
waymark login --device-name "CI, my-repo" pages.example.com
jq -r .token "$WAYMARK_CONFIG_DIR/config.json" | gh secret set WAYMARK_TOKEN
rm -r "$WAYMARK_CONFIG_DIR"
unset WAYMARK_CONFIG_DIR
```

In the workflow, pass that secret as `WAYMARK_TOKEN` and set `WAYMARK_URL` to
the instance's control address. Never put the admin passcode in CI.

A CI token renews each time a job uses it, so you don't have to replace it on a
schedule. It ends only after 90 days without a run, or when the owner removes it.
Remove it at `/admin/tokens` when you stop using it, or if it may have leaked.
