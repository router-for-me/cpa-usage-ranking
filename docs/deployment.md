# Deployment and Configuration Guide

[简体中文](deployment.zh.md) · [README](../README.md)

The container image supports Linux `amd64` and `arm64`, bundling the static CGO/SQLite Go binary, built web frontend (including third-party notices), embedded avatars, and model catalog. No host Go, Node.js, or C compiler is required at runtime. No standalone binary tarballs are distributed.

> CI builds and smoke-tests both architectures; ARM64 smoke verification runs under QEMU user-mode emulation on an AMD64 runner rather than native ARM hardware.

## Docker Compose Quick Start

### Build and Run Locally

From the repository root (requires Docker Engine, Buildx, and Compose):

```sh
docker compose -p cpa-ranking up -d --build
docker compose -p cpa-ranking ps
docker compose -p cpa-ranking logs ranking
```

The default `compose.yaml` builds `cpa-usage-ranking:local`, persists `/data` in the named volume `cpa-ranking_ranking-data`, and binds port `8080` to `127.0.0.1:8080` only. To build a specific platform without running it:

```sh
docker buildx build --platform linux/amd64 --load -t cpa-usage-ranking:local .
# Replace linux/amd64 with linux/arm64 for ARM64.
```

### Run a Published GHCR Image

Set `RANKING_IMAGE` to an exact release tag or immutable manifest digest (replace `<owner>/<repo>` and version with real values; repository paths are lowercase):

```sh
export RANKING_IMAGE=ghcr.io/<owner>/<repo>:v1.0.0
docker compose -p cpa-ranking pull ranking
docker compose -p cpa-ranking up -d --no-build
```

Use `--no-build` so Compose does not rebuild locally. Registry tags can still be republished; for strictly immutable deployments, pin a verified manifest digest (`ghcr.io/<owner>/<repo>@sha256:<digest>`).

### GHCR Publication Policy

- **Stable tags**: Pushing a strict `vMAJOR.MINOR.PATCH` tag (no leading zeroes except `0`, no prerelease suffix) reachable from the default branch publishes `:vMAJOR.MINOR.PATCH` and `:sha-<40-char-commit>`.
- **Development tags**: Manual `workflow_dispatch` on a non-default branch publishes `:dev-sha-<40-char-commit>` and, when a valid lowercase `dev_tag` is given, `:dev-<name>`.
- **No floating aliases**: `:latest`, `:v1`, and `:v1.x` are never published so consumers always pick an exact version or digest.
- **CI gate**: Every publish job runs policy checks and the full reusable CI (Go, frontend, policy tests, and `amd64`/`arm64` smoke tests) before logging into GHCR with `GITHUB_TOKEN`.

## GitHub OAuth App

1. Create a **GitHub OAuth App** with Authorization callback URL `https://<public-ranking-origin>/auth/github/callback` (for example `https://ranking.example.com/auth/github/callback`). This is **not** a client's `return_to` URL. Request no repository or email scopes.
2. Supply `RANKING_PUBLIC_ORIGIN`, `RANKING_GITHUB_CLIENT_ID`, and `RANKING_GITHUB_CLIENT_SECRET` together as private runtime environment variables (never commit them or bake them into images). `compose.yaml` forwards these three variables along with optional `RANKING_REGISTRATION_ENABLED` and `RANKING_TRUSTED_PROXIES` from the deployment environment.
3. Route `/auth/github/*` and `/v1/*` on the same HTTPS origin to the same Ranking instance. Ensure Ranking can reach `github.com` and `api.github.com` over HTTPS; it never calls client `return_to` URLs. For local loopback integration testing only, `RANKING_PUBLIC_ORIGIN` also accepts `http://localhost[:port]`, `http://127.0.0.1[:port]`, or `http://[::1][:port]`.

If all three OAuth variables are unset or blank, registration endpoints return `503 registration_closed`. If OAuth is configured and `RANKING_REGISTRATION_ENABLED=false`, new/unbound credentials are rejected with `503 registration_closed` while already-bound writer credentials can still recover or rejoin withdrawn seats, and public reads, reporting, and withdrawal continue. Partial or invalid OAuth configuration fails startup.

