# surf

A self-hosted, ad-free coastal atlas built from public NOAA and CDIP data.

[![CI](https://github.com/aylee/surf/actions/workflows/ci.yml/badge.svg)](https://github.com/aylee/surf/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

`surf` answers the practical question: **where and when should I paddle out?**
It combines nearshore wave guidance, buoy observations, wind, tide, hazards,
and source freshness. Pick an hour on the map and keep it while switching
between breaks, charts, and the full forecast table.

[View the live NorCal instance](https://surf.alexlee.ai)

![Northern California surf atlas](docs/assets/dashboard.png)

## What you get

- Atlas compares 14 breaks in Marin, San Francisco, San Mateo, and Santa Cruz.
  Pan, zoom, change region and layer, or save favorites on this device.
- [Table](docs/assets/table.png) shows an hourly Pacific day or every third
  hour plus the selected hour. Compare lines up every break at that instant.
- [Charts](docs/assets/charts.png) links wind, tide, the local estimate and
  both regional swells. Sources shows buoy observations, issue times,
  station, confidence and model limitations. NWS notices expand in place.
- The [read-only MCP and coastal API](docs/public-api.md) serve the same
  forecast. A chat client can compare conditions and link back to the exact hour.
- Hourly ingestion on Cloudflare Workers using D1, R2, and Queues.
- Deterministic forecast facts: no LLM computes wave height, condition, or
  score.

The included catalog is a **NorCal reference configuration**, not a universal
spot database. It currently covers Ocean Beach North/Central/South, Linda Mar,
Stinson, Bolinas Wharf/Brighton, Rodeo Beach, Steamer Lane, Pleasure Point,
Cowell's, Jack's (38th Avenue), Montara, Poplar Beach, and Pescadero.

## Run it locally

Prerequisites: Node.js 24 and pnpm 11 through Corepack.

```bash
git clone https://github.com/aylee/surf.git
cd surf
corepack enable
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` builds the app, applies local migrations, seeds the reference
catalog, and starts the full UI/API at `http://127.0.0.1:8787`. In a second
terminal, fetch the current public forecast data:

```bash
pnpm ingest:local
```

Local ingestion calls live NOAA/CDIP endpoints and can take a moment. No paid
data key or Cloudflare account is required for local development.

Run `pnpm smoke:local` and `node apps/web/scripts/smoke-public.mjs http://127.0.0.1:8787`
to check publication and the public tool interface separately. A populated
forecast can still use a fallback. Inspect the ingest result and Sources.

The web app and MCP need no language model. The [legacy analysis
pipeline](docs/narrative-runner.md) remains disabled by default for rollback.
Its last version chose among code-owned sentences. Keep the flag off to
avoid queueing reports or invoking a paid fallback.

## Deploy your own

A Cloudflare account is required for Workers, D1, R2, and Queues. The
checked-in configuration contains no maintainer resource IDs; a fork provisions
and binds resources in its own account.

Follow the [self-hosting guide](docs/self-hosting.md) for authentication,
provisioning, migrations, secrets, first ingest, and deployment verification.
Instance owners should then use the single
[component-aware production release workflow](docs/production-releases.md)
instead of invoking Wrangler directly.

## How forecasts work

Public forecast and observation feeds are normalized into deterministic
forecast windows. A mapped CDIP MOP nearshore forecast is preferred where one
has been verified; NWS coastal-grid wave guidance is the explicit lower-
confidence fallback. Surface condition comes from wind speed and direction
relative to each break. Tide and swell organization add context without
redefining whether the surface is clean. Regional swell components come
from NWS at their own cadence. They never add to the modeled height.

The UI uses local fonts and cartography. See [credits](apps/web/public/surf/credits.txt)
for the coastline, illustrative photos and font licenses.

See [architecture](docs/architecture.md), [data sources](docs/feed-adapters.md),
and the candid [accuracy evaluation](docs/accuracy-evaluation.md) for the full
method and evidence.

## Limits

- Forecast height is an estimate, not a breaking-wave measurement or safety
  guarantee.
- The nearshore backtest is promising but still small; actual-break labels are
  required before any spot is called calibrated.
- Bolinas has no verified direct CDIP MOP point and remains a low-confidence
  NWS fallback.
- Cowell's and Jack's transparently reuse nearby named CDIP/NWS approach
  inputs as uncalibrated proxies. Shared Santa Cruz tide and regional buoy
  inputs do not claim break-level precision.
- This is for surf planning, not navigation, emergency response, or maritime
  safety.

## Develop

The full contributor gate also requires Python 3.12 and
[uv](https://docs.astral.sh/uv/) for the scientific extractor tests.

```bash
pnpm verify
```

The root verification gate exercises an isolated fresh D1, checks generated
files and types, runs every TypeScript/Python test, builds the app, and performs
a secretless deploy dry-run. See
[CONTRIBUTING.md](CONTRIBUTING.md) for change-specific checks and
[docs/README.md](docs/README.md) for the documentation map.

## Repository map

```text
apps/web/                 Cloudflare Worker, Hono API, and React UI
apps/narrative-runner/    Domain-neutral Cloudflare Queue to local oMLX runner
packages/contracts/       Runtime schemas and shared TypeScript types
packages/narrative-contracts/ Versioned narrative transport schemas
packages/forecast-core/   Spot catalog, transforms, surface logic, and scoring
packages/db/              D1 schema, migrations, generated seed, and checks
services/extractor/       Python GRIB2/netCDF/CDIP evaluation and extraction
docs/                     Architecture, data, accuracy, self-hosting, operations
```

MIT licensed. Public feeds retain their respective NOAA, NWS, NDBC, CO-OPS,
and CDIP attribution.
