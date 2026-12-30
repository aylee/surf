# Architecture

Surf is a single Cloudflare Worker (`apps/web`) backed by D1, R2 and one
serialized Cloudflare Queue, with deterministic scoring shared in
`packages/forecast-core` and offline scientific calibration tooling in
`services/extractor`.

Public reads never contact upstream agencies or run forecast scoring on the fly.
Every hour at `:17`, the Worker ingests public NOAA/CDIP feeds through the Queue,
materializes validated `1h` and `3h` read models into D1, and serves the same
facts to the React web app, JSON endpoints and MCP clients.

## System overview

```mermaid
flowchart LR
  subgraph Feeds["Public agency feeds (no API keys)"]
    CDIP["CDIP MOP spectra & heights"]
    NWS["NOAA NWS wind, alerts & coastal waves"]
    COOPS["NOAA CO-OPS tides"]
    NDBC["NOAA NDBC buoys"]
    PACIOOS["PacIOOS WW3 / GFS grids"]
    GFS["NOAA GFS-Wave 16-day bulletins"]
    USGS["USGS Cowell's Beach camera"]
  end

  subgraph Edge["Cloudflare Worker (apps/web)"]
    CRON["Cron 17 * * * *"] --> Q["Queue: surf-ingest (serialized)"]
    Q --> INGEST["Source batch ingest (6 groups)"]
    INGEST --> MAT["Per-spot materialization (19 breaks)"]
    API["Hono HTTP API & /api/mcp"]
    SPA["Static React SPA + 404.html"]
  end

  subgraph Storage["Cloudflare storage"]
    D1["D1 SQLite (normalized + forecast_read_models + coast_days)"]
    R2["R2 bucket (raw/ diagnostic archive)"]
  end

  subgraph Obs["Observability"]
    LOGFIRE["Logfire OTLP (traces & logs)"]
  end

  Feeds --> INGEST
  USGS --> API
  INGEST --> D1
  INGEST --> R2
  MAT --> D1
  D1 --> API
  Edge --> LOGFIRE
```

## Request path vs. ingest path

### Public request path (read-only)

- Static assets (`apps/web/dist/client`) and `404.html` are served at the edge
  before invoking the Worker (`assets.not_found_handling: "404-page"`). Unknown
  paths never consume Worker CPU or D1 reads.
- `GET /api/spots` returns the validated in-memory catalog (`Cache-Control:
  public, max-age=3600`).
- `GET /api/coast?date=YYYY-MM-DD` validates the Pacific date against the active
  7-day forecast window before querying D1, then reads pre-projected rows from
  `coast_days` (`Cache-Control: public, max-age=30, s-maxage=60`).
- `GET /api/forecast/:spotId?interval=1h|3h` serves the pre-materialized JSON
  document with `ETag` / `If-None-Match` (`304 Not Modified`) support.
- `GET /api/buoys`, `/api/ocean/:layer` and `/api/swell-outlook/:spotId` read
  bounded D1 tables only. If an upstream refresh fails or expires, endpoints
  return `503` with `Retry-After` rather than fetching live or fabricating data.
- `POST /api/mcp` serves seven Streamable HTTP MCP tools (six read-only forecast
  and history tools plus best-effort `send_feedback`). Brief sub-day reads use
  `coast_days` so they avoid loading 1.5 MiB hourly forecast documents.

### Ingest & materialization path (background Queue)

1. The hourly cron (`17 * * * *`) — or an authenticated `POST /api/ingest/once`
   — enqueues a `source-ingest` root message into `surf-ingest` (serialized:
   `max_batch_size: 1`, `max_concurrency: 1`).
2. The root job dispatches six `source-batch` groups covering all 19 breaks so
   every Queue message stays well inside the pinned `limits.cpu_ms: 2000`
   Standard-plan CPU budget, and triggers due 6-hourly PacIOOS offshore grid and
   NOAA GFS-Wave swell-outlook refreshes.
3. Each `source-batch` fetches CDIP MOP, NOAA CO-OPS, NWS points/alerts, NWS
   coastal wave grids and NDBC buoys with bounded timeouts and response sizes,
   archives diagnostic raw bodies to R2 (`raw/...`), writes normalized rows to
   D1, and prunes expired retention rows.
