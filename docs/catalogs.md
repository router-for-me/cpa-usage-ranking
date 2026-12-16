# Model, Avatar, and Brand Catalogs

[简体中文](catalogs.zh.md) · [README](../README.md)

This document describes the server's startup model catalog, embedded avatar catalog, and repository brand assets.

## Model Catalog

At startup—before opening SQLite or listening for HTTP—the server validates the seed catalog at `config/models.json` (or `RANKING_MODELS_PATH`; `/app/config/models.json` in the container image). Missing, invalid, or conflicting seed entries fail startup immediately. Deploy `models.json` alongside the binary even in API-only mode.

After opening SQLite, the server checks the persisted catalog path `<dir(RANKING_SQLITE_PATH)>/models.json` (`/data/models.json` in Docker; skipped when its cleaned path equals `RANKING_MODELS_PATH`):

- If the persisted file exists, passes full validation, and contains at least one model, it becomes the active initial snapshot.
- If the persisted file is absent, the validated seed catalog is used.
- If the persisted file exists but is unreadable, empty, or corrupt, the server logs a `WARN` and falls back to the seed catalog without blocking startup.

### Automatic Refresh and Atomic Persistence

- When `RANKING_MODELS_URL` is configured (unset in Go source defaults; set to `https://raw.githubusercontent.com/router-for-me/cpa-usage-ranking/main/config/models.json` in the Docker image, or clear with `RANKING_MODELS_URL=` to disable remote fetching) and `RANKING_MODELS_REFRESH_INTERVAL > 0` (default `30m`), a background worker performs one immediate asynchronous fetch after startup readiness. Before the first fetch succeeds, it retries with bounded `1m` → `5m` backoff (capped at `RANKING_MODELS_REFRESH_INTERVAL`); after the first success, it polls on the fixed interval using `If-None-Match`.
- Setting `RANKING_MODELS_REFRESH_INTERVAL=0` (or `0s`) disables background polling while keeping manual on-demand refresh in the [Administrator Console](admin.md) available whenever `RANKING_MODELS_URL` is set.
- Remote URLs must be `https://` (or loopback `http://127.0.0.1`, `http://localhost`, `http://[::1]` for local testing), with a valid host and without userinfo or `#fragment`. The HTTP client enforces a `10s` timeout, a `2 MiB` body limit, and forbids cross-scheme downgrades or redirects to disallowed addresses.
- When a fetch returns validated updated content, the server registers any new canonical `model_name`s in one SQLite transaction via the serialized report-writer maintenance slot, writes `<dir(RANKING_SQLITE_PATH)>/models.json` atomically (`CreateTemp` + `Sync` + `os.Rename` in the same directory), and publishes the new immutable snapshot lock-free via `atomic.Pointer` (if a `200` response matches the active digest while the persisted file is missing, it also persists a copy atomically). Network errors, timeouts, oversized payloads, or validation errors only log `WARN` and never corrupt the active catalog.

### Public HTTP Endpoint

- `GET` / `HEAD` / `OPTIONS /v1/models`: exact route (trailing slash returns `404`; non-read methods return `405`) serving the active in-memory catalog JSON verbatim (same schema as `models.json`) without reading disk or SQLite.
- Emits `Content-Type: application/json; charset=utf-8`, `Cache-Control: no-cache`, strong content-derived `ETag: "<sha256>"` (supporting `If-None-Match` → `304 Not Modified`), and anonymous public read-only CORS headers. Served uncompressed so raw bytes, strong `ETag`, `304`, and `Range` semantics remain unchanged. Shares the public read-only API rate limit (`429 public_read_rate_limited` with `Retry-After` and CORS headers) with `/v1/leaderboards/*` (`GET`/`HEAD` including `304` count; `OPTIONS` does not).

### Resolution and Storage

