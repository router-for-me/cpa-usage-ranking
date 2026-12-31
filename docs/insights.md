# Insights API

[简体中文](insights.zh.md) · [README](../README.md)

The Insights API exposes anonymous, read-only, site-wide AI usage and performance aggregates broken down by UTC day and canonical model. Responses are served exclusively from an immutable in-memory snapshot refreshed periodically on a single read-only SQLite transaction (staggered against leaderboard cache builds) and never query SQLite directly on the request path.

## Scope and Compatibility

- **Site-wide raw aggregates only**: Insights aggregates accepted reports across all seats regardless of moderation or withdrawal flags (subject to the positive-token snapshot filter below), and publishes only the 12 raw metrics plus catalog-based estimated cost (and per-model cache savings). Derived ratios, shares, and period-over-period percentages are computed by callers.
- **Positive-token snapshot filter**: When building the in-memory Insights snapshot, only `(day, model)` daily entries with `total_tokens > 0` are included; zero-token model days (such as pure-failure requests or zero-token responses) are excluded from Insights (positive-token model days retain their full aggregated metrics, including failed requests). All three endpoints (`/v1/insights/overview`, `/v1/insights/models`, and `/v1/insights/models/{model}`)—including daily `days` / `total`, `model_count`, `series`, `other`, `models[]`, `buckets`, and `first_seen`—derive from this filtered snapshot, preserving strict conservation across `overview`, `total`, `series + other`, and `models[].current`. Underlying SQLite storage (`daily_stats`, `model_daily_stats`) and leaderboards are unchanged: all accepted reports remain stored, and leaderboards keep their own eligibility rules.
- **No headcount or per-seat data**: Seat counts, unique user counts, registration totals, and per-seat breakdowns are never returned by any Insights endpoint.
- **HTTP methods and headers**: All three endpoints accept `GET`, `HEAD`, and `OPTIONS` (`204 No Content`), share the public read-only CORS headers (`Access-Control-Allow-Origin: *`, `Access-Control-Expose-Headers: ETag, Retry-After`), share the public read rate limit (`429 public_read_rate_limited`), emit `Cache-Control: no-cache` on `200` and `304` responses (error responses such as `400`, `404`, `429`, and `503` keep the global default `Cache-Control: no-store`), and support optional `gzip` response compression for `GET` responses of at least `1,024` bytes (`Vary: Accept-Encoding` is emitted on admitted `GET`/`HEAD` responses).
- Clients should ignore unknown JSON fields in `/v1` responses.

### Migrating Model Comparisons

In `v1.1.2`, `current` covered only complete UTC days. The model list and model detail endpoints now include usage from the current UTC day in `current`, `cost`, and `cache_savings`. Top-N selection also includes today, so a model can enter the ranking on its first day of use.

Use `current` for period totals. For period-over-period changes, compare `current_complete` with `previous` so both periods cover 30 complete UTC days. Skip the comparison if either field is `null`. If an older server **omits** `current_complete` and provides a non-null `previous`, compare `current` with `previous`.

## Shared Format and Semantics

### Columnar Layout and Value Encoding

All three endpoints use a columnar layout:

- Top-level `starts`, `partial`, and `final` are equal-length arrays describing the UTC timeline.
- Every columnar data group (`days`, `total`, `series[i]`, `other`, `buckets`) exposes one array per metric with the exact same length as `starts`.
- **Integer metrics** (`total_tokens`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `reasoning_tokens`, `request_count`, `success_count`, `ttft_samples`, `latency_samples`, and `model_count`) are encoded as base-10 decimal strings (preserving full 64-bit integer precision; zero is `"0"`).
- **Duration sums** (`ttft_sum_ms`, `latency_sum_ms`) are encoded as decimal strings with 3 fractional digits (zero is `"0.000"`).
- **Costs** (`cost`, `cache_savings`) use the same USD format as the `cost` leaderboard (`"12.34"`, rounded half-up to `0.01 USD`, `"0.00"` for zero, or `null` when pricing is unavailable).
- **Before `data_since`**: Insights begins accumulating at `data_since` (UTC `YYYY-MM-DD`, set when the server adopts Insights storage; historical pre-launch usage is not backfilled). Any day or bucket completely before `data_since` has `null` for all metric and cost entries (never `"0"`). A week bucket spanning `data_since` aggregates only the days on or after `data_since`.

