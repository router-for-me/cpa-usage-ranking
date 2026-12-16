# Client Integration Guide

[简体中文](integration.zh.md) · [README](../README.md)

This guide defines the public HTTP JSON protocol for any usage collector, gateway, or dashboard that reports usage snapshots or displays leaderboards. Clients read and aggregate local data independently; the server requires no client SDK, specific database, or upstream event schema.

## Endpoints Overview

All paths are relative to the deployment's HTTPS origin (for example `https://ranking.example.com`).

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/v1/clients/register/start` | Writer `Bearer <secret>` | Submit CPA `server_id`, optional `return_to`, and optional fallback `avatar_id`; receive `request_id` and `authorize_url` |
| `POST` | `/v1/clients/register/complete` | Same `Bearer <secret>` | Complete registration after GitHub authorization (syncs display name, GitHub `avatar_url`, and explicit fallback `avatar_id`) |
| `POST` | `/v1/clients/withdraw` | Registered `Bearer <secret>` | Withdraw the entire seat |
| `PUT` | `/v1/clients/report/{utc_day}` | Registered `Bearer <secret>` | Atomically replace the seat's full cumulative snapshot for one UTC day |
| `GET` / `HEAD` / `OPTIONS` | `/v1/leaderboards/{board}/{period}` | None | Fetch the latest published Top-100 leaderboard cache (public read-only CORS and optional `gzip` enabled) |
| `GET` / `HEAD` / `OPTIONS` | `/v1/insights/overview` | None | Fetch the last 366 UTC days of columnar site-wide aggregates (weak `ETag` / `304`, public read-only CORS, optional `gzip`) |
| `GET` / `HEAD` / `OPTIONS` | `/v1/insights/models` | None | Fetch bucketed Top-N / `all` model trends and period summaries including today (weak `ETag` / `304`, public read-only CORS, optional `gzip`) |
| `GET` / `HEAD` / `OPTIONS` | `/v1/insights/models/{model}` | None | Fetch one model's bucketed trends and period summary including today (weak `ETag` / `304`, public read-only CORS, optional `gzip`) |
| `GET` / `HEAD` / `OPTIONS` | `/v1/models` | None | Fetch the active canonical model, alias, and reference-price catalog (`ETag` / `304`, public read-only CORS enabled) |
| `GET` / `HEAD` / `OPTIONS` | `/avatars/catalog.json` | None | Fetch the built-in fallback avatar catalog, default ID, and relative asset paths (CORS + cross-origin resource policy) |
| `GET` / `HEAD` / `OPTIONS` | `/avatars/{path}` | None | Fetch a fallback avatar WebP binary (`HEAD` returns headers only; CORS + cross-origin resource policy) |
| `GET` / `HEAD` | `/healthz` | None | Liveness probe (`200 {"status":"ok", ...}` plus build `version` and `commit`) |
| `GET` / `HEAD` | `/readyz` | None | Readiness probe (`200` when DB, catalogs, and at least one period snapshot are ready; `503` otherwise) |

Browsers also traverse `/auth/github/authorize` and `/auth/github/callback` during OAuth authorization; these are browser redirect routes rather than JSON client APIs. When unready or if SQLite becomes unavailable, `/readyz` returns `503 {"status":"not_ready","reason":"initializing_or_unavailable"}` (not the business `error.code` envelope).

**Transport and privacy requirements:**
- Always use **HTTPS** in production. Loopback HTTP is only for local development or behind a trusted TLS-terminating reverse proxy.
- Send UTF-8 JSON with `Content-Type: application/json` (omitting `Content-Type` or adding `charset` is accepted; registration and report bodies support `identity` and `gzip` `Content-Encoding` within their size limits).
- Never place Bearer secrets in URLs, request bodies, logs, public pages, or source repositories. Never upload upstream model API keys, prompts, or response payloads.
- Clients that only display leaderboards need no registration or credentials.

## Credentials, Registration, and Withdrawal

### Client-Owned Credentials

Before the first registration attempt, each reporting installation generates **32 bytes from a cryptographically secure random source**, encodes them as **43-character unpadded `base64url`** (RFC 4648 URL alphabet `A–Z a–z 0–9 - _`, no `=` or whitespace), and persists the secret durably in protected storage.

- **Distinct from `server_id`**: The Bearer secret is a per-writer **authentication key** used on every registration, report, and withdrawal request (daily reports do not call GitHub again). By contrast, `server_id` is a non-secret CPA instance identifier paired with the GitHub user ID to select the ranking seat.
- Send exactly one `Authorization: Bearer <secret>` header (scheme is case-insensitive; optional surrounding whitespace, standard `base64` alphabet, or a single trailing `=` padding character is also tolerated for the same 32 decoded bytes).
- The server decodes the token to 32 bytes and stores only the **32-byte `SHA-256` digest of the decoded bytes**—never the raw secret.
- Each reporting installation uses its own credential; multiple writers for the same seat must not share a secret.
- The server does not generate secrets, rotate credentials, issue sessions, or recover lost secrets. Keeping only `client_id` is insufficient for reporting or retries.

### GitHub OAuth Registration Flow

```mermaid
sequenceDiagram
    participant C as Client
    participant B as User Browser
    participant R as Ranking Server
    participant G as GitHub
    Note over C: Generate & persist 32-byte Bearer secret locally
    C->>R: POST /v1/clients/register/start (server_id, return_to?, avatar_id?, Bearer)
    R-->>C: 200 {request_id, authorize_url} (no seat yet)
    C->>B: Open authorize_url
    B->>R: GET /auth/github/authorize
    R-->>B: Redirect to GitHub with state, PKCE & browser cookie (re-openable until callback)
    B->>G: User approves or denies
    G-->>B: Redirect to /auth/github/callback
    B->>R: GET /auth/github/callback
    R->>G: Exchange code & read GitHub user ID, display name, and avatar_url
    R-->>B: Record decision & redirect to allowlisted return_to (or render static completion page)
    C->>R: POST /v1/clients/register/complete (request_id, same Bearer)
    R-->>C: 201 new seat / 200 reused or recovered / 202 pending / error
