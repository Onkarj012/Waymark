# Contributing

Thanks for helping. Bug reports, docs fixes and code are all welcome, and
unclear setup steps count as bugs.

- **Found a bug or have an idea?**
  [Open an issue](https://github.com/Onkarj012/Waymark/issues/new/choose).
- **Small fix?** Go straight to a pull request.
- **Larger change?** Open an issue first, so nobody builds something that
  doesn't fit. The [roadmap](ROADMAP.md) shows the direction.
- **Security problem?** Report it privately, as [SECURITY.md](SECURITY.md)
  explains.

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
Contributions are released under the [MIT License](LICENSE). There is nothing
to sign.

## Set up

You need Go 1.25 or newer, and Node.js 24 for `workers/`.

```bash
git clone https://github.com/Onkarj012/Waymark.git
cd Waymark
go test ./...
npm ci --prefix workers
npm test --prefix workers
```

To run a local server, use a throwaway database and config:

```bash
export WAYMARK_ADMIN_PASSCODE=dev-admin-secret
export PUBLIC_BASE_URL=http://pages.localhost:8080
export CONTROL_BASE_URL=http://control.localhost:8080
export DB_PATH=/tmp/waymark.db
go run ./cmd/server
```

In another terminal, use a separate config folder so your real login stays
untouched:

```bash
export WAYMARK_CONFIG_DIR=/tmp/waymark-config
go run ./cmd/waymark login --server http://pages.localhost:8080
```

[AGENTS.md](AGENTS.md) explains the code layout and the rules that must not
break. Read it before changing storage, the API, sign-in or validation. It is
written for people as well as AI agents.

## Before you open a pull request

```bash
gofmt -l cmd internal theme     # should print nothing
go vet ./...
go test ./...
npm run typecheck --prefix workers
npm run typecheck:test --prefix workers
npm test --prefix workers
```

- Keep each pull request to one change.
- Add a test when you fix a bug or change behaviour.
- The Go server and `workers/` do the same job. API changes go in both.
- Update the docs, the skill in `.skills/waymark` and `CHANGELOG.md` when
  behaviour changes.
- For theme changes, look at `theme/demo.html` at phone and desktop widths.
- AI-assisted work is fine. You are responsible for understanding and testing
  it.

## What happens next

Nobody pushes to `main` directly, including the maintainer. The Linux and
Workers checks must pass and review comments must be resolved. Pull requests
are squashed into one commit, so the title should say what changed.

A maintainer adds one type label and any area labels:

| Kind | Labels |
|---|---|
| Type | `bug`, `feature`, `docs`, `maintenance`, `security` |
| Area | `cli`, `server`, `workers`, `skill` |
| Release | `breaking` |

This is a small project, so replies can take a few days.

## Releases

For maintainers. Versions follow `vMAJOR.MINOR.PATCH`. Before 1.0, a breaking
change raises the middle number and a fix raises the last. Published tags never
move. A bad release gets a new version.

1. In a pull request, set the date on the version's `CHANGELOG.md` heading, for
   example `## v0.4.1 (2027-01-15)`. Set the same version in
   `workers/package.json` and in the install commands in the docs.
2. Merge it and wait for the checks on `main`.
3. Tag that commit and push only the tag:

   ```bash
   git switch main
   git pull --ff-only
   git tag -a v0.4.1 -m "Waymark v0.4.1"
   git push origin v0.4.1
   ```

4. Approve the `release` environment when the workflow asks.
5. Read the draft release, then publish it.

The workflow stops if the tag has the wrong form, isn't on `main`, or has no
dated changelog entry.