### `partial` and `final` Semantics

- `partial[i]` is `true` when bucket `i` includes UTC `today` (in progress).
- `final[i]` is `true` only when every UTC day inside bucket `i` is **raw-usage finalized**: strictly earlier than `report_window.closed_before_day` and with no unsummarized `daily_stats` rows remaining. Closed UTC days with no reports, only empty reports, or only zero-token (`total_tokens = 0`) summarized rows still finalize as explicit zero (`"0"`, `model_count: "0"`, `final: true`).
- UTC yesterday is `partial: false, final: false` because the reporting window remains open until `D+2 00:00 UTC`.
- **What can still change even when `final: true`**:
  - `cost` and `cache_savings` (recomputed from the active model catalog; see below).
  - Top-N membership in `series[]` vs `other` (ranked over the entire query window, including today, so rolling dates or open-window reports can move a model between `series` and `other`).
  - Third-party pollers should revalidate whole responses with `ETag` / `If-None-Match`. Only per-model raw usage inside `final: true` buckets (fetched via `top=all` or `/v1/insights/models/{model}`) is immutable for long-term local archiving (when upgrading from an earlier server release that included zero-token model days, previously finalized buckets containing zero-token rows retroactively drop those rows, so archives should be refreshed once after upgrading). A week bucket spanning `data_since` contains only partial days of that week, so when archiving natural UTC weeks, persist only buckets whose `starts[i] >= data_since` and `final[i]` is `true`.

### Cost and Cache Savings (`cost_basis: "current_catalog"`)

- Every response includes `"cost_basis": "current_catalog"`. Costs are estimated from the active model catalog's `prices.default` rates (`USD` per `1,000,000` tokens) using the exact same token-splitting and fallback rules as the `cost` leaderboard (`uncached_input = input - cache_read - cache_write`, `output` already includes `reasoning`, missing `cache_read` or `cache_write` falls back to `input`, non-USD or non-`per_million_tokens` catalogs yield `null`).
- Per-`(day, model)` costs are pre-computed as unrounded fixed-point values during snapshot refresh, summed across days and models without intermediate rounding, and rounded half-up to `0.01 USD` only when formatted. Site `total.cost` and `overview.days.cost` are sums of per-model costs (never back-calculated from site totals); unpriced/delisted models have `cost: null` and are omitted from aggregate cost sums (if a day has usage exclusively from unpriced models, the aggregate `cost` is `null`).
- **`cache_savings`** is computed over the selected period, including today, as:
  $$\text{cache\_read\_tokens} \times \frac{\text{default.input} - \text{default.cache\_read}}{1{,}000{,}000}$$
  Unlike total `cost`, `cache_savings` checks the **raw catalog fields** without fallback: if either `default.input` or `default.cache_read` is `null` in the catalog, `cache_savings` is `null`.

### Caching, Limits, and Errors

- **Weak `ETag` + `304`**: Every `200` response emits a weak ETag (`W/"..."`) derived from the snapshot content fingerprint and normalized query parameters. Revalidating with `If-None-Match` returns `304 Not Modified` without recomputing or acquiring a compute slot.
- **Compute concurrency**: At most `2` concurrent Insights computations execute at once; additional requests queue for up to `10s` before returning `503 insights_busy` with `Retry-After`. Compute slots are released immediately after computing and JSON-encoding the payload (before writing to the client), and `304` responses bypass the queue.
- **Snapshot window, readiness & resilience**: The in-memory snapshot retains the last `371` UTC days (covering all `53` weekly buckets and the `366`-day overview; `first_seen` still scans full history from `data_since`). Before the first snapshot builds, all three endpoints return `503 insights_unavailable`. If a later refresh fails, the previous snapshot remains served.
- **Response caching**: Responses are computed on demand from the in-memory snapshot; no HTTP response cache is maintained in v1.