```

#### Step 1: Start Registration

```http
POST /v1/clients/register/start
Authorization: Bearer <secret>
Content-Type: application/json

{
  "server_id": "550e8400-e29b-41d4-a716-446655440000",
  "return_to": "http://localhost:3001/settings?tab=ranking#status",
  "avatar_id": "12"
}
```

- `server_id`: Persistent, nonzero UUID identifying the CPA instance. Outer whitespace is trimmed, and both standard 36-character hyphenated (`8-4-4-4-12`) and 32-character compact hex UUIDs are accepted (normalized to 36-character lowercase hyphenated; all-zero UUID is rejected). Matches CPA's `server.server-id`, readable from CPA's `GET /v8/management/server/server-id` or the `X-CPA-SERVER-ID` header on authenticated management responses. Multiple collectors reporting for the same CPA instance must submit its shared `server_id` rather than inventing independent UUIDs.
- `return_to` (optional, best-effort redirect hint): Omit, pass `null`, or pass blank text to show a static bilingual completion/cancellation page (`200 OK`, strict CSP, `Referrer-Policy: no-referrer`). A nonempty value must be a syntactically valid absolute HTTP(S) URL without userinfo, spaces, backslashes, or control characters; malformed or unsafe values return `400 invalid_request`. Only `localhost`, `127.0.0.1`, `[::1]` (with optional local port), the exact `RANKING_PUBLIC_ORIGIN`, and origins listed in `RANKING_REGISTRATION_ALLOWED_RETURN_ORIGINS` trigger a `302 Found` redirect after callback (preserving path, query, and fragment; never put secrets in them). Other syntactically valid HTTP(S) origins are still accepted (`200 OK`) and fall back to the static completion/cancellation page so self-hosted clients can complete registration via `POST /v1/clients/register/complete`.
- `avatar_id` (optional): Positive int64 decimal string without leading zeros (for example `"12"`, outer whitespace tolerated) or positive JSON integer (`12`) matching an entry in `GET /avatars/catalog.json`. Sets the seat's **fallback** built-in catalog avatar used when the synced GitHub avatar (`avatar_url`) is unavailable or fails to load. Omit or pass `null` when the user did not actively pick a fallback avatar (for example headless mode, automatic recovery, or adding another writer)—new seats fall back to `default_avatar_id` (`"1"`), while existing seats preserve their current fallback `avatar_id` instead of overwriting it. Malformed values (`""`, `"0"`, `0`, negative numbers, leading zeros, non-numeric) return `400 invalid_request`; valid positive IDs absent from the catalog return `422 invalid_avatar`.
- `200 OK` returns `{"request_id":"...","authorize_url":"https://ranking.example.com/auth/github/authorize?request_id=..."}`. Save `request_id` (valid for up to 10 minutes; when the server-wide 2,000-transaction capacity is full, terminal `denied`, `failed`, or oldest `completed` records may be evicted early, causing `complete` to return `410 registration_request_expired` so clients can start a new registration with the original Bearer secret without waiting out the 10 minutes) and open `authorize_url` unchanged in the user's browser. This step grants no write permission.

#### Step 2: Browser Authorization

- Ranking binds the browser flow using an `HttpOnly; SameSite=Lax` cookie (`__Host-ranking-github-<state>` with `Secure` on HTTPS origins; `ranking-github-<state>` without `Secure` only for local loopback HTTP development origins), per-attempt state, and `S256` PKCE.
- Link-preview or browser prefetch requests (`Purpose` or `Sec-Purpose` containing `prefetch`) receive `204 No Content` (`Cache-Control: no-store`) without consuming or rotating authorization state.
- While a request is still in `pending` or `authorizing` stage and unexpired, reopening `authorize_url` rotates `(state, browser cookie, PKCE)` cleanly so a misfired tab or chat preview does not strand the user (rapid loops are bounded at `6` opens per minute per `request_id`, returning `429 registration_rate_limited` with `Retry-After`); once callback verification begins (`verifying` and terminal stages), reopening is rejected.
- The server exchanges the authorization code server-side to read the authenticated GitHub user (`id`, `name`/`login`, and `avatar_url`)—requesting no repository or email scopes and storing no GitHub token. GitHub `avatar_url` values are strictly allowlisted to `https://avatars.githubusercontent.com/<path>[?<query>]` (`<= 512` bytes, no port, userinfo, fragment, traversal, or control characters); missing or unrecognized URLs degrade smoothly to empty/`null` without failing OAuth.
- After recording approval or denial, Ranking sets `Referrer-Policy: no-referrer`. It redirects (`302 Found`) to the exact saved destination without adding parameters only if it still passes the allowlist; otherwise it renders the static page. Ranking never makes a server-side request to that URL. A browser return is **not** proof of registration.

