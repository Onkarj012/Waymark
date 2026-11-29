# Self-host with Docker and Caddy

These Docker, Compose, TLS, backup, and restore commands are unverified in the
release environment, where Docker is unavailable. Review them on a disposable
host before using them with live data. The repository Dockerfile is unchanged.

You need Docker Compose, two DNS names pointing to your host, and inbound ports
80 and 443 for Caddy. This example uses `pages.example.com` and
`control.example.com`. Replace both throughout. Keep the two origins distinct.

## Build and prepare storage

From the repository at `v0.4.0`:

```bash
docker build -t waymark:v0.4.0 .
mkdir -p data
chmod 700 data
sudo chown 10001:10001 data
```

Create `.env` outside the checkout, mode `0600`, with
`WAYMARK_ADMIN_PASSCODE` set to a unique secret from your password manager.
Never commit it or print it in logs.

Save this `compose.yaml` beside that `.env` and the `data` directory:

```yaml
services:
  waymark:
    image: waymark:v0.4.0
    user: "10001:10001"
    restart: unless-stopped
    environment:
      PORT: "8080"
      DB_PATH: /data/waymark.db
      PUBLIC_BASE_URL: https://pages.example.com
      CONTROL_BASE_URL: https://control.example.com
      WAYMARK_ADMIN_PASSCODE: ${WAYMARK_ADMIN_PASSCODE:?set in .env}
      WAYMARK_TRUST_FORWARDED_IP: "true"
    volumes:
      - ./data:/data
    healthcheck:
      test: ["CMD", "wget", "-q", "-O", "/dev/null", "--header=Host: control.example.com", "http://127.0.0.1:8080/healthz"]
      interval: 30s
      timeout: 5s
      retries: 3
  caddy:
    image: caddy:2-alpine
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
      - caddy-config:/config
volumes:
  caddy-data:
  caddy-config:
```

The user override runs Waymark without root. The host directory must remain
writable by UID 10001. The health check is a Compose override, so it does not
require a Dockerfile change. Keep port 8080 private to the Compose network.

Save this `Caddyfile`:

```caddyfile
pages.example.com, control.example.com {
    reverse_proxy waymark:8080 {
        header_up X-Real-IP {remote_host}
    }
}
```

Caddy obtains TLS certificates and preserves the original Host header. It
replaces `X-Real-IP` with the network peer. Only enable
`WAYMARK_TRUST_FORWARDED_IP=true` when this trusted proxy is the sole path to
Waymark. If another proxy sits in front of Caddy, configure that trust boundary
before enabling the override. Never accept a client-supplied IP header as proof.

## Start and verify

```bash
docker compose up -d
curl --fail https://control.example.com/healthz
curl --fail https://pages.example.com/healthz
curl -s -o /dev/null -w '%{http_code}\n' https://pages.example.com/api/pages
curl -s -o /dev/null -w '%{http_code}\n' https://control.example.com/p/abcdefghijkl
waymark login --server https://pages.example.com
waymark doctor
```

Both health checks must return 200. The two wrong-origin requests must return
421. Approve the device through the control-origin browser UI. Publish an
approved one-day smoke page and confirm it opens on the content origin.

## Back up and restore SQLite

Pause publishing jobs and stop Waymark to make a consistent backup of the
whole directory, including any WAL and SHM files. Treat backups as credentials.

```bash
(
  set -e
  docker compose stop waymark
  umask 077
  sudo tar -czf - data > waymark-backup.tar.gz
  docker compose start waymark
)
```

The shell creates the archive as your user with private permissions; `sudo`
lets tar read UID 10001's directory. If any command fails, the subshell stops.
If backup fails after shutdown, keep writers paused, remove the incomplete
archive, and fix the error before restarting Waymark.

To test restoration on a disposable copy, stop its Waymark service, extract the
backup into its empty data directory, preserve UID 10001 ownership and mode,
and restart. Check that existing pages, assets, and device tokens still work.
Do not copy only `waymark.db` while a running server is writing to it.

## Upgrade

1. Pause writers, stop Waymark, and back up the complete data directory.
2. Build the new tagged server image. Update the Compose image and start it.
   The Go server migrates SQLite on startup.
3. Verify health, discovery, existing pages, and an approved asset upload.
4. Upgrade the CLI, then run `waymark skill install --client claude` or
   `waymark skill install --client codex` again.
5. Resume writers after verification.

See [the changelog](../../CHANGELOG.md) for version-specific requirements.
Keep the old image and backup until verification completes. To roll back code,
stop the service and select the old image. Restore data only with writers
stopped and a fresh backup of the current state.