## `GET /v1/insights/overview`

Returns the site-wide daily totals for the last `366` UTC days (`today - 365` through `today`, inclusive). Extra query parameters are ignored.

### Complete Response Example

```json
{
  "generated_at": "2026-12-02T12:00:00Z",
  "today": "2026-12-02",
  "data_since": "2026-11-30",
  "cost_basis": "current_catalog",
  "starts": ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02"],
  "partial": [false, false, false, true],
  "final": [true, true, false, false],
  "days": {
    "total_tokens": [null, "2600000", "1800000", "300000"],
    "input_tokens": [null, "2000000", "1300000", "200000"],
    "output_tokens": [null, "600000", "500000", "100000"],
    "cache_read_tokens": [null, "1000000", "700000", "50000"],
    "cache_write_tokens": [null, "0", "40000", "0"],
    "reasoning_tokens": [null, "120000", "90000", "10000"],
    "request_count": [null, "70", "52", "10"],
    "success_count": [null, "69", "51", "10"],
    "ttft_sum_ms": [null, "2401.000", "1950.500", "1000.000"],
    "ttft_samples": [null, "69", "51", "10"],
    "latency_sum_ms": [null, "10000.500", "8200.250", "4000.000"],
    "latency_samples": [null, "69", "51", "10"],
    "model_count": [null, "2", "2", "1"],
    "cost": [null, "62.80", "44.80", "3.28"]
  }
}
```

*(Production responses always contain all `366` consecutive UTC dates `[today - 365, today]`; earlier pre-`data_since` `null` days before `2026-11-29` are abridged above for readability.)*

## `GET /v1/insights/models`

Returns bucketed site totals, Top-N model series, an `other` remainder bucket (`null` when `top=all`), and summaries (`models[]`) for all models active in the current period, including today.

### Query Parameters

| Parameter | Allowed Values | Default |
| --- | --- | --- |
| `granularity` | `day` (last `30` complete UTC days + today = `31` buckets, with period-over-period `previous`), `week` (last `52` complete Monday-start UTC weeks + current week = `53` buckets, `previous` is always `null`) | `day` |
| `top` | integer `1`–`50` or `all` | `10` |
| `rank_by` | `tokens`, `requests`, `cost` | `tokens` |

- **Parameter rules**: Unknown parameters are ignored; invalid values, duplicate known parameters, or malformed query strings (such as invalid `%` escapes or `;` separators) return `400 invalid_parameter` without falling back to defaults. Responses echo the effective `granularity`, `top`, and `rank_by`.
- **Fixed time spans**: `day` always spans the last `30` complete UTC days plus `today` (`31` buckets). `week` always spans the last `52` complete UTC weeks plus the current week (`53` buckets); every bucket starts on a UTC Monday (no clipped first bucket), and `previous` is always `null`.
- **Current period**: `models[]` includes all models with positive-token usage (`total_tokens > 0` on at least one UTC day) in the query window on or after `data_since`, including models active only today but not those active only in the previous period or with only zero-token days. `current`, `cost`, and `cache_savings` include today. Summing `models[].current` across models equals the sum of all `total` buckets for each usage metric.
- **Top-N selection**: `models[]` is ordered by `rank_by` over the current period, including today. Numeric `top` (`1`–`50`) selects the first N models for `series[]` across all buckets and groups the rest under `other`. With `top=all`, `series[]` includes every model in that order and `other` is `null`.
- **Period-over-period comparison**: Compare `current_complete` with `previous`, not `current`. For `day`, `current_complete` covers the last `30` complete UTC days (excluding today), and `previous` covers the `30` complete UTC days immediately before them. Both are `MetricsSummary` objects, or both are `null` when any day of the previous period precedes `data_since` or the granularity is `week`.