#### Step 3: Complete Registration

```http
POST /v1/clients/register/complete
Authorization: Bearer <same-secret-as-start>
Content-Type: application/json

{"request_id": "<original-request-id>"}
```

- `202 Accepted` with `Retry-After` (seconds, empty body): waiting for browser authorization; retry with the same `request_id` and Bearer secret after that delay.
- `201 Created`: new ranking seat created.
- `200 OK`: existing seat reused or committed completion recovered.

Success response (`client_id` and `avatar_id` are positive int64 decimal strings; `avatar_url` is a nullable allowlisted GitHub avatar URL):

```json
{"client_id": "42", "display_name": "Alice", "avatar_id": "12", "avatar_url": "https://avatars.githubusercontent.com/u/583231?v=4"}
```

**Seat identity, profile sync, and recovery rules:**
- **Seat key**: Uniquely identified by **`(GitHub numeric user ID, server_id)`**. Additional writers for the same pair share the seat; a credential can never be rebound to another seat.
- **Account seat limit**: Each GitHub account may have five seats by default, including withdrawn seats. An existing unbanned seat can still add writers. An account with any banned seat cannot create new seats.
- **Profile sync on authorization**: Every completed GitHub authorization (`201 Created` new seat, or `200 OK` active reuse / withdrawn rejoin) normalizes the current GitHub `name` (falling back to `login` when empty or invisible) using Unicode NFKC, cleaning control/line-separator/bidi characters, trimming outer whitespace, and safely truncating to `≤32` code points / `≤128` UTF-8 bytes on rune boundaries (requiring at least one visible character) and syncs it to `clients.display_name`. It also validates and syncs the GitHub user's `avatar_url` (strictly allowlisted to `https://avatars.githubusercontent.com/...`, `≤512` bytes; missing or invalid values degrade to empty / JSON `null` without failing authorization) to `clients.avatar_url`. Leaderboards and user views display `avatar_url` by default and fall back to the built-in avatar catalog (`avatar_id` → `default_avatar_id` → neutral brand icon) when `avatar_url` is `null` or fails to load. If `avatar_id` was explicitly passed in `start`, `clients.avatar_id` updates to that fallback selection; if `avatar_id` was omitted or `null`, new seats use the catalog default (`"1"`) and existing seats keep their current fallback `avatar_id` unchanged. Clients should **omit `avatar_id`** (rather than hardcoding `"1"`) whenever the user did not actively pick a fallback avatar. Any rejoin or actual `display_name`, `avatar_url`, or `avatar_id` change triggers an asynchronous leaderboard cache refresh. Duplicate names are allowed; render `display_name` as escaped plain text. There is no separate post-registration profile-edit endpoint.
- **Closed registration vs. existing credentials**: When `RANKING_REGISTRATION_ENABLED=false` (with GitHub OAuth configured), already-bound writer credentials can still run `start` → `authorize` → `complete` to recover lost responses or rejoin a withdrawn seat; only unbound credentials receive `503 registration_closed`.
- **Lost-response recovery**: If a `start` response is lost, call `start` again with the same secret. If a `complete` response is lost or times out, retry `complete` with the same `request_id` and secret while the record is retained; if it has expired or was evicted early when the 2,000-transaction table filled (`410 registration_request_expired`), keep the **same secret** and run `start` → authorize → `complete` again with the same GitHub account and `server_id` (no need to wait out the 10 minutes).
- **GitHub exchange failure**: If the server-side GitHub token exchange or user lookup fails, that transaction is marked `failed`: retrying the same `request_id` returns `500 internal_error` while the record remains retained, or `410 registration_request_expired` once expired or evicted early under capacity pressure. Once GitHub recovers, start a **new `request_id`** with the **original Bearer** and authorize again without waiting out the 10-minute window.
- **Disabled, withdrawn, and GitHub revocation**: Clients cannot clear a `disabled` (admin-banned) seat by retrying or re-authorizing—only an operator can unban it. If a withdrawn seat is also banned, completing a new registration returns `403 client_disabled`. Unbanning does not itself restore the seat. Revoking the OAuth app on GitHub does **not** revoke already-bound writers; call `POST /v1/clients/withdraw` to stop a seat.