## Reverse Proxy, Security, and Source Resolution

- **Terminate TLS in front of Ranking**: Registration, reporting, and admin login transmit credentials. Never expose the container's HTTP listener directly to the public internet. Even when the host port binds `127.0.0.1:8080`, the container listens on `0.0.0.0:8080` inside the Docker network—restrict container-network access appropriately.
- **Scrub sensitive proxy logs**: Exclude `Authorization` headers, cookies, request bodies, and full `/auth/github/*` query strings (log path only on OAuth routes).
- **Trusted proxies (`RANKING_TRUSTED_PROXIES`)**: Unset by default (all forwarded headers are ignored and only the connection's `RemoteAddr` is used). Behind a reverse proxy, explicitly list only your actual proxy IPs or CIDRs (for example `127.0.0.1,10.2.0.0/24`; empty comma segments and trailing commas are ignored). Only connections from trusted peers honor `X-Forwarded-For` (right-to-left to the first untrusted hop), `X-Real-IP`, `X-Forwarded-Proto` (rightmost comma-separated value, case-insensitive), and single-value `X-Forwarded-Host`; malformed headers fall back safely. Public read rate limiting (`RANKING_PUBLIC_READ_REQUESTS_PER_MINUTE`) also relies on `RANKING_TRUSTED_PROXIES` behind a reverse proxy—if misconfigured or left unset, all clients share the proxy IP's quota. Startup logs a clear warning when the admin console (without `RANKING_ADMIN_ALLOW_INSECURE_LOCAL_HTTP=true`) or HTTPS GitHub OAuth is enabled with an empty `RANKING_TRUSTED_PROXIES`. Never trust `0.0.0.0/0` or client-accessible subnets.
- **IPv6 source grouping (`RANKING_REGISTRATION_IPV6_64`)**: Enabled (`true`) by default, masking native IPv6 addresses to `/64` (IPv4-mapped IPv6 is unmapped to IPv4) for registration start and admin login rate limits. Source keys are abuse-control keys only—never identity or account ownership.
- **Two-layer registration admission**: `POST /v1/clients/register/start` runs an in-memory per-source and global fixed-window gate **before** Bearer/body validation (resets on restart); requests rejected by per-source limits or a full in-memory source table (`429 registration_capacity`) do not spend global slots. Valid admitted requests then allocate a fixed `10m` SQLite transaction capped at `2,000` unexpired rows (not env-configurable); when the table is full, terminal `denied`/`failed` rows are pruned first and then the oldest `completed` rows are evicted, returning `429 registration_capacity` only when active in-flight requests reach the cap.

## Configuration Reference

Pass environment variables via Compose `environment` or `docker run -e` (host shell exports are not automatically forwarded unless referenced in `compose.yaml`). Unset or blank values fall back to defaults; malformed values fail startup.

### Core Service and Health

| Variable | Source / Image Default | Purpose |
| --- | --- | --- |
| `RANKING_HTTP_ADDR` | Source: `127.0.0.1:8080`<br>Image: `0.0.0.0:8080` | HTTP listen address (`host:port`) |
| `RANKING_SQLITE_PATH` | Source: `data/ranking.db`<br>Image: `/data/ranking.db` | SQLite database file path on local storage (refreshed model catalogs also persist atomically to `<dir>/models.json`) |
| `RANKING_MODELS_PATH` | Source: `config/models.json`<br>Image: `/app/config/models.json` | Required startup seed model and alias catalog (validated before opening SQLite) |
| `RANKING_MODELS_URL` | Source: unset (`""`)<br>Image: `https://raw.githubusercontent.com/router-for-me/cpa-usage-ranking/main/config/models.json` | Optional remote HTTPS URL for periodic and manual model catalog sync (loopback `http://127.0.0.1`, `localhost`, `[::1]` allowed for local testing; no userinfo/fragment; set `RANKING_MODELS_URL=` in Docker to disable remote sync) |
| `RANKING_MODELS_REFRESH_INTERVAL` | `30m` | Background model catalog refresh interval (`0` / `0s` disables periodic polling while keeping admin manual sync enabled if `RANKING_MODELS_URL` is set) |
| `RANKING_WEB_DIR` | Source: unset<br>Image: `/app/web` | Built frontend directory; omit when running from source for API-only mode |
| `RANKING_STATISTICS_MAX_CANDIDATES` | `100000` | Candidate cap per period read |
| `RANKING_STATISTICS_READ_TIMEOUT` | `15s` | Timeout for the read-only merge of one period |
| `RANKING_CACHE_REFRESH_INTERVAL` | `5m` | Periodic leaderboard cache rebuild interval |
| `RANKING_PUBLIC_READ_REQUESTS_PER_MINUTE` | `1200` | Shared `1m` fixed-window limit for public read APIs (`/v1/leaderboards/*`, `/v1/insights/*`, `/v1/models`) per IPv4 or IPv6 `/64` (fixed global cap `60000`, max `10000` tracked sources; `GET`/`HEAD` including `304` count, `OPTIONS` does not). Requires accurate `RANKING_TRUSTED_PROXIES` behind a reverse proxy, otherwise all clients share the proxy IP's quota |
| `RANKING_SHUTDOWN_TIMEOUT` | `10s` | Drain deadline per graceful shutdown stage |
| `RANKING_SETTLED_DAY_RETENTION_DAYS` | `31` | UTC days to keep finalized per-seat daily totals and model details (`1`–`36500`, including today) |
| `RANKING_HEALTHCHECK_URL` | Image: `http://127.0.0.1:8080/healthz` | Container `HEALTHCHECK` URL only (not read by the Go binary) |

- **Probes**: `GET` / `HEAD /healthz` returns `200 {"status":"ok","version":…,"commit":…}` while alive (used by the default image `HEALTHCHECK` so heavy report write bursts do not trigger false container restarts; update `RANKING_HEALTHCHECK_URL` if changing ports). `GET` / `HEAD /readyz` returns `200 {"status":"ready"}` once catalogs, at least one period snapshot, and a 1-second coalesced read-only SQLite probe succeed (without contending for the SQLite writer connection), or `503 {"status":"not_ready","reason":"initializing_or_unavailable"}` otherwise.
- **Build metadata**: The service logs `version`, `commit`, `commit_time`, `go_version`, and `platform` in its first `service starting` log line; the anonymous `/healthz` probe exposes only `version` and `commit` so operators can confirm which build is deployed without disclosing runtime details. Published GHCR images carry the release tag (or `dev-…` name) and full commit SHA; `make build` stamps `git describe` output; builds without metadata (for example a plain `docker build`) report `version` `dev` and `commit` `unknown` unless `--build-arg VERSION=… --build-arg COMMIT=… --build-arg COMMIT_TIME=…` is passed.

### Reverse Proxy and GitHub OAuth Registration

| Variable | Default | Purpose |
| --- | --- | --- |
| `RANKING_TRUSTED_PROXIES` | unset (trust none) | Comma-separated trusted reverse-proxy IPs or CIDRs (trailing commas/empty segments ignored) |
| `RANKING_REGISTRATION_IPV6_64` | `true` | Group native IPv6 rate-limit keys by `/64` prefix |
| `RANKING_PUBLIC_ORIGIN` | unset | Public HTTPS origin (`https://host[:port]`, no path/query/fragment; loopback `http://localhost`, `127.0.0.1`, `[::1]` also accepted for local integration) |
| `RANKING_GITHUB_CLIENT_ID` | unset | GitHub OAuth App client ID |
| `RANKING_GITHUB_CLIENT_SECRET` | unset | GitHub OAuth App client secret (runtime only) |
| `RANKING_MAX_SEATS_PER_GITHUB_ACCOUNT` | `5` | Seat cap per GitHub account, including withdrawn seats |
| `RANKING_REGISTRATION_ALLOWED_RETURN_ORIGINS` | unset | Comma-separated additional HTTP(S) return origins allowed for `302` redirects after OAuth callback (scheme, host, optional port; no path, query or fragment); unlisted valid HTTP(S) origins fall back to the static completion page |
| `RANKING_REGISTRATION_ENABLED` | `true` | Permit new/unbound credentials to register when OAuth is configured (`false` still allows already-bound credentials to recover or rejoin) |
| `RANKING_REGISTRATION_MAX_BODY_BYTES` | `4096` | Max JSON body bytes for registration `start` and `complete` |
| `RANKING_REGISTRATION_SOURCE_REQUESTS` | `20` | Max `/register/start` attempts per source per window |
| `RANKING_REGISTRATION_GLOBAL_REQUESTS` | `200` | Max `/register/start` attempts globally per window |
| `RANKING_REGISTRATION_REQUEST_WINDOW` | `1m` | Fixed window duration for registration start limits |
| `RANKING_REGISTRATION_REQUEST_MAX_SOURCES` | `10000` | Max tracked in-memory registration source entries |

### Daily Report Ingestion

| Variable | Default | Purpose |
| --- | --- | --- |
| `RANKING_CLIENT_AUTH_REQUESTS_PER_SECOND` | `32` | Shared pre-authentication `1s` limit for report and withdraw per IPv4 or IPv6 `/64` (fixed global cap `2048`) |
| `RANKING_REPORT_MAX_BODY_BYTES` | `524288` | Max JSON body bytes per report (`512 KiB`; applies to compressed and decompressed gzip bodies) |
| `RANKING_REPORT_MAX_ITEMS` | `1024` | Max raw model items per report (before catalog matching) |
| `RANKING_REPORT_DECODE_CONCURRENCY` | `16` | Concurrent gzip/JSON decodes after the complete request body has been read |
| `RANKING_REPORT_QUEUE_CAPACITY` | `128` | Pending serialized report write queue length |
| `RANKING_REPORT_TRANSACTION_TIMEOUT` | `5s` | Execution timeout per report or maintenance SQLite transaction |
| `RANKING_REPORT_CLIENT_INTERVAL` | `10s` | Per-seat token refill interval (shared by all writers of a seat; rejected client attempts do not spend global tokens) |
| `RANKING_REPORT_CLIENT_BURST` | `10` | Per-seat token bucket burst capacity |
| `RANKING_REPORT_GLOBAL_INTERVAL` | `5ms` | Global report token refill interval |
| `RANKING_REPORT_GLOBAL_BURST` | `400` | Global report token bucket burst capacity |
| `RANKING_REPORT_MAX_CLIENTS` | `100000` | Max tracked in-memory per-seat rate states |
| `RANKING_REPORT_STATE_TTL` | `10m` | Idle expiry for refilled per-seat rate states |

### Admin Console

| Variable | Default | Purpose |
| --- | --- | --- |
| `RANKING_ADMIN_CONFIG_FILE` | unset (disabled) | Private owner JSON file outside `RANKING_WEB_DIR` (`0600`/`0640` recommended; broader permissions log a startup warning); see [Administrator Console](admin.md) |
| `RANKING_ADMIN_ALLOW_INSECURE_LOCAL_HTTP` | `false` | Local or container HTTP test override allowing non-HTTPS admin cookies/sessions (do not enable on public internet) |

## Data Permissions, Stopping, and Backups

- **Non-root identity (`10001:10001`)**: New Docker volumes initialize `/data` with `10001:10001` and mode `0700`. For host bind mounts, prepare ownership beforehand (for example `install -d -m 0700 -o 10001 -g 10001 /srv/cpa-ranking`); the container does not recursively `chown` on startup.
- **Single instance on local disk**: Never share one SQLite database across replicas or NFS/network filesystems. Preserve `-wal` and `-shm` sidecars while the database is open.
- **Graceful stop**: Compose allows `30s` (`stop_grace_period`) for `SIGTERM` while `RANKING_SHUTDOWN_TIMEOUT` defaults to `10s` per stage; raise `stop_grace_period` with headroom if increasing the timeout. Avoid `docker compose down -v` unless you intend to delete persistent data.
- **Resource limits**: Set `cpus`, `mem_limit`, and `memswap_limit` in Compose according to your host budget.

Before upgrading the database schema, take a verified backup. Schema v3 adds `settlement_quarantine`, v4 adds `model_daily_stats` and `insights_state`, and v5 adds `client_daily_model_stats` without historical backfill. Allow space for one row per active seat/model pair per settled day within the retention window. Older binaries reject newer migration versions, so a binary rollback requires restoring a compatible backup.

### Offline Backup

Stop the container cleanly, verify it reached `exited` with exit code `0`, resolve the actual `/data` volume mounted on the container (so backups still target the active volume after any restore), write to a temporary archive, and rename atomically on success:

```sh
docker compose -p cpa-ranking stop -t 30 ranking || exit 1
CID=$(docker compose -p cpa-ranking ps -aq ranking)
STATE=$(docker inspect --format '{{.State.Status}}:{{.State.ExitCode}}' "$CID")
[ "$STATE" = "exited:0" ] || { echo "unexpected container state: $STATE"; exit 1; }
DATA_VOLUME=$(docker inspect \
  --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' \
  "$CID")
[ -n "$DATA_VOLUME" ] && docker volume inspect "$DATA_VOLUME" >/dev/null \
  || { echo 'missing /data volume'; exit 1; }

umask 077
BACKUP_DIR="$HOME/cpa-ranking-backups"
mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"
BACKUP_FILE="$BACKUP_DIR/ranking-data-$(date -u +%Y%m%dT%H%M%SZ).tar"
TMP_FILE="$BACKUP_FILE.tmp"
status=0
if docker run --rm --network none \
  --mount "type=volume,src=$DATA_VOLUME,dst=/data,readonly" \
  --entrypoint /bin/busybox "${RANKING_IMAGE:-cpa-usage-ranking:local}" \
  tar -C /data -cf - . > "$TMP_FILE"; then
  mv "$TMP_FILE" "$BACKUP_FILE" || status=$?
else
  status=$?
  rm -f "$TMP_FILE"
fi
docker compose -p cpa-ranking start ranking || status=$?
exit "$status"
```

### Offline Restore

Extract a verified archive into a **new, empty volume** rather than overwriting the original:

```sh
docker compose -p cpa-ranking stop -t 30 ranking
BACKUP_FILE=/absolute/path/to/verified-backup.tar
docker volume inspect cpa-ranking-restored >/dev/null 2>&1 \
  && { echo 'volume already exists'; exit 1; }
docker volume create cpa-ranking-restored
docker run --rm -i --network none --user 0:0 \
  --mount type=volume,src=cpa-ranking-restored,dst=/data \
  --entrypoint /bin/busybox "${RANKING_IMAGE:-cpa-usage-ranking:local}" \
  sh -c 'tar -C /data -xf - && chown -R 10001:10001 /data && chmod 700 /data' \
  < "$BACKUP_FILE"
```

Point Compose at the restored volume via an override file `compose.restore.yaml`:

```yaml
volumes:
  ranking-data:
    external: true
    name: cpa-ranking-restored
```

```sh
docker compose -p cpa-ranking -f compose.yaml -f compose.restore.yaml up -d --no-build
```

## Repeatable Container Smoke Check

On a Linux Docker host with Python 3, verify an image end-to-end with isolated disposable containers and volumes (covers schema init, UI/avatars/`/v1/models`, offline-approved registration, reporting, withdrawal, persistence across recreation, permissions, `SIGTERM`, and fail-fast startup checks; smoke containers explicitly set `RANKING_MODELS_URL=` to avoid outbound network requests):

```sh
mkdir -p /path/to/test-work
python3 deploy/test/docker_smoke.py --image cpa-usage-ranking:local \
  --arch amd64 --work-dir /path/to/test-work
```

For ARM64 images, pass `--arch arm64` (and `--qemu /path/to/qemu-aarch64-static` on AMD64 hosts without registered ARM binfmt).
