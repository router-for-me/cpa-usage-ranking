# Leaderboards and Scoring

[简体中文](leaderboards.zh.md) · [README](../README.md)

`GET /v1/leaderboards/{board}/{period}` reads exclusively from the latest complete published immutable in-memory period snapshot. Allowed boards are `overall`, `usage`, `cost`, `cache`, `success`, and `ttft`; allowed periods are `today`, `yesterday`, `week`, `month`, `year`, and `all`. Backend snapshots retain every eligible participant's full ranking (no Top-100 truncation) and support pagination (`limit`, `offset`, or `page`), full-board case-insensitive name search (`q`), and conditional `ETag` / `304 Not Modified` requests; unrecognized query parameters remain ignored.

## Response Format

```json
{
  "board": "usage",
  "period": "today",
  "start": "2026-12-31",
  "end": "2027-01-01",
  "generated_at": "2026-12-31T12:00:00Z",
  "total": 1280,
  "total_participants": 1280,
  "offset": 0,
  "limit": 100,
  "has_more": true,
  "summary": {
    "total": 1280,
    "leader_client_id": "42",
    "leader_metric": "9007199254740993",
    "min_metric": "100",
    "max_metric": "9007199254740993",
    "median_metric": "420000"
  },
  "top_entries": [
    {
      "rank": 1,
      "client_id": "42",
      "display_name": "Example",
      "avatar_id": "1",
      "avatar_url": "https://avatars.githubusercontent.com/u/583231?v=4",
      "reporting_clients": ["cpa-usage-keeper", "oh-my-cpa"],
      "metric": "9007199254740993"
    }
  ],
  "entries": [
    {
      "rank": 1,
      "client_id": "42",
      "display_name": "Example",
      "avatar_id": "1",
      "avatar_url": "https://avatars.githubusercontent.com/u/583231?v=4",
      "reporting_clients": ["cpa-usage-keeper", "oh-my-cpa"],
      "metric": "9007199254740993"
    }
  ]
}
```

### Query Parameters (Pagination & Full-Board Search)

| Parameter | Meaning | Defaults & Bounds |
| --- | --- | --- |
| `limit` | Entries per page | Default `100`, range `1`–`500` |
| `offset` | 0-based entry offset | Default `0`, range `0`–`10,000,000`; mutually exclusive with `page` |
| `page` | 1-based page number (`offset = (page - 1) * limit`) | Range `1`–`1,000,000`; mutually exclusive with `offset` |
| `q` | Case-insensitive substring filter over `display_name` across the full board | Trimmed, up to `100` Unicode runes; search concurrency is bounded (`503 leaderboard_busy` + `Retry-After` on saturation) |