### Withdraw an Entire Seat

```http
POST /v1/clients/withdraw
Authorization: Bearer <registered-writer-secret>
```

- `204 No Content` confirms the seat is marked withdrawn in SQLite (idempotent if repeated by any writer of that seat; any optional query parameters or small request body such as `{}` are ignored and never override Bearer authentication).
- Withdrawal immediately blocks reports from **every writer** on the seat. Retrying an already completed registration while the seat is withdrawn returns `403 client_withdrawn` and does not restore it. The next successful cache build excludes the seat from all leaderboards and scoring references. Other seats are unaffected.
- **To rejoin**, run `start` → GitHub authorization → `complete` with the same GitHub account and `server_id`, using an existing writer's Bearer or a new one. For an unbanned seat, `complete` returns `200` with the original `client_id`, syncs the latest GitHub display name and `avatar_url` (and updates the fallback `avatar_id` only if explicitly supplied), and preserves `ranking_hidden`, historical stats, and existing writers' revisions. All bound writers can report again.

## Daily Cumulative Snapshot Reporting

```mermaid
sequenceDiagram
    participant A as Writer A
    participant R as Ranking Server (Seat 42)
    participant B as Writer B
    Note over A,B: Independent Bearer secrets — PUT /v1/clients/report/{utc_day}
    A->>R: revision "1", full total 100
    B->>R: revision "1", full total 120
    Note over R: Seat/day active snapshot = 120 (last replacement wins, never summed)
    A->>R: Retry exact revision "1" (total 100)
    R-->>A: 200 {"revision":"1"} (confirmed without overwriting 120)
    A->>R: revision "2", full total 110
    Note over R: Seat/day active snapshot = 110
    A->>R: POST /v1/clients/withdraw
    R-->>A: 204 (entire seat withdrawn)
    B->>R: Retry or new report
    R-->>B: 403 client_withdrawn (all writers stop)
```

### Reporting Window and Aggregation Rules

