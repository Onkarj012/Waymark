# Release gate harness (local only)

Reference scripts used for the 2026-11-13 release-gate run recorded in
[`../v0.4.0-release-plan.md`](../v0.4.0-release-plan.md). They run only
against throwaway loopback instances. They never touch a real deployment.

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