### Complete Response Example

```json
{
  "generated_at": "2026-12-02T12:00:00Z",
  "today": "2026-12-02",
  "data_since": "2026-11-30",
  "cost_basis": "current_catalog",
  "granularity": "day",
  "top": "1",
  "rank_by": "tokens",
  "starts": ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02"],
  "partial": [false, false, false, true],
  "final": [true, true, false, false],
  "total": {
    "total_tokens": [null, "2600000", "1800000", "300000"],
    "input_tokens": [null, "2000000", "1300000", "200000"],
    "output_tokens": [null, "600000", "500000", "100000"],
    "cache_read_tokens": [null, "1000000", "700000", "50000"],
    "cache_write_tokens": [null, "0", "40000", "0"],
    "reasoning_tokens": [null, "120000", "90000", "10000"],
    "request_count": [null, "70", "52", "10"],
    "success_count": [null, "69", "51", "10"],
    "ttft_sum_ms": [null, "2401.000", "1950.500", "1000.000"],
    "ttft_samples": [null, "69", "51", "10"],
    "latency_sum_ms": [null, "10000.500", "8200.250", "4000.000"],
    "latency_samples": [null, "69", "51", "10"],
    "cost": [null, "62.80", "44.80", "3.28"]
  },
  "series": [
    {
      "model": "model-alpha",
      "total_tokens": [null, "1500000", "1200000", "300000"],
      "input_tokens": [null, "1000000", "800000", "200000"],
      "output_tokens": [null, "500000", "400000", "100000"],
      "cache_read_tokens": [null, "600000", "500000", "50000"],
      "cache_write_tokens": [null, "0", "40000", "0"],
      "reasoning_tokens": [null, "100000", "60000", "10000"],
      "request_count": [null, "50", "40", "10"],
      "success_count": [null, "49", "39", "10"],
      "ttft_sum_ms": [null, "1200.500", "1350.500", "1000.000"],
      "ttft_samples": [null, "49", "39", "10"],
      "latency_sum_ms": [null, "5000.250", "5800.250", "4000.000"],
      "latency_samples": [null, "49", "39", "10"],
      "cost": [null, "14.80", "11.80", "3.28"]
    }
  ],
  "other": {
    "total_tokens": [null, "1100000", "600000", "0"],
    "input_tokens": [null, "1000000", "500000", "0"],
    "output_tokens": [null, "100000", "100000", "0"],
    "cache_read_tokens": [null, "400000", "200000", "0"],
    "cache_write_tokens": [null, "0", "0", "0"],
    "reasoning_tokens": [null, "20000", "30000", "0"],
    "request_count": [null, "20", "12", "0"],
    "success_count": [null, "20", "12", "0"],
    "ttft_sum_ms": [null, "1200.500", "600.000", "0.000"],
    "ttft_samples": [null, "20", "12", "0"],
    "latency_sum_ms": [null, "5000.250", "2400.000", "0.000"],
    "latency_samples": [null, "20", "12", "0"],
    "cost": [null, "48.00", "33.00", "0.00"]
  },
  "models": [
    {
      "model": "model-alpha",
      "current": {
        "total_tokens": "3000000",
        "input_tokens": "2000000",
        "output_tokens": "1000000",
        "cache_read_tokens": "1150000",
        "cache_write_tokens": "40000",
        "reasoning_tokens": "170000",
        "request_count": "100",
        "success_count": "98",
        "ttft_sum_ms": "3551.000",
        "ttft_samples": "98",
        "latency_sum_ms": "14800.500",
        "latency_samples": "98"
      },
      "current_complete": null,
      "previous": null,
      "first_seen": "2026-11-30",
      "cost": "29.88",
      "cache_savings": "5.18"
    },
    {
      "model": "model-nocache",
      "current": {
        "total_tokens": "1700000",
        "input_tokens": "1500000",
        "output_tokens": "200000",
        "cache_read_tokens": "600000",
        "cache_write_tokens": "0",
        "reasoning_tokens": "50000",
        "request_count": "32",
        "success_count": "32",
        "ttft_sum_ms": "1800.500",
        "ttft_samples": "32",
        "latency_sum_ms": "7400.250",
        "latency_samples": "32"
      },
      "current_complete": null,
      "previous": null,
      "first_seen": "2026-11-30",
      "cost": "81.00",
      "cache_savings": null
    }
  ]
}
```

