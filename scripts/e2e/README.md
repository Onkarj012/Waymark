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
| `smoke.sh` | Go server: startup misconfig errors, host isolation (421), discovery, scripted device approval/denial, status/doctor, create/list/get/update (CAS + 409)/pull/delete, validator, 413, assets (types, headers, ranges, 416, limits), read-only scope, admin revoke, one-time owner link, one-time invite, expiry sweep, token expiry, logout, log redaction |
| `workers-smoke.sh` | Same contract against two local `wrangler dev` Workers sharing one local D1 (parity) |
| `login-browser.mjs` | The owner pages in headless Chrome with a virtual passkey, against either server: owner link, add a passkey, sign in, approve, deny and remove a computer without JavaScript, make, open, use and cancel an invite, passcode refused, recovery. Checks widths down to 320px and 44px targets. Saves screenshots at 1280 and 390px, light and dark. Start the server first; usage is at the top of the file |
| `install-smoke.sh` | `install.sh` against a release built from this checkout: installs the command and skills, refuses a changed download. CI runs it on Linux and macOS |
| `docker-smoke.sh` | Follows the Docker guide with its own `compose.yaml` and `Caddyfile`: build, no root, HTTPS, origin checks, one-time owner link, restart. CI runs it. Needs Docker, `sudo`, and ports 80 and 443 |
| `compat.sh` | Old server + new CLI, in-place Go DB upgrade, old CLI + new server |
| `gen-render-assets.py`, `render-setup.sh`, `kinds.tmpl.html`, `reveal.tmpl.html` | Publishes one fixture page that loads every pinned recipe in `report-kinds.md` and writes pass/fail to `window.__results` |

The scripts approve devices by posting the admin form with `curl` and a
throwaway passcode read from a `0600` file, which works because those instances
have no passkey. That is acceptable only for
disposable loopback instances. Never point them at an owner's instance.
