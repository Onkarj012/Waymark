# Roadmap

Waymark is for one owner and a few people they trust. These plans can change.
Nothing listed here is built yet unless the [changelog](CHANGELOG.md) says so.

## v0.1.x: prove what we already promise

- Restore a Cloudflare backup that holds large pages and files. Today
  Cloudflare refuses to import them.
- Test simultaneous sign-ins and conflicting updates against a real local D1
  database.
- Run the CLI on Windows in CI.
- Run the [end-to-end scripts](scripts/e2e) in CI on Linux and macOS.
- Warn when a page will outlive its images.
- Create a token on the server without a browser, for CI and Docker.

## v0.2: publish without fiddling

- Publish a page and its local images with one command.
- Keep a small file beside a page's source that remembers its link, so an
  update from any computer stops if someone else changed the page.

## v0.3: easy for other people to run

- A ready-made Docker image with each release.
- A record of which device published each page.

## v1.0: a promise

No new features. Version 1.0 means:

- Commands, JSON output, the API and stored data stay compatible until 2.0.
- Upgrades are tested from every version since v0.1.0.
- At least two people outside the project have set it up from the docs alone.

## Later, if someone needs it

- Page history and restore.
- Search in the owner page.
- Limits on which pages a device can change.

## Not planned

Public sign-up, accounts, billing, private pages with a login, a visual editor,
analytics, and public galleries. They would change who has to be trusted and
how much work it takes to run.

Have a need that isn't here?
[Open a feature request](https://github.com/Onkarj012/Waymark/issues/new/choose).
