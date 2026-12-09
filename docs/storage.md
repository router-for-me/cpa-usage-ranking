# Storage, Settlement, and Caching

[简体中文](storage.zh.md) · [README](../README.md)

The server uses a single local SQLite database initialized on startup with the baseline schema and ordered transactional migrations—no external database server is required, and no sample participants are seeded.

## Engine, File Location, and Connection Pools

- **Linked SQLite engine**: Standard builds use `database/sql` with `github.com/mattn/go-sqlite3` `v1.14.53`, bundling SQLite `3.54.1` (including the official [WAL-reset fix](https://sqlite.org/wal.html#walreset) from 3.51.3). CGO and a C compiler are required at build time; no system `sqlite3` library is needed at runtime.
- **Database path (`RANKING_SQLITE_PATH`)**: Defaults to `data/ranking.db` (source) or `/data/ranking.db` (Docker). Treated strictly as a file path (URI characters are escaped; no in-memory mode). Missing parent directories are created with mode `0700` (subject to umask). Invalid or inaccessible files fail startup without deleting or repairing existing files.
- **Local storage & WAL sidecars**: WAL requires local filesystem coordination—never place the database on NFS/network shares or share it across multiple replicas. Keep `-wal` and `-shm` sidecars intact while running; stop the service cleanly before offline copies or use SQLite-aware backups (see [Deployment and Configuration Guide](deployment.md#data-permissions-stopping-and-backups)).

| Connection Pool Setting | Value |
| --- | --- |
| Write pool | `1` open / `1` idle connection (`BEGIN IMMEDIATE`) |
| Read pool | `8` open / `4` idle connections (`mode=ro`) |
| Journal & Sync | `WAL` (verified on open) + `synchronous=FULL` |
| Foreign keys | Enabled |
| Busy timeout | `5s` |

Read transactions run on independent WAL snapshots without blocking writes. Both pools close cleanly after HTTP shutdown.

## Schema Overview

On startup, schema initialization creates the `v1.0.0` baseline tables and `schema_migrations` ledger inside an `IMMEDIATE` transaction, then applies each unapplied incremental migration (`Migration{Version, Apply}`) atomically in its own `IMMEDIATE` transaction—recording the version alongside its schema/data changes and verifying required columns on `clients`, `registration_requests`, `client_writers`, `settlement_quarantine`, `model_daily_stats`, and `insights_state`. Existing `v1.0.0` databases upgrade in place without losing seats or historical stats: migration `1` adds `avatar_url` to `clients` and `registration_requests`; migration `2` adds `client_writers.reporting_client`; migration `3` creates `settlement_quarantine`; migration `4` creates `model_daily_stats` and `insights_state` (initializing `since_day` from `report_window.closed_before_day`, or UTC yesterday on fresh databases, without backfilling historical data). Databases missing required columns or created by newer schema versions roll back the failing transaction and fail startup cleanly.

| Table | Key & Purpose |
| --- | --- |
| `schema_migrations` | Positive integer `PRIMARY KEY` `version`; records applied post-`v1.0.0` transactional migrations (current version `4`) |
| `clients` | Positive `AUTOINCREMENT` `id`; unique `(github_id, server_id)` seat; `display_name`, fallback `avatar_id`, synced GitHub `avatar_url` (`""` when unavailable or `https://avatars.githubusercontent.com/...`, `<= 512` bytes), `created_at_ms`; independent `disabled`, `ranking_hidden`, `withdrawn` flags |
| `client_writers` | `(id, client_id)` and globally unique 32-byte `SHA-256` `token_hash` per writer (never raw credentials, never rebound across seats); `reporting_client` defaults to `""` and is updated atomically with an accepted snapshot replacement |
| `registration_requests` | `WITHOUT ROWID` keyed by `id`; bounded OAuth requests (up to `10m`, max `2,000` unexpired; when full, terminal `denied`, `failed`, or oldest `completed` rows may be evicted early so `complete` returns `410 registration_request_expired`) storing `server_id`, `return_to` (`""` when omitted), nullable positive `avatar_id` (`NULL` when omitted), transient `github_id` / `display_name` / allowlisted `avatar_url` (cleared to `NULL` on completion), writer digest, state/PKCE, and completion result |
| `models` | Stable positive integer IDs mapped to unique canonical model names (ID `0` reserved for internal totals; aliases and prices are not persisted) |
| `daily_reports` | `WITHOUT ROWID` keyed by `(day, client_id)`; seat/day parent row (`received_at_ms`) cascading deletes to versions and stats on settlement |
| `daily_writer_versions` | `WITHOUT ROWID` keyed by `(day, writer_id)`; each writer's latest `revision` and 32-byte snapshot digest |
| `daily_stats` | `WITHOUT ROWID` keyed by `(day, client_id, model_id)`; 12 raw sums/counts for the active snapshot (`model_id = 0` holds the all-model total) |
| `period_stats` | Keyed by `(kind, start_day, model_id, client_id)`; finalized daily totals plus finalized weekly, monthly, and cumulative (`0001-01-01`) sums/counts |
| `settlement_quarantine` | One row per `(day, client_id)` with a reason, JSON array of archived model and total metrics, and a millisecond timestamp; not used for ranking or automatic retries |
| `model_daily_stats` | `WITHOUT ROWID` keyed by `(day, model_id)`; permanent UTC daily aggregate by model (`model_id = 0` holds the site-wide total and marks the day summarized) with internal `seat_count`, deduplicated GitHub `user_count`, and the 12 raw metric sums/counts; retained indefinitely and unaffected by `Prune` |
| `insights_state` | Single-row (`id = 1`) UTC `since_day` marking the first day eligible for daily model summaries (set at schema v4 migration from `report_window.closed_before_day`, or UTC yesterday when absent; never backfilled) |
| `report_window` | Single-row (`id = 1`) forward-only `closed_before_day` UTC boundary |
| `admin_accounts` | Optional ordinary database administrator accounts (bcrypt password hashes only) |

**Registration transaction safety**: The browser callback validates and consumes one-time state, browser cookie proof, and S256 PKCE without holding a SQLite write lock during the GitHub HTTP exchange, and never stores GitHub access tokens. Only `POST /v1/clients/register/complete` binds a writer inside one `IMMEDIATE` transaction; errors roll back completely.

## Serialized Writer, Window Closure, and Settlement

- **Serialized writer**: A dedicated writer serializes report commits and maintenance work with a default `128`-entry report queue, a single-entry maintenance queue (alternating turns when both are busy), and a `5s` per-transaction timeout (`RANKING_REPORT_TRANSACTION_TIMEOUT`). SQLite lock waits respect timeouts, cancellation, and graceful shutdown.
- **Persistent UTC watermark (`closed_before_day`)**: Advances only forward from observed server UTC time (to at least UTC yesterday) on startup, periodically (at most `1m` recheck), and before/inside every report transaction. Clock rollbacks, retries, and restarts cannot reopen a closed day.
- **Background settlement**:
  - Scans snapshots before `closed_before_day` in `(day, client_id)` order. Before settling the first seat of any closed day on or after `insights_state.since_day`, maintenance ensures that day is summarized into `model_daily_stats`: aggregation runs on the read-only pool (`daily_stats` joined with `clients`, grouped by `model_id` across all accepted seats regardless of `disabled`/`ranking_hidden`/`withdrawn` flags), then a short serialized writer transaction rechecks that `(day, 0)` is absent and inserts the summary rows. Days earlier than `since_day` skip summarization and settle normally; days with no non-empty metric rows write nothing and proceed to settlement; if summarization fails (such as overflow or a database error), maintenance skips all remaining seats of that day for the current sweep and retries after cooldown so source rows are never deleted before a day is summarized.
  - Settles each seat/day in its own transaction, adding its 12 raw sums/counts into `period_stats` (weekly, monthly, cumulative) plus a total-only finalized daily row (omitted for empty snapshots).
  - Deletes the source `daily_reports` row (cascading to `daily_stats` and `daily_writer_versions`) in the same transaction; if a merge overflows, a savepoint rolls back partial period writes. The original metrics are archived in `settlement_quarantine` and removed from the pending tables in the same transaction. The worker logs `settlement quarantined` once for that item. Other database errors still roll back the item for retry. Quarantined rows are retained for operator investigation; no automatic replay or pruning is performed.
- **Retention (`RANKING_SETTLED_DAY_RETENTION_DAYS`)**: Applies only to finalized `period_stats` (never unsettled `daily_stats`, `model_daily_stats`, or `insights_state`), running in bounded batches through the same writer:
  - **Daily total summaries**: retains UTC today plus the preceding `30` days by default (`31` days inclusive; configurable `1`–`36500`).
  - **Weekly rows**: retains the current and previous Monday-start UTC weeks (inclusive).
  - **Monthly, cumulative, and `model_daily_stats` rows**: retained indefinitely.

## Candidate Reads and Atomic Cache Worker

- **Consistent read snapshots**: Candidate reads combine finalized `period_stats` with unsettled `daily_stats` in one `mode=ro` transaction (annual views merge finalized monthly rows with current-year unsettled daily rows; all-time includes the full backlog). Public leaderboard builds read both all-model totals (`model_id = 0`) and per-model rows (`model_id > 0`) as separate maps inside the same read-only transaction (never summed together). Seat profiles and status flags are read in the same snapshot so banned, hidden, and withdrawn seats are filtered before scoring.
- **Metric storage and derivation**: Token counts, execution counts, and latency sample counts are stored as exact `int64` (`INTEGER`), while `ttft_sum_ms` and `latency_sum_ms` are stored as `float64` (`REAL`). Ratios and averages are derived without mutating stored rows; zero denominators yield `null` rather than synthetic zeros.
- **Atomic publication, per-period fallback**: A single serial worker attempts all 6 periods × 6 boards at startup and every `RANKING_CACHE_REFRESH_INTERVAL` (`5m`), pinning a single model-catalog registry snapshot at the start of each round so all periods published under the same `generated_at` use consistent tier factors and reference prices. It publishes successful periods together; failed periods are logged and keep their last snapshot if available. If reading per-model rows exceeds the model-row budget (`DefaultMaxModelRows = 2,000,000`, or `20 × maxCandidates`) or times out, public builds gracefully fall back to `model_id = 0` totals so the four totals-based single-metric boards (`usage`, `cache`, `success`, `ttft`) and fallback `overall` scores remain available (while `cost` stays empty rather than fabricating spend from unattributed totals). A refresh signal received during a build queues one follow-up round without discarding the current result. Ordinary reports and settlement do not trigger immediate rebuilds; moderation updates, model catalog hot refreshes, seat withdrawals, committed rejoins (`withdrawn` changing from `1` to `0`), and profile sync changes (display name, GitHub `avatar_url`, or fallback `avatar_id` updated on re-authorization) request an asynchronous coalesced refresh.
- **Safety bounds**: The defaults are `100,000` candidates, `2,000,000` per-model detail rows (`max(20 × maxCandidates, 2,000,000)`), and a `15s` **per-phase** timeout (tunable with `RANKING_STATISTICS_MAX_CANDIDATES` and `RANKING_STATISTICS_READ_TIMEOUT`). A public `IncludeModels` read bounds pool acquisition and aggregate queries to `15s`, gives the optional per-model scan its own `15s` phase (degrading to `model_id = 0` totals if that phase times out), may trigger a fresh-deadline totals-only fallback read in the cache worker, and runs leaderboard encoding under its own bounded `ItemTimeout` so slow detail reads do not starve encoding. One period build can therefore take more than `15s` in total while keeping aggregate boards available. Published snapshots are capped at `16 MiB` combined, with at most `32` build items. These are safeguards, not capacity claims.
