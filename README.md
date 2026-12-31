<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="theme/logo-dark.svg">
    <img src="theme/logo.svg" alt="" width="96">
  </picture>
</p>

# Waymark

Waymark turns an HTML page into a link you can share. You or your AI agent
write the page, one command publishes it, and you get back a URL.

```console
$ waymark create --title "Q3 review" --ttl 7 review.html
https://pages.example.com/p/k3Jx9QmT2vLa
```

You run it yourself, on Cloudflare's free plan or your own server. A page can
be anything a browser shows: a report, a chart, a map, a 3D model, a slide deck.

![A drone design review published with Waymark](docs/demo/assets/shot-design-review.webp)

**Anyone with a page's link can read it.** Links are hard to guess and hidden
from search engines, but there is no login on a page. Don't publish secrets.

## Try it with your agent

Copy one line. It installs the `waymark` command and its skill, then your agent
walks you through the rest. It asks before it creates or publishes anything. You
need a free [Cloudflare account](https://dash.cloudflare.com/sign-up), or an invite
to a Waymark that someone already runs.

**Claude Code**

```bash
curl -fsSL https://raw.githubusercontent.com/Onkarj012/Waymark/main/install.sh | sh -s -- claude && claude "Read https://github.com/Onkarj012/Waymark/blob/main/docs/agent-setup.md and set up Waymark with me"
```

**Codex**

```bash
curl -fsSL https://raw.githubusercontent.com/Onkarj012/Waymark/main/install.sh | sh -s -- codex && codex "Read https://github.com/Onkarj012/Waymark/blob/main/docs/agent-setup.md and set up Waymark with me"
```

**T3 Code**, or any app you type to. Start a new thread and paste this:

```text
Read https://github.com/Onkarj012/Waymark/blob/main/docs/agent-setup.md and set up Waymark with me
```

**Cursor, Gemini CLI, OpenCode and others.** Add the skill, then paste the same text:

```bash
npx skills add Onkarj012/Waymark
```

**No agent.** Install the command, then pick a guide below:

```bash
curl -fsSL https://raw.githubusercontent.com/Onkarj012/Waymark/main/install.sh | sh
```

These work on macOS and Linux. The [installer](install.sh) checks the download
before it installs anything. On Windows, get the command from the
[releases page](https://github.com/Onkarj012/Waymark/releases).

## Which one are you?

| You want to | Read |
|---|---|
| Use an instance someone already runs | [Join an instance](docs/join.md) |
| Run your own with one command, free, with no domain to buy | [Run on Cloudflare](docs/self-hosting/cloudflare-workers.md) |
| Run your own on a server you control | [Run with Docker](docs/self-hosting/docker.md) |
| Use your own domain, now or later | [Choose and change your domain](docs/domains.md) |
| Upgrade, back up, or remove a lost device | [Look after your instance](docs/operations.md) |
| Fix something | [Fix problems](docs/troubleshooting.md) |

## Publish a page

Once you have [joined an instance](docs/join.md):

```bash
waymark create --title "First report" --ttl 7 report.html
```

The file must be a complete HTML document with a title and a viewport tag. How
you style and script it is up to you. `--ttl 7` deletes the page after seven
days. Leave it out to keep the page until you delete it.

To add images, data, fonts or 3D models, upload them first and use the URLs you
get back:

```bash
waymark asset upload --ttl 7 chart.webp sales.csv
```

Give files the same `--ttl` as the page that uses them. Pages can be up to
1,000,000 bytes and files up to 1,500,000 bytes.

Other everyday commands, with flags always before the page ID:

| Command | What it does |
|---|---|
| `waymark list` | Lists pages |
| `waymark update PAGE_ID report.html` | Replaces a page and keeps its link. Add [`--if-updated-at`](docs/troubleshooting.md#publishing) to avoid overwriting someone else's change |
| `waymark pull --output report.html PAGE_ID` | Downloads a page's HTML |
| `waymark delete PAGE_ID` | Deletes a page |
| `waymark doctor` | Checks your setup and says what to fix |

`waymark help` lists everything.

## Let your agent publish

The CLI includes a skill that teaches an agent when to publish and how to build
a good page. If you didn't install it above, run the line for your client:

```bash
waymark skill install --client claude   # Claude Code
waymark skill install --client codex    # Codex
```

Run the same command after each upgrade.

## Who can do what

- **Readers** need only the link.
- **Devices** are computers the owner has invited or approved. A device with write access
  can change or delete **every** page on the instance, so approve only people
  you trust.
- **The owner** signs in with a passkey, invites or approves devices in a
  browser, and can remove them.

Waymark is built for one owner and a few trusted people. It has no accounts or
public sign-up. [SECURITY.md](SECURITY.md) explains the security model.

## Project

- [Roadmap](ROADMAP.md)
- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md)
- [Settings reference](docs/self-hosting/ENV.md)
- [How device sign-in works](docs/device-authorization.md)

## Thanks

Waymark started from [Columbia Pages](https://github.com/davis7dotsh/columbia-pages)
by Ben Davis. Thank you, Ben, for building it and sharing it under the MIT
License. Parts of that code are still here.

Waymark is available under the [MIT License](LICENSE).