- `{utc_day}` must be `YYYY-MM-DD` in **UTC** (never local timezone) and within the open window: **UTC today or UTC yesterday**. Future UTC dates return `422 future_day` (distinguished from malformed `422 invalid_day`); closed older dates return `410 expired_day`.
- Every `PUT` sends the **complete cumulative snapshot** for that seat and UTC day—not per-request events or incremental deltas. After restarting, a client must reconstruct the full day's totals before reporting.
- Prefer merging local sources for the same canonical model into **one item per model** (legacy `service_tier` fields are ignored). If multiple items resolve to the same canonical model (including duplicate names, prefixes, case variants, or gateway suffixes), the server merges them additively.
- Compute `ttft_avg_ms` and `latency_avg_ms` from summed durations divided by their own sample counts (sample-weighted when merging groups; never average group averages equally). When no sample exists, send `null` with `"0"` samples—never fabricate zero latency.
- Model names are trimmed, stripped through the final `/`, and matched **ASCII case-insensitively** against the [model catalog](catalogs.md#model-catalog) (falling back to stripping up to two controlled trailing gateway mode/channel suffixes if needed). Unmatched or malformed model names are excluded from statistics without rejecting valid items in the same snapshot (invalid UTF-8, negative counts, non-finite floats, and overflow still reject the snapshot). The server keeps a local [list of valid but unmatched names](catalogs.md#unmatched-model-names).

### Request Schema and Validation

```http
PUT /v1/clients/report/{utc_day}
Authorization: Bearer <secret>
Content-Type: application/json
```

```json
{
  "schema_version": 1,
  "revision": "1",
  "reporting_client": "oh-my-cpa",
  "items": [
    {
      "model": "claude-opus-4-5",
      "total_tokens": "150000",
      "input_tokens": "100000",
      "output_tokens": "50000",
      "cache_read_tokens": "60000",
      "cache_write_tokens": "0",
      "reasoning_tokens": "10000",
      "request_count": "42",
      "success_count": "41",
      "ttft_avg_ms": 320.5,
      "ttft_samples": "41",
      "latency_avg_ms": 1850.0,
      "latency_samples": "41"
    }
  ]
}
```

The canonical 13-field item schema is shown below (sending decimal strings for 64-bit counts avoids JavaScript precision issues). For compatibility, the server also accepts JSON integers for count/revision fields, treats omitted or `null` optional item counters as `0` (top-level `revision` still rejects `null`), accepts finite non-negative numbers, finite non-negative decimal strings (such as `"320.5"`), or `null` for `ttft_avg_ms`/`latency_avg_ms`, and ignores unknown extension fields (such as legacy `service_tier`). Invalid UTF-8, wrong JSON types, negative values, overflow, and trailing JSON values are still rejected.

| Field | Scope | JSON Type | Constraints |
| --- | --- | --- | --- |
| `schema_version` | Root | Integer | Must be `1` |
| `revision` | Root | Decimal string | Writer-scoped monotonic int64 (`0` to `9223372036854775807`); `null` rejected |
| `reporting_client` | Root | String / `null` | Optional public product slug, e.g. `oh-my-cpa` or `cpa-usage-keeper`; when non-empty, must match `[a-z0-9][a-z0-9-]{0,63}` |
| `items` | Root | Array | Complete day snapshot; `[]` clears matched totals while advancing revision |
| `model` | Item | String | Valid UTF-8; final segment after `/` (`<= 128` bytes, no control chars) matched against catalog; malformed/unmatched items are skipped |
| `total_tokens` | Item | Decimal string / integer / `null` | `>= input_tokens + output_tokens` (may include unclassified remainder); `null` or omitted defaults to `0` |
| `input_tokens`<br>`output_tokens` | Item | Decimal string / integer / `null` | Nonnegative int64 (`null` or omitted defaults to `0`) |
| `cache_read_tokens`<br>`cache_write_tokens` | Item | Decimal string / integer / `null` | `cache_read_tokens + cache_write_tokens <= input_tokens` (`null` or omitted defaults to `0`) |
| `reasoning_tokens` | Item | Decimal string / integer / `null` | `reasoning_tokens <= output_tokens` (`null` or omitted defaults to `0`) |
| `request_count`<br>`success_count` | Item | Decimal string / integer / `null` | `success_count <= request_count`; nonzero usage requires `request_count > 0` (`null` or omitted defaults to `0`) |
| `ttft_avg_ms`<br>`latency_avg_ms` | Item | Number, decimal string, or `null` | Finite and `>= 0` (e.g. `320.5` or `"320.5"`); ignored when samples `== "0"` |
| `ttft_samples`<br>`latency_samples` | Item | Decimal string / integer / `null` | Each `<= request_count` (`null` or omitted defaults to `0`) |

Decimal strings must contain nonnegative int64 digits without `+` signs (avoid leading zeros). A line item and the whole daily payload (including duplicate and unknown models) may contain at most `10,000,000,000,000` tokens and `100,000,000` requests. Averages must be at most `3,600,000 ms`; TTFT samples require an average of at least `1 ms`. Cache read plus write cannot exceed input, reasoning cannot exceed output, and input plus output cannot exceed a nonzero total. Successes and each sample count cannot exceed requests. Violations return `422 invalid_report`. For compatibility, a zero total is inferred from input and output, token-only usage counts as one execution, and latency samples without a latency average are ignored.

Different panels on the same CPA instance should use separate Bearer credentials for the same seat. The server records each writer’s latest non-empty `reporting_client` when it accepts a new snapshot from that writer; omission, `null`, and an empty string leave the previous slug unchanged. The field is not part of the snapshot digest, and idempotent retries do not update it. It is self-reported and public; never send instance URLs or other private data here.

### Revisions, Idempotency, and Conflicts

`revision` is a **per-writer, per-UTC-day** snapshot counter (starting at `"0"` or `"1"`, gaps allowed; next day can restart from `"0"` or `"1"`). It is not a software version.

| Submission Case | Server Result |
| --- | --- |
| First submission or higher `revision` for this writer/day | Atomically replaces the seat's active day snapshot; returns `200 {"revision":"<n>"}` |
| Same `revision` and identical order-independent content digest | Idempotent `200 {"revision":"<n>"}` without rewriting active data or rematching the model catalog |
| Lower `revision`, or same `revision` with different content | `409 revision_conflict` returning the writer's current decimal-string `revision` |

`409 revision_conflict` returns `revision` at the top level alongside `error`:

```json
{
  "error": {
    "code": "revision_conflict",
    "message": "Report revision conflicts with the writer's current revision"
  },
  "revision": "8"
}
```

**Client reliability rules:**
- **Recommended `revision` strategy**: Use a monotonic UTC millisecond timestamp (for example `Date.now()`) as `revision` to avoid low-counter collisions after client reinstalls. If a writer holding the authoritative complete day totals receives `409 revision_conflict`, it may inspect the returned top-level `revision`, advance to `current + 1`, and resend.
- Persist the pending `{utc_day, revision, payload}` locally before sending. Confirm success only when HTTP is `200` **and** the returned `revision` is **numerically equal** to the revision sent in that request (for example, valid `"001"` returns canonical `"1"`).
- On timeout, dropped connection, or unreadable response, keep the exact same `revision` and payload and retry with bounded backoff.
- A higher revision may decrease metrics or omit models; `items: []` clears matched totals for that day. Never send `items: []` to represent a temporary local collection failure, and never split one day across multiple incremental `PUT`s.
- On `409 revision_conflict`, inspect the returned `revision` and check for concurrent local writers—do not blindly bump `revision` over unknown state unless you can reconstruct the authoritative complete snapshot for that day.

## Minimal End-to-End cURL Example

Run against a deployment with [GitHub OAuth configured](deployment.md#github-oauth-app):

```sh
# 1. Generate once and persist a 43-char unpadded base64url secret (32 random bytes)
SECRET_FILE="$HOME/.config/cpa-ranking/writer.secret"
install -d -m 700 "$(dirname "$SECRET_FILE")"
if [ ! -f "$SECRET_FILE" ]; then
  umask 077 && openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n' > "$SECRET_FILE"
fi
SECRET=$(cat "$SECRET_FILE")
BASE=https://ranking.example.com
SERVER_ID='replace-with-your-cpa-server-id'

# 2. Start registration (avatar_id is optional fallback avatar; omit to use the catalog default)
#    Save request_id and open authorize_url in a browser
curl -sS -X POST "$BASE/v1/clients/register/start" \
  -H "Authorization: Bearer $SECRET" \
  -H 'Content-Type: application/json' \
  -d "{
    \"server_id\": \"$SERVER_ID\",
    \"return_to\": \"http://localhost:3001/settings?tab=ranking#status\",
    \"avatar_id\": \"12\"
  }"

# 3. After approving in GitHub, complete with -i to inspect 202 + Retry-After or 200/201
REQUEST_ID='replace-with-returned-request-id'
curl -isS -X POST "$BASE/v1/clients/register/complete" \
  -H "Authorization: Bearer $SECRET" \
  -H 'Content-Type: application/json' \
  -d "{\"request_id\":\"$REQUEST_ID\"}"

# 4. After 200 or 201, upload the full cumulative snapshot (see schema above)
TODAY=$(date -u +%F)
curl -sS -X PUT "$BASE/v1/clients/report/$TODAY" \
  -H "Authorization: Bearer $SECRET" \
  -H 'Content-Type: application/json' \
  -d '{
    "schema_version": 1,
    "revision": "1",
    "items": [{
      "model": "claude-opus-4-5",
      "total_tokens": "150000", "input_tokens": "100000", "output_tokens": "50000",
      "cache_read_tokens": "60000", "cache_write_tokens": "0", "reasoning_tokens": "10000",
      "request_count": "42", "success_count": "41",
      "ttft_avg_ms": 320.5, "ttft_samples": "41",
      "latency_avg_ms": 1850.0, "latency_samples": "41"
    }]
  }'

# 5. Read the public Overall leaderboard (no credential required)
curl -sS "$BASE/v1/leaderboards/overall/today"
```

## Public Leaderboards and Avatars

### Reading Leaderboards

```http
GET /v1/leaderboards/{board}/{period}
```

- `board`: `overall`, `usage`, `cost`, `cache`, `success`, `ttft`
- `period`: `today`, `yesterday`, `week` (previous complete Monday-start UTC week), `month` (previous complete UTC calendar month), `year` (current UTC year), `all` (all-time)
- Supports `GET`, `HEAD`, and `OPTIONS` (`204 No Content`), emitting anonymous read-only CORS headers (`Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`, `Access-Control-Allow-Headers: Accept, If-None-Match, Cache-Control`, `Access-Control-Expose-Headers: ETag, Retry-After`) so third-party browser dashboards can fetch standings directly. Shares the public read-only API rate limit (`429 public_read_rate_limited` with `Retry-After` and CORS headers) with `/v1/models` and `/v1/insights/*`.
- Supports optional `gzip` response compression: `GET` responses of at least `1,024` bytes are compressed when the client sends `Accept-Encoding: gzip` (with non-zero `q`), and `Vary: Accept-Encoding` is emitted on `GET`/`HEAD` responses that pass the public read rate limit. Requests without `Accept-Encoding: gzip` receive unchanged uncompressed JSON.
- Extra URL query parameters are ignored (there is no pagination or model filter).
- `client_id`, `avatar_id`, and `metric` are decimal strings (`usage` is an integer; other metrics have two decimal places); `avatar_url` is a nullable allowlisted GitHub avatar URL (`https://avatars.githubusercontent.com/...` or `null`); `rank` is an integer with competition ranking (`1, 1, 3`). Only `overall` entries include a `details` object (`total_tokens`, `request_count`, `success_rate`, `cache_read_rate`, `ttft_mean_ms`, `latency_mean_ms`).
- Every entry includes `reporting_clients`: the seat’s distinct public panel slugs in lexical order, or `[]` if none have been reported. These describe the seat, not which panel contributed usage in the selected period.
- Full response examples, scoring formulas, and UI formatting rules are in [Leaderboards and Scoring](leaderboards.md).

### Fetching Avatars

- Leaderboards and user views default to rendering each entry's synced GitHub `avatar_url` (validate the origin against `https://avatars.githubusercontent.com` and load with `referrerpolicy="no-referrer"`). When `avatar_url` is `null` or fails to load, fall back to the built-in avatar catalog (`avatar_id` → `default_avatar_id` → neutral icon).
- `GET` / `HEAD` / `OPTIONS` `/avatars/catalog.json` returns `{"default_avatar_id": 1, "avatars": [{"avatar_id": 1, "path": "images/001.webp"}, ...]}`. Use it to resolve fallback avatars and optionally render a fallback avatar picker with `default_avatar_id` preselected; note `avatar_id` is a JSON integer in the catalog, while `POST /v1/clients/register/start` accepts either a decimal string (recommended, matching registration and leaderboard responses) or a positive JSON integer.
- Resolve each `path` relative to `/avatars/` (for example `/avatars/images/001.webp`) and request with `GET` (`Content-Type: image/webp`, binary WebP) or `HEAD`. Do not guess image paths from IDs. Both catalog and image endpoints support `ETag` conditional requests (`304 Not Modified`), public read-only CORS headers, and `Cross-Origin-Resource-Policy: cross-origin` for embedding in external web apps. See [Model, Avatar, and Brand Catalogs](catalogs.md#avatar-catalog).

### Fetching the Model Catalog

- `GET` / `HEAD` / `OPTIONS /v1/models` returns the active model catalog JSON verbatim from memory (same schema as `config/models.json`, including `currency`, `price_unit`, and `models` with canonical `model_name`, `alias`, and optional reference `prices`) without disk or SQLite reads.
- Emits `Content-Type: application/json; charset=utf-8`, `Cache-Control: no-cache`, strong content-derived `ETag: "<sha256>"` (supporting `If-None-Match` → `304 Not Modified`), and anonymous public read-only CORS headers. Served uncompressed to preserve exact bytes, strong `ETag`, `304`, and `Range` semantics. Shares the public read-only API rate limit with `/v1/leaderboards/*` and `/v1/insights/*` (`GET` and `HEAD`, including `304`, count; `OPTIONS` does not). See [Model, Avatar, and Brand Catalogs](catalogs.md#model-catalog).

### Reading Insights

- `GET` / `HEAD` / `OPTIONS` `/v1/insights/overview`, `/v1/insights/models`, and `/v1/insights/models/{model}` serve columnar UTC site-wide and per-model usage aggregates directly from an immutable in-memory snapshot (no per-seat or headcount data).
- For both model endpoints, display `current` as the period total including today. Compare `current_complete` with `previous` for changes over complete UTC days. See [Migrating Model Comparisons](insights.md#migrating-model-comparisons).
- Emits `Cache-Control: no-cache`, a weak `ETag: W/"..."` (supporting `If-None-Match` → `304 Not Modified` without recomputation or compute-queue consumption), public read-only CORS headers, and optional `gzip` compression for `GET` responses of at least `1,024` bytes (`Vary: Accept-Encoding` emitted on admitted `GET`/`HEAD` responses). Shares the public read-only rate limit with `/v1/leaderboards/*` and `/v1/models`. Full schemas, query parameters, `final` semantics, and cost/cache-savings rules are in [Insights API](insights.md).

### Completion Signals vs. Non-Guarantees

| Stage | Confirmed By | Does **Not** Imply |
| --- | --- | --- |
| Start registration | `200` with `request_id` and `authorize_url` | Seat created or write access granted |
| Complete registration | `201` or `200` | Usage uploaded |
| Daily report | `200` with numerically matching `revision` | Immediate appearance in leaderboard cache |
| Withdraw | `204` | Old leaderboard cache already replaced |
| Read leaderboard | `200` with `entries`, `start`/`end`, `generated_at` | Non-empty entries or guaranteed cache freshness |

Ordinary reports do not trigger immediate cache rebuilds (default refresh interval is `5m`; withdrawals and successful rejoins request an asynchronous rebuild). Display `generated_at` when polling and never use the leaderboard API to confirm a report write.

## Error Contract, Retries, and Limits

Business API errors use the JSON envelope below. Branch on HTTP status and `error.code`, not on `message`. Reverse proxies and `/readyz` may return different payloads. Only the response listed above for each endpoint confirms success: `200` to start registration, `201` or `200` to complete it, `200` with a matching `revision` for a report, and `204` to withdraw. A `202` from registration completion means authorization is still pending.

```json
{"error": {"code": "report_rate_limited", "message": "Report admission limit reached"}}
```

| Status | `error.code` | Client Action |
| --- | --- | --- |
| `202` | — (`Retry-After` header) | Registration pending browser approval; retry `complete` with same `request_id` and Bearer |
| `400` / `422` | `invalid_request`, `invalid_source`<br>`invalid_parameter`, `invalid_day`<br>`too_many_items` | Fix request payload or path; do not retry unchanged |
| `422` | `future_day` | Target `{utc_day}` is ahead of server UTC today (e.g. slight clock skew across UTC midnight); back off briefly and retry |
| `422` | `invalid_avatar` | Submitted `avatar_id` is not in `/avatars/catalog.json`; refresh the catalog and choose a valid ID |
| `422` | `invalid_report` | The snapshot is malformed, contradictory, or over a metric limit; correct it before retrying |
| `401` | `invalid_credential`<br>(`WWW-Authenticate: Bearer`) | Verify origin, Bearer secret, and registration state; do not auto-generate a new secret |
| `403` | `github_authorization_denied` | GitHub authorization was not approved (e.g., denied by user or restricted OAuth app); stop without automatic retry |
| `403` | `client_disabled` | Seat banned by admin; stop reporting and contact the operator |
| `403` | `client_withdrawn` | Stop reporting and retrying the completed request; start a new registration only if the user wants to rejoin |
| `404` / `405` | `not_found`, `model_not_found`<br>`method_not_allowed` | Verify endpoint URL, model name/alias, and HTTP method |
| `408` | `request_timeout` | The report body did not finish within `5s`; back off and retry the same revision and payload |
| `409` | `revision_conflict` (includes `revision`) | Reconcile local state and concurrent writers before revising |
| `409` | `github_account_seat_limit` | This GitHub account cannot add another `server_id` seat |
| `410` | `registration_request_expired` | Request expired or terminal record was evicted early; keep the original secret and start a new registration if still desired (no need to wait 10 minutes) |
| `410` | `expired_day` | Stop retrying that UTC day; never move its data into another date |
| `413` | `request_too_large` | Reduce payload size; never split one day into incremental `PUT`s |
| `415` | `unsupported_media_type` | Send `application/json` with `identity` or `gzip` encoding |
| `429` | `registration_rate_limited`<br>`registration_capacity`<br>`client_request_rate_limited`<br>`public_read_rate_limited`<br>`report_rate_limited`, `report_capacity` | Wait at least `Retry-After` seconds plus random jitter before retrying |
| `503` | `report_overloaded` | Keep original `revision` and payload; obey `Retry-After` with exponential backoff |
| `503` | `registration_closed` | Pause new registrations; existing writers and unexpired recovery retries continue |
| `503` | `leaderboard_unavailable` | The requested period has not published a usable snapshot; retry later without displaying a fake empty board |
| `503` | `insights_unavailable` | The initial Insights in-memory snapshot is not ready yet; retry later |
| `503` | `insights_busy` (`Retry-After` header) | Insights compute concurrency queue timed out; obey `Retry-After` with jitter before retrying |
| `500` / network | `internal_error` | Bounded backoff with jitter (preserve secret / `revision` + payload); if GitHub OAuth exchange failed, start a **new `request_id`** with the original Bearer |

### Default Limits and Boundaries

Deployers can tune configurable defaults via [environment variables](deployment.md#configuration-reference); the registration transaction bounds below are fixed server constants. None of these are capacity guarantees:

| Limit | Default | Configurable |
| --- | --- | --- |
| Registration request body | `4,096` bytes | Yes |
| Registration start rate | `20`/source and `200` global per `1m` window; max `10,000` sources | Yes |
| Registration transactions | Up to `10m` lifetime; max `2,000` unexpired transactions server-wide (when full, terminal `denied`, `failed`, or oldest `completed` records may be evicted early; `complete` then returns `410 registration_request_expired`) | Fixed |
| Public read APIs (`/v1/leaderboards/*`, `/v1/insights/*`, `/v1/models`) | Shared `1,200` per IP / IPv6 `/64`, `60,000` globally per `1m` window; max `10,000` sources (`GET`/`HEAD` including `304` count; `OPTIONS` does not) | Per-source limit is configurable |
| Insights compute concurrency | Max `2` concurrent computes (up to `10s` queue wait before `503 insights_busy`; slots release immediately after JSON encoding before response write; `304` bypasses queue) | Fixed |
| Pre-authentication budget for report and withdraw | Shared `32` per IP / IPv6 `/64`, `2048` globally per `1s` window | Per-source limit is configurable |
| Report body and items | `524,288` bytes (`512 KiB`); `1,024` raw items (before catalog matching) | Yes |
| Report rate per seat (shared by writers) | `1` token per `10s`, burst `10` (per-seat rejections do not consume global budget) | Yes |
| Global report rate | `1` token per `5ms`, burst `400` | Yes |

**Explicit boundaries:**
- Serialize scheduling per writer and persist pending jobs across restarts.
- Built-in CORS is intentionally scoped to anonymous public read-only routes (`/v1/leaderboards/{board}/{period}`, `/v1/insights/*`, `/v1/models`, and `/avatars/*`); `/v1/clients/*` and `/v1/admin/*` never emit `Access-Control-Allow-Origin` headers (report from a trusted backend/local process rather than cross-origin browser scripts).
- The server provides no credential recovery/rotation, standalone profile-edit endpoint, seat merge, single-client stats, submitted-snapshot query, closed-day backfill, or paginated leaderboard query.
- `/healthz` and `/readyz` are operator probes, not part of client registration or reporting workflows.