- On startup and on each validated hot refresh, all canonical `model_name` values are registered into the SQLite `models` dictionary in one transaction with stable positive IDs (ID `0` is reserved for all-model totals), preserving original `model_name` casing for storage and display. Removing a model keeps its historical dictionary row inactive; reintroducing it restores the original ID. Aliases and prices are not stored in SQLite.
- Lookup is indexed **ASCII case-insensitively**; cross-model case-insensitive collisions across canonical names and aliases are rejected on load and refresh.
- When processing [daily reports](integration.md#daily-cumulative-snapshot-reporting), the resolver trims surrounding whitespace, strips any prefix through the final `/`, and validates the final segment (nonempty, valid UTF-8, `<= 128` bytes, no control characters). It first performs an ASCII case-insensitive lookup against canonical names and aliases; if unmatched, it strips up to two layers of whitelisted trailing gateway mode/channel suffixes and re-checks the catalog:
  - Colon suffixes: `:free`, `:thinking`, `:online`, `:nitro`, `:floor`, `:extended`, `:beta`, `:exacto`, `:batch`
  - Context-window brackets: `[1m]`, `[2m]`
  - Parenthesized reasoning budgets: `(minimal)`, `(low)`, `(medium)`, `(high)`, `(xhigh)`, `(max)`, `(none)`, `(off)`, `(auto)`, or `(<1..8 digits>)`
  - Hyphenated reasoning/tier suffixes: `-minimal`, `-low`, `-medium`, `-high`, `-xhigh`, `-thinking`, `-nothinking`, `-non-thinking`, `-tiered`
  - Official date snapshots, `-max`, and `-latest` are **never** stripped automatically; official dated variants, cross-channel dot/hyphen aliases, and Gemini thinking-intensity aliases (such as `gemini-4-carbon-high`) remain managed explicitly in `alias`.
- Matched names and aliases map to their canonical model ID. Unmatched or malformed unknown model entries are silently skipped during aggregation so a single unfamiliar model never rejects valid models in the same report, and are never inserted into SQLite. There is no HTTP CRUD API for editing individual models; administrators can only trigger a sync from the server-configured `RANKING_MODELS_URL` via [`POST /v1/admin/models/refresh`](admin.md#user-management-and-moderation).

### Unmatched model names

Check `unmatched-models.txt` next to the SQLite database (`/data/unmatched-models.txt` in Docker) **before restarting or upgrading**. Before accepting reports, the server removes the previous list and any `.models-<digits>.tmp` files left by interrupted atomic writes in the same directory. The list is absent until there are names to save.

- Only committed snapshots contribute valid, unmatched model names. The file contains one sorted, unique name per line, with route prefixes removed and ASCII letters lowercased. It contains no seat IDs, usage metrics or report bodies. Treat the names as untrusted input, not approved catalog entries.
- Reports only add names to memory. Every ten minutes, the server merges them with the file, drops names now recognized by the active catalog and atomically replaces the file if it changed. A catalog refresh triggers this check on the next tick even without new reports.
- The pending set and file each hold up to 8,192 distinct names. This diagnostic list is best-effort: excess names may be dropped. Shutdown discards pending names without flushing them. File errors do not block reporting; a failed flush is retried on the next tick.

### Schema and Reference Prices

- Top-level fields: optional reference metadata `currency` (defaults to `"USD"`) and `price_unit` (defaults to `"per_million_tokens"`), plus required `models` (array of `{model_name, alias?, prices?}`; `alias` and `prices` may be omitted). Custom catalogs with other `currency` or `price_unit` values still load for model matching, but `cost` leaderboard pricing is enabled only for `USD` + `per_million_tokens`.
- Names must be unique across models (ASCII case-insensitively); an alias cannot occupy another model's canonical name or alias.
- `prices` optionally maps `default`, `priority`, and `flex` tiers to `{input, output, cache_read, cache_write}` non-negative decimal strings (`null`/omitted means unknown, `"0"` means explicitly free; missing tiers do not inherit `default`; unknown or `null` tier entries are ignored).
- Price tiers are reference metadata only—they are **not** a reporting or statistics dimension (any `service_tier` field in daily reports is ignored), and no real billing or invoicing is performed. Only the `default` price entry is used during leaderboard builds to derive a compressed model tier factor and cache-capability flag for the `overall` leaderboard and estimated USD total spend for the `cost` leaderboard (see [Leaderboards and Scoring](leaderboards.md#total-cost-calculation-cost)).
- `config/model-sources.json` records provenance URLs, pricing policy (official first-party vendor standard USD rates—current or historical official publications when retired—strictly used without substituting third-party reseller rates; promotional discount rates excluded; shorter TTL chosen when `cache_write` varies by duration; `models.dev` / `litellm` fallback used only when a vendor has never published a standard USD pay-as-you-go rate), and capture dates for shipped reference prices; only `config/models.json` is loaded at runtime.

## Avatar Catalog

Leaderboards and user lists default to each seat's synced GitHub `avatar_url` (validated to `https://avatars.githubusercontent.com/...` during GitHub OAuth). The binary embeds `internal/avatars/assets/catalog.json` and 66 static `128×128` WebP images (`images/001.webp`–`images/066.webp`, default ID `1`; see [asset provenance](../internal/avatars/assets/PROVENANCE.md)) as the built-in **fallback avatar library**—used whenever `avatar_url` is `null` or fails to load in the browser (falling back from the seat's `avatar_id` to `default_avatar_id`, then to the neutral brand mark). No external directory is needed at runtime. Clients can fetch `/avatars/catalog.json` to resolve fallback images or render an optional fallback avatar picker and pass a decimal-string `avatar_id` to [`POST /v1/clients/register/start`](integration.md#step-1-start-registration) (omit `avatar_id` during re-authorization unless the user actively chose a new fallback avatar, so existing seats retain their current `avatar_id`); there are no custom image uploads or standalone avatar-edit APIs.

### Public HTTP Endpoints

- `GET` / `HEAD` / `OPTIONS /avatars/catalog.json`: returns `{"default_avatar_id": 1, "avatars": [{"avatar_id": 1, "path": "images/001.webp"}, ...]}` with `Cache-Control: no-cache`, content-derived `ETag`, public read-only CORS headers, and `Cross-Origin-Resource-Policy: cross-origin`.
- `GET` / `HEAD` / `OPTIONS /avatars/{path}`: serves WebP binaries with `Cache-Control: public, max-age=3600, must-revalidate`, `ETag`, conditional `304 Not Modified`, public read-only CORS headers, and `Cross-Origin-Resource-Policy: cross-origin`.
- Only allowlisted catalog entries are served; directories, provenance records, unknown paths, and traversal attempts return JSON `404`. `/assets/` remains the separate frontend namespace.

### Catalog Format and Extension Rules

- `avatars` must be non-empty; every `avatar_id` is a unique positive `int64` (JavaScript-safe `<= 9007199254740991` for web UI compatibility). `default_avatar_id` must exist in `avatars`.
- Each `path` must be a relative slash-separated regular file matching `^images/[a-zA-Z0-9_./-]+$` with no `.` or `..` segments.
- **Maintenance contract**: Extend the catalog by adding files/entries and rebuilding. Never renumber published IDs, reuse an ID for a different image, or delete resources referenced by stored seats.

## Brand Icons

The brand mark uses a warm-to-violet rounded tile, three coral steps, and a violet corner dot (decorative brand element, not a live status indicator).

- **README banners**: `assets/ranking-logo-light.svg`, `assets/ranking-logo-dark.svg`
- **Web & app icon masters**: `assets/ranking-logo.svg`, `web/public/assets/brand/logo.svg`, `web/public/assets/brand/project-icon.svg`, `web/public/favicon.svg`
- **Generated rasters**: `web/public/assets/brand/project-icon-{180,192,512}.png`, `web/public/assets/brand/favicon-{16,32,48}.png`, `web/public/assets/brand/favicon.ico`

Generated rasters are committed alongside the SVG masters, and standard builds use those files directly. To regenerate rasters after editing the SVG masters, run the command below with Chromium on your `PATH`. Set `CHROMIUM_BIN` to select a specific executable.

```sh
npm --prefix web run icons:generate
```
