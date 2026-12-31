# End-to-end scripts

Run these before a release. They use only throwaway instances on your own
machine and never touch a real deployment. They need Bash, `jq`, and GNU `stat`
and `timeout`, so on macOS they need GNU coreutils. Read the output: a script
prints `FAIL` for a failed check but may still exit with status 0.

Layout assumed: scratch root `/tmp/wm-release`, binaries in
`/tmp/wm-release/bin` (`server`, `waymark`, and for `compat.sh`
`server-main`/`waymark-main` built from `origin/main`), a clean copy of the
repo at `/tmp/wm-release/clean` with `npm ci` done in `workers/`.

| Script | What it covers |
|---|---|
| `smoke.sh` | Go server: startup misconfig errors, host isolation (421), discovery, scripted device approval/denial, status/doctor, create/list/get/update (CAS + 409)/pull/delete, validator, 413, assets (types, headers, ranges, 416, limits), read-only scope, admin revoke, expiry sweep, token expiry, logout, log redaction |
| `workers-smoke.sh` | Same contract against two local `wrangler dev` Workers sharing one local D1 (parity) |
| `compat.sh` | Old server + new CLI, in-place Go DB upgrade, old CLI + new server |
| `gen-render-assets.py`, `render-setup.sh`, `kinds.tmpl.html`, `reveal.tmpl.html` | Publishes one fixture page that loads every pinned recipe in `report-kinds.md` and writes pass/fail to `window.__results` |

The scripts approve devices by posting the admin form with `curl` and a
throwaway passcode read from a `0600` file. That is acceptable only for
disposable loopback instances. Never point them at an owner's instance.