4. Per-spot `forecast-materialization` jobs score each break deterministically
   with `@surf/forecast-core`, compute 25-year seasonal wave power ranks from
   checked-in `worker/power-climate.json`, and atomically upsert `1h`, `3h` and
   `coast_days` rows in one D1 batch. A failed spot preserves its last good
   generation without blocking other breaks.

## Monorepo layout

| Path | Responsibility |
|---|---|
| `apps/web/src/coast/` | React 19 UI: synchronized Graph/Table forecast, Compare window search, Map (breaks/buoys/ocean), Field guide, 25-year Similar mornings, Cowell's Beach cam |
| `apps/web/worker/` | Cloudflare Worker: Hono routes, Streamable HTTP MCP server, Queue consumers, upstream feed adapters, D1 read models, OTel/Logfire telemetry |
| `packages/contracts/` | Shared Zod schemas, wire types, freshness rules and horizon constants |
| `packages/forecast-core/` | Pure, deterministic surf scoring, surface classification, daylight filtering, 19-break NorCal spot registry and 25-year morning matcher |
| `packages/db/` | Append-only D1 SQL migrations (`0000`–`0011`) and generated 19-break NorCal seed (`seeds/0000_v1_norcal.sql`) |
| `services/extractor/` | Python 3.12 (`uv`) scientific tooling for GRIB/netCDF/CDIP historical archive extraction and wave-power climate generation |
| `scripts/` | Hermetic verification, portability/architecture checks, local D1 checks, smoke tests and fail-closed production release controller |

## Enforced invariants

`pnpm verify` enforces architecture and security boundaries in CI on every PR:

- **Determinism & no hidden models (`scripts/check-architecture.mjs`):**
  `packages/forecast-core/src` may not call `Date.now()`, `new Date()`,
  `Math.random()` or `fetch()`. No AI SDKs or retired narrative/agent modules
  are allowed in the Worker or core packages. Upstream adapters may only call
  allowlisted public agency hosts without API keys. GRIB/netCDF decoders stay in
  Python (`services/extractor`), never JavaScript packages.
- **Portability & zero secret leakage (`scripts/check-portability.mjs`):**
  No Cloudflare account IDs, D1 database IDs, R2 bucket names, Apple MapKit
  tokens, personal home paths or owner hostnames in tracked code. Every GitHub
  Action must be pinned to a full 40-character commit SHA. Static `_headers`
  must preserve the strict `default-src 'none'; script-src 'self';
  connect-src 'self'; frame-ancestors 'none'` CSP.
- **Wrangler contract (`scripts/lib/validate-wrangler-config.mjs`):**
  Pins `limits.cpu_ms: 2000`, `assets.not_found_handling`, single serialized
  `INGEST_QUEUE`, `17 * * * *` cron, version-scoped caching and enabled
  observability, while forbidding retired Durable Objects and Analysis vars.

## Trust & cost boundaries

- **CORS & security headers:** Wildcard read CORS applies only to public GET
  endpoints — never `/api/ingest/*`, `/api/events` or `/api/mcp`. Every API
  response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy:
  no-referrer` and `X-Frame-Options: DENY`.
- **Input validation & rate limits:** Public GET routes reject unexpected query
  parameters (`400 unexpected_query_parameter`) to prevent cache-key busting.
  `/api/coast` rejects out-of-window dates before hitting D1. Expensive or
  write-capable endpoints (`/api/mcp`, `/api/events`, `/api/cowells/*`,
  `/api/forecast-readiness`) enforce bounded body sizes and per-isolate rate
  limits (`429` + `Retry-After`), designed to pair with Cloudflare Zone WAF rate
  limiting at the edge (see [Observability & edge hardening](observability.md)).
- **Ingest auth:** `POST /api/ingest/once` requires a constant-time Bearer
  `INGEST_TOKEN`. The unauthenticated loopback shortcut is active only when the
  request is on loopback, `INGEST_TOKEN` is unset, `SURF_SOURCE_REVISION` is
  unset or all zeros, no foreign `Origin` or cross-site `Sec-Fetch-Site` is
  present, and the non-simple `X-Surf-Local-Ingest: 1` CLI header is sent
  (local dev only).
- **Honest missing data:** Unmapped fields, expired upstream cycles and
  uncalibrated cove proxies remain explicitly marked. Surf never substitutes
  zeros, adjacent breaks or synthetic fixtures in production.