*(For `granularity=day`, `starts` contains all `31` consecutive UTC dates `[today - 30, today]`; earlier pre-`data_since` `null` days before `2026-11-29` are abridged above for readability.)*

## `GET /v1/insights/models/{model}`

Returns bucketed usage and a summary for a single model. `current`, `cost`, and `cache_savings` include today. `current_complete` and `previous` follow the same complete-day comparison rules as `GET /v1/insights/models`.

### Path and Query Parameters

- `{model}`: Matched case-insensitively against canonical names in the database's `models` table first (preserving access to retired or historically canonical model names), then resolved via the current catalog's aliases and gateway suffixes. Returns `404 model_not_found` if neither matches.
- `granularity`: `day` (default; last `30` complete UTC days + today = `31` buckets, with 30-day `previous` when covered) or `week` (last `52` complete Monday-start UTC weeks + current week = `53` buckets, `previous` always `null`). Follows the same parameter rules as `GET /v1/insights/models` (unknown parameters ignored; invalid values, duplicates, or malformed query strings return `400 invalid_parameter`).
- **`first_seen`**: `YYYY-MM-DD | null` — earliest UTC date on or after `data_since` with `total_tokens > 0` for this model, or `null` when the model is known but has no positive-token day yet (for example, no reports or only zero-token days; covered `buckets` and `current` return explicit zeros).

### Complete Response Example

```json
{
  "generated_at": "2026-12-02T12:00:00Z",
  "today": "2026-12-02",
  "data_since": "2026-11-30",
  "cost_basis": "current_catalog",
  "model": "model-alpha",
  "granularity": "day",
  "starts": ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02"],
  "partial": [false, false, false, true],
  "final": [true, true, false, false],
  "buckets": {
    "total_tokens": [null, "1500000", "1200000", "300000"],
    "input_tokens": [null, "1000000", "800000", "200000"],
    "output_tokens": [null, "500000", "400000", "100000"],
    "cache_read_tokens": [null, "600000", "500000", "50000"],
    "cache_write_tokens": [null, "0", "40000", "0"],
    "reasoning_tokens": [null, "100000", "60000", "10000"],
    "request_count": [null, "50", "40", "10"],
    "success_count": [null, "49", "39", "10"],
    "ttft_sum_ms": [null, "1200.500", "1350.500", "1000.000"],
    "ttft_samples": [null, "49", "39", "10"],
    "latency_sum_ms": [null, "5000.250", "5800.250", "4000.000"],
    "latency_samples": [null, "49", "39", "10"],
    "cost": [null, "14.80", "11.80", "3.28"]
  },
  "current": {
    "total_tokens": "3000000",
    "input_tokens": "2000000",
    "output_tokens": "1000000",
    "cache_read_tokens": "1150000",
    "cache_write_tokens": "40000",
    "reasoning_tokens": "170000",
    "request_count": "100",
    "success_count": "98",
    "ttft_sum_ms": "3551.000",
    "ttft_samples": "98",
    "latency_sum_ms": "14800.500",
    "latency_samples": "98"
  },
  "current_complete": null,
  "previous": null,
  "first_seen": "2026-11-30",
  "cost": "29.88",
  "cache_savings": "5.18"
}
```

*(For `granularity=day`, `starts` contains all `31` consecutive UTC dates `[today - 30, today]`; earlier pre-`data_since` `null` days before `2026-11-29` are abridged above for readability.)*
