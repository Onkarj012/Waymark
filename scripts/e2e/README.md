# End-to-end scripts

Run these before a release. They use only throwaway instances on your own
machine and never touch a real deployment. They need Bash, `jq`, and GNU `stat`,
`timeout`, and `ps`, so on macOS they need GNU stand-ins. Read the output: a script
prints `FAIL` for a failed check but may still exit with status 0.

Layout assumed: scratch root `/tmp/wm-release`, binaries in
`/tmp/wm-release/bin` (`server`, `waymark`, and for `compat.sh`
`server-main`/`waymark-main` built from `origin/main`), a clean copy of the
repo at `/tmp/wm-release/clean` with `npm ci` done in `workers/`.

| Script | What it covers |
|---|---|
| `smoke.sh` | Go server: startup misconfig errors, host isolation (421), discovery, scripted device approval/denial, status/doctor, create/list/get/update (CAS + 409)/pull/delete, validator, 413, assets (types, headers, ranges, 416, limits), read-only scope, admin revoke, one-time owner link, expiry sweep, token expiry, logout, log redaction |
| `workers-smoke.sh` | Same contract against two local `wrangler dev` Workers sharing one local D1 (parity) |
| `login-browser.mjs` | Owner sign-in in headless Chrome with a virtual passkey, against either server: owner link, add a passkey, sign in, approve a device, passcode refused, recovery. Saves screenshots in light, dark, and phone width. Start the server first; usage is at the top of the file |
| `compat.sh` | Old server + new CLI, in-place Go DB upgrade, old CLI + new server |
| `gen-render-assets.py`, `render-setup.sh`, `kinds.tmpl.html`, `reveal.tmpl.html` | Publishes one fixture page that loads every pinned recipe in `report-kinds.md` and writes pass/fail to `window.__results` |

The scripts approve devices by posting the admin form with `curl` and a
throwaway passcode read from a `0600` file, which works because those instances
have no passkey. That is acceptable only for
disposable loopback instances. Never point them at an owner's instance.