- Parameterless calls (or `offset=0&limit=100` without `q`) return page 1 (first 100 entries) for backward compatibility and bandwidth safety, served from a lazily cached pre-encoded JSON + pre-compressed gzip hot page with zero per-request JSON marshaling or gzip compression.
- `total` is the total matching entries for the current query; `total_participants` is the unfiltered total count on the board; `has_more` indicates whether subsequent pages exist; `summary` carries full-board extremes and exact median (`null` when empty); `top_entries` carries the board's top 3 (`[]` when empty) so paginated views keep consistent podiums and full-board bar ratios.
- Responses emit `Cache-Control: no-cache` and a weak `ETag`, short-circuiting matching `If-None-Match` requests to `304 Not Modified` before running search scans or JSON encoding.
- `start` is inclusive and `end` is exclusive in UTC dates (`all` uses `start: "0001-01-01"` and `end: null`).
- `generated_at` is the UTC start time of the published cache build round, not a client's last report time.
- `client_id`, `avatar_id`, and `metric` are decimal strings to preserve exact precision. Except for integer `usage` tokens, metrics have two decimal places. `rank` is a JSON integer. Display names are plain text. `avatar_url` is a nullable allowlisted GitHub avatar URL (`https://avatars.githubusercontent.com/...` when synced via GitHub OAuth, or `null` when unavailable); clients render `avatar_url` by default and fall back to `avatar_id` in the built-in [avatar catalog](catalogs.md#avatar-catalog) when `avatar_url` is `null` or fails to load.
- `reporting_clients` is a sorted, deduplicated list of the latest non-empty panel slug from each writer on the seat, or `[]` if none were reported. The list is independent of the ranking period and score and updates on the regular cache refresh.
- Empty views return `200` with `entries: []`, `summary: null`, and `top_entries: []`. Before the requested period first publishes a snapshot, the endpoint returns `503` (`leaderboard_unavailable`). Invalid board, period, or managed query parameters return `400` (`invalid_parameter`); unrecognized extra query parameters are ignored. Public read requests share a per-IP/global rate limit (`429 public_read_rate_limited` with `Retry-After` and CORS headers). `GET` responses of at least `1,024` bytes are gzip-compressed when the client sends `Accept-Encoding: gzip` (with non-zero `q`), with `Vary: Accept-Encoding` emitted on `GET`/`HEAD` responses that pass the rate limit. A failed period retains its prior snapshot with the original bounds and `generated_at`; other periods can still refresh.
- Responses never expose credentials, digests, dedicated `github_id` fields, CPA `server_id`s, IP addresses, or score breakdowns (note that standard GitHub `avatar_url` paths on `avatars.githubusercontent.com` may embed the user's public GitHub numeric ID).

### Cross-Board Participant Summary

`GET /v1/leaderboards/{board}/{period}/participants/{client_id}` resolves a seat in `O(1)` directly from the published period snapshot and returns its exact rank and metric across all five public showcase boards (`usage`, `cost`, `cache`, `success`, `ttft`), full-board summaries (`board_summaries`), and the reference `#1` leader profile/metrics for `{board}` (`reference_leader`, `reference_metrics`):

- Supports `GET`, `HEAD`, `OPTIONS`, shared public read rate limiting, gzip compression, and `ETag` / `304 Not Modified`.
- `client_id` must be a canonical positive integer (no leading zeros); invalid IDs return `400 invalid_parameter`, and seats absent from the period return `404 participant_not_found`.
- Unranked dimensions appear as explicit `null` in `standings`. The web inspector uses this single lightweight endpoint to render exact 5-axis radar profiles for any rank without downloading full sibling boards.

### Overall Detail Values

Only `overall` entries include an additional `details` object computed from the same period totals and cache round:

```json
{
  "total_tokens": "100",
  "request_count": "4",
  "success_rate": "75.00",
  "cache_read_rate": "35.71",
  "ttft_mean_ms": "75.00",
  "latency_mean_ms": null
}
```

| Field | Meaning |
| --- | --- |
| `total_tokens` | Exact total tokens as an int64 decimal string |
| `request_count` | Exact accepted execution count as an int64 decimal string |
| `success_rate` | Observed `success_count / request_count * 100` (**not** the Wilson success score) |
| `cache_read_rate` | `cache_read_tokens / input_tokens * 100`; `null` when `input_tokens == 0` |
| `ttft_mean_ms` | `ttft_sum / ttft_samples` in milliseconds; `null` when unmeasured or nonpositive |
| `latency_mean_ms` | `latency_sum / latency_samples` in milliseconds; `null` when unmeasured or nonpositive |

Percentages (`"0.00"`–`"100.00"`, clamped to `[0, 100%]`) and means are decimal strings rounded to two decimal places. Cross-day means weight sums by sample counts rather than averaging daily averages. Measured zero percentages stay `"0.00"`; missing values and nonpositive duration means are explicit JSON `null` (rendered as `—`). Other boards do not include `details`.

## Periods and Eligibility

| Period | UI Label | UTC Range (`[start, end)`) |
| --- | --- | --- |
| `today` | Today (`今日`) | Current UTC calendar day `[today, tomorrow)` |
| `yesterday` | Yesterday (`昨日`) | Previous UTC calendar day `[yesterday, today)` |
| `week` | Weekly (`周榜`) | Previous complete Monday-start UTC week `[last Mon, this Mon)` |
| `month` | Monthly (`月榜`) | Previous complete UTC calendar month `[1st of last month, 1st of this month)` |
| `year` | API only | Current UTC calendar year (combines finalized monthly rows and unsettled daily rows) |
| `all` | API only | All-time cumulative totals |

- Because the open reporting window includes UTC yesterday, `week` on Mondays and `month` on the 1st can still update until yesterday closes.
- Eligibility requires an **enabled, non-hidden, non-withdrawn** seat with at least one accepted execution and either `success_count > 0` or `total_tokens > 0` in the selected UTC period (excluding all-failed zero-token seats; no minimum sample count or success rate threshold). The four totals-based single-metric boards (`usage`, `cache`, `success`, `ttft`) and `overall` `details` use all-model totals (`model_id = 0`), while the `overall` composite score and the `cost` board additionally read per-model rows (`model_id > 0`) in the same read-only snapshot (`overall` falls back to a neutral unattributed row for any residual totals not covered by model rows, whereas `cost` only prices conserved `model_id > 0` rows and never fabricates cost for unattributed totals).
- Seat profiles, flags, and statistics are read in one consistent SQLite snapshot; banned, hidden, and withdrawn seats are filtered **before** candidate limits and scoring references.
  - Hiding (`ranking_hidden`) still permits reports; banning (`disabled`) and [withdrawal](integration.md#withdraw-an-entire-seat) reject reports. See [Admin Console](admin.md) and [Storage & Caching](storage.md).

## Scoring and Ranking Rules

| Board | Metric | Eligibility & Sort Order |
| --- | --- | --- |
| `overall` | 0–100 composite points | Any eligible seat; sorted descending by integer hundredths of points |
| `usage` | Matched `total_tokens` | Requires `total_tokens > 0`; sorted descending by exact int64 value |
| `cost` | Estimated reference total spend (`USD`) | Requires strictly positive priced usage across conserved `model_id > 0` rows using `models.json` `default` prices; sorted descending by published cents (`0.01 USD`) |
| `cache` | `cache_read_tokens / input_tokens * 100` | Requires `input_tokens > 0`; sorted descending |
| `success` | Two-sided 95% Wilson lower bound (`0`–`100` points) | Requires `success_count > 0`; sorted descending |
| `ttft` | Measured mean TTFT (`ms`) | Requires `ttft_samples > 0` and a strictly positive mean; sorted **ascending** (lower is better) |

### Total Cost Calculation (`cost`)

During each leaderboard cache build round, `cost` computes each seat's estimated total spend in `USD` using the round's pinned read-only `models.json` catalog (`prices.default`, in `USD` per `1,000,000` tokens) and exact decimal integer arithmetic:

- Cost scoring is enabled only when the active catalog declares (or defaults to) `currency: "USD"` and `price_unit: "per_million_tokens"` (case-insensitive after trimming). Catalogs declaring another currency or token unit still load for model ingestion and relative tier scoring, while `cost` stays empty rather than publishing unconverted or unscaled USD estimates.
- For each conserved `model_id > 0` row, tokens are split without double counting: `cache_read_tokens` and `cache_write_tokens` are clamped within `input_tokens` so `uncached_input = input_tokens - cache_read_tokens - cache_write_tokens`; `output_tokens` already includes `reasoning_tokens` and is billed once at `default.output`. Unclassified remainder tokens (`total_tokens - input_tokens - output_tokens`) are not estimated.
- When `default.cache_read` or `default.cache_write` is `null` (for example providers that bill cache writes at the standard input rate or do not offer prompt caching), that token bucket falls back to `default.input`. Missing/unpriced models, explicitly free (`"0"`) models, non-default tiers (`priority`/`flex`), and unattributed `model_id = 0` fallback rows (such as when `ModelRows` exceeds its read budget) contribute `$0` without failing the build.
- Exact per-model costs are summed across the seat and rounded **half-up to `0.01 USD`** (decimal string without currency symbol, e.g. `"123.45"`). Seats must have strictly positive pre-rounding priced spend to appear on `cost` (excluding free-only and unpriced-only seats). Results are reference estimates from official list prices, not real invoices.

### Overall Composite Formula (FCIS — Max 100 Points)

The `overall` board uses a **Fair Case-Mix & Compute-Adjusted Composite Score (FCIS)** designed to compare diverse real-world workloads (long-context coding agents, stateless batch translation, deep reasoning, non-streaming clients, and open-weight vs. frontier models) while preserving incentive compatibility against unclassified-token omission, self-baseline inflation, selective timing-metric dropping, and zero-success poisoning:

1. **Compute-Equivalent Work Units ($W_i$)**:
   - Each canonical model in `models.json` derives a read-only **model tier factor** $\tau_m$ from its `default` reference prices ($u_m = P^{\text{in}}_m + 0.25\, P^{\text{out}}_m$, evaluated in log space via $\ln(0.8\,P^{\text{in}}_m + 0.2\,P^{\text{out}}_m) + \ln(1.25)$ to avoid `float64` overflow): explicitly free models (`"0"`/`"0"`) use `0.35`, models without both `default.input` and `default.output` prices (or residual `model_id = 0` rows) use neutral `1.00`, extreme overflowed prices clamp to `1.80` (excluded from the catalog median), and finite positive priced models use $\operatorname{clamp}((u_m / u_{\text{med}})^{0.25},\; 0.50,\; 1.80)$ against the catalog median $u_{\text{med}}$.
   - Cache capability (`CacheCapable`) is fixed strictly by the model catalog: models with both `default.input` and `default.output` present and `default.cache_read == null` are marked non-cacheable; all other models (including unpriced/partial-price and residual `model_id = 0` rows) default to cache-capable. Observed `cache_read_tokens` never flips a model's branch.
   - For cache-capable models with `input_tokens > 0`, scenario-expected cacheability is estimated from average input depth $\bar{I}_{i,m} = I_{i,m} / \max(1, N_{i,m})$ and output-to-input ratio $O_{i,m} / I_{i,m}$:
     $$\pi_{i,m}^{\text{exp}} = 0.94 \cdot \frac{\bar{I}_{i,m}}{\bar{I}_{i,m} + 8000} \cdot \frac{1}{1 + 4\,(O_{i,m} / I_{i,m})}$$
   - Per-model compute-equivalent work combines effective input (discounted by scenario-expected cacheability at `0.10×`, never actual cache hits so improving cache reuse is strictly monotone), unclassified remainder $U_{i,m} = \max(0, T_{i,m} - I_{i,m} - O_{i,m})$ conservatively weighted at `0.10×` (so omitting `input_tokens` never outperforms honest classified reporting), and output tokens (`5.0×`):
     $$W_i = \sum_m \tau_m \Big( I_{i,m}(1 - 0.90\,\pi_{i,m}^{\text{exp}}) + 0.10\, U_{i,m} + 5.0\, O_{i,m} \Big)$$
     (for catalog non-cacheable models, $\pi_{i,m}^{\text{exp}} = 0$). If a seat's per-model rows fail integer conservation against `model_id = 0` totals (or overflow on summation), scoring falls back cleanly to the authoritative `model_id = 0` row.

2. **Calibration Cohort & Usage Scale (`40` pts, $U_i \in [0, 1]$)**:
   - Only **calibration-eligible seats** (two-sided 95% Wilson lower bound $w_i^- \ge 0.65$ and effective `success_count >= 30`) contribute to the usage frontier $W_{\text{ref}}$ and per-model/global speed baselines, preventing zero-success or unstable high-token seats from poisoning scores for healthy participants.
   - Usage scale uses dimensionless frontier log normalization with whale winsorization ($4\,W_{(2)}$) and period floors (`day`: `80M`, `week`: `250M`, `month`: `600M`, `year`/`all`: `800M` work units), invariant to long-tail casual signups:
     $$W_{\text{ref}} = \max\!\big(W_{\text{floor}},\; \min(W_{(1)},\; 4\, W_{(2)})\big), \qquad U_i = \min\!\left(1,\; \frac{\ln(1 + 500 \cdot W_i / W_{\text{ref}})}{\ln(501)}\right)$$

3. **Reliability (`28` pts, $Q_i^{\text{rel}} \in [0, 1]$)**: Failure-sensitive curve built on the two-sided 95% Wilson lower bound $w_i^-$ of `success_count / request_count` (sharply distinguishing `95%–100%` success rates):
   $$Q_i^{\text{rel}} = 0.40\, w_i^- + 0.60 \cdot \frac{1}{1 + (1 - w_i^-) / 0.05}$$

4. **Leave-One-Out Case-Mix Standardized Responsiveness (`18` pts, $Q_i^{\text{spd}} \in [0, 1]$)**: Indirect standardization ($O/E$) with **leave-one-out (LOO)** baselines and hierarchical empirical Bayes shrinkage:
   - Each calibration-eligible seat contributes per-model TTFT/E2E latency and workload to its model's baseline pool with a per-seat vote cap of `500` samples so no single giant seat monopolizes a model's benchmark. When scoring seat $i$, seat $i$'s own contribution is excluded via numerically stable prefix/suffix means from both the model pool and the tier-normalized global median prior (each seat's timing is normalized against the catalog neutral tier anchor `1.0` via $\max(0.25, \tau_m)$ and shrunk with `3` prior seats toward defaults `3000 ms` TTFT / `10000 ms` E2E latency, keeping the anchor completely independent of seat $i$'s model mix), and the model pool shrinks with $\kappa_{\text{model}} = 50$ toward $\text{prior} \cdot \max(0.25, \tau_m)$.
   - Per-row workload factors clamp within `[0.50, 2.50]` using smoothing constants `10000` (TTFT load $q_{\text{TTFT}} = (I_{\text{effTTFT}} + 2\,R) / \max(1, N)$ with $I_{\text{effTTFT}} = I(1 - 0.85\,\pi^{\text{exp}})$ for cache-capable models) and `20000` (E2E latency load $q_{\text{lat}} = q_{\text{TTFT}} + 4\,O / \max(1, N)$), with default loads `20000` / `40000` when no peers exist.
   - **Per-model independent scoring with isolated channels & monotone partial-coverage gating**: each model row is scored independently and weighted by its fixed request share ($N_{i,m} / N_i$) across separate TTFT (`70%`) and E2E latency (`30%`) channels—aggregate E2E latency is never substituted into the TTFT slot. For each channel, effective coverage is $\text{cov} = \min(1, \text{samples}_m / N_{i,m}) \cdot (S_i / N_i)$:
     - When a channel covers all reported requests on that model row ($\text{samples}_m \ge N_{i,m} > 0$, since reports may also include timings for failed requests up to $N_{i,m}$), its $O/E$ shrinks toward `1.0` using sample confidence $\frac{n}{n + 30}$ and peer-comparison confidence $0.25 + 0.75 \cdot \frac{w_{\text{peer}}}{w_{\text{peer}} + 100}$, maps to $q_{\text{OE}} = 1 / (1 + \widehat{\text{OE}})$, and awards $\text{cov} \cdot (0.20 + 0.80\, q_{\text{OE}}) \in [\text{cov}\cdot 0.20,\; \text{cov}\cdot 1.00]$.
     - When a channel only partially covers reported requests ($\text{samples}_m < N_{i,m}$), it awards a conservative mean-independent floor $\text{cov} \cdot 0.20$. Because any full-coverage row scores at least $\text{cov}_{\text{full}} \cdot 0.20$ and any partial-coverage row drops strictly with $\text{cov}$, omitting any slow timing sample—even when failed-request timings were recorded or an outlier is arbitrarily large—never raises a model's responsiveness contribution, while genuine non-streaming (`stream: false`) and mixed-streaming clients still earn positive latency credit strictly above clients that strip timing metrics (`0`).

5. **Scenario-Calibrated Cache Efficiency (`14` pts, $Q_i^{\text{cch}} \in [0, 1]$)**:
   - Seats reporting zero classified `input_tokens` across all rows earn `0`.
   - Otherwise, cache efficiency weights cache-capable input, catalog non-cacheable input, and any unclassified remainder tokens together so omitting `input_tokens` on a low-cache row never increases cache points:
     - Cache-capable input (`cacheableInput > 0`): observed cache hit rate is computed over `cacheableInput + cacheableUnclassified` (treating omitted classification on cache-capable rows as zero-hit potential input) and shrinks toward the combined expected cache rate with a `500,000`-token prior to produce $\hat{r}_i$, then scores observed vs. expected miss rate via $1 / (1 + (1 - \hat{r}_i) / \max(0.02, 1 - \pi_i^{\text{exp}}))$.
     - Catalog non-cacheable input (`nonCacheableInput > 0`): starts at neutral `0.50` and rises monotonically to `1.00` as `0.50 + 0.50 * min(1, observedCacheRead / nonCacheableInput)` if cache hits are observed, eliminating any `0 -> 1` drop.
     - Unclassified remainder tokens remain in the final denominator with `0` numerator credit.

6. **Maturity Gate & Non-Compensatory Reliability Guardrail**:
   - Quality terms (`reliability`, `responsiveness`, `cache`) are gated by period-independent statistical sample maturity $M_i = \frac{S_i^{\text{succ}}}{S_i^{\text{succ}} + 60} \cdot \frac{W_i}{W_i + 3{,}000{,}000}$ so small-sample probes cannot harvest full quality points.
   - Seats with $w_i^- < 0.65$ incur a global guardrail multiplier $R_{\text{guard}} = (w_i^- / 0.65)^{0.85}$ (zero successes yield `0.00`).

Each weighted component (`40`, `28`, `18`, `14` after gating and guardrail) is rounded **half-up to `0.01` points** before summation; missing components are not redistributed.

### Rounding, Ties, and Pagination

- `cost`, `cache`, `success`, and `ttft` metrics are rounded half-up to two decimal places before sorting and publication; equal published metrics tie.
- Ties receive standard competition ranks (`1, 1, 3`) and are ordered deterministically by stable `client_id` without altering rank.
- Each board **retains all eligible participants** after evaluating all candidates and scoring references (bounded only by system candidate and memory safeguards, with no Top-100 truncation); HTTP clients browse full standings via `limit` / `offset` (or `page`).
- Metrics reflect self-reported client data and are not controlled performance certifications or SLA guarantees.

## Web UI Presentation

- The web dashboard exposes the five public showcase boards (`usage`, `cost`, `cache`, `success`, `ttft`) across `today`, `yesterday`, `week`, and `month` (defaulting to `usage/today`; the backend `overall` API remains available for downstream migration), with server-backed pagination (`50` / `100` per page, page navigation & jump, hover prefetch, and `/` URL query synchronization), full-board debounced server search, and distinct loading, empty, and error states. While a reload is pending or failing, any retained table keeps its own board, period, and `generated_at` label.
- Row and card progress bars scale against the full-board `summary` extremes on every page; below-the-fold rows and Bento cards use `content-visibility: auto` to defer off-screen layout/paint; inspecting any participant calls the `O(1)` cross-board summary endpoint for exact 5-axis radar profiles and full-board percentiles.
- Participant avatars default to the seat's allowlisted GitHub `avatar_url` (loaded with `referrerpolicy="no-referrer"`), falling back cleanly through the seat's built-in catalog `avatar_id`, the catalog default avatar, and the neutral brand mark if GitHub's avatar is absent or fails to load.
- Numeric columns use aligned tabular figures. Token and request counts use compact `K` (`1,000`), `M` (`1,000,000`), and `B` (`1,000,000,000`) units computed with exact `BigInt` integer arithmetic before rounding to two decimals—never converting int64 counters through JavaScript `Number`. Total cost always shows the full USD amount with comma grouping and two decimal places (`$1,234,567.89`). The tooltip preserves the original precision and includes the `USD` suffix.
- Durations adapt across `ms`, `s`, `m`, `h`, and `d`; positive sub-millisecond values show `<1 ms` (or `0 ms` when rounded to `0.00`), and missing or nonpositive values show `—`. Numbers and units are separated by a space (`1.20 B`, `99.00 %`, `1.75 s`).
- Compact formatting is display-only and does not affect API precision, scoring, or tie-breaking.
