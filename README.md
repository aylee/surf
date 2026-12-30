# Surf

An ad-free, self-hosted forecast for 19 Northern California surf breaks.
[Open the live coast](https://surf.alexlee.ai) or [ask through MCP](docs/public-api.md#mcp).

[![CI](https://github.com/aylee/surf/actions/workflows/ci.yml/badge.svg)](https://github.com/aylee/surf/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![Ocean Beach North with synchronized surf, wind and tide charts](docs/assets/charts.png)

**Forecast** opens at the current hour. Slide along the graph, tap an hour or
use the arrow keys. Switch to [Table](docs/assets/table.png) to keep the same
break and time. Open **Swell & energy** to see how unusual the modeled wave
power (kW/m) is at the spot’s CDIP model point for that month and time of
day. Where CDIP provides a spectrum, you can also see
[energy in kJ](docs/public-api.md#modeled-wave-power) over one representative
period.

Check up to seven Pacific dates at a break. Days six and seven are tentative.
Wave, wind and tide coverage can end at different hours. Open **16-day swell**
to compare daily peaks at the break’s offshore NOAA GFS-Wave point. Use
that view to spot a swell worth watching, then check the local forecast
closer to the day.

Use [Compare](docs/assets/compare.png) to find consecutive daylight hours
across the week. Open a match to review the full window and its filters.
Links from an [agent](docs/public-api.md#mcp) work the same way. On the
[Map](docs/assets/dashboard.png), tap a [break](docs/assets/atlas-mobile.png)
or switch to **Buoys** for observations and **Ocean** for offshore forecasts.

At Ocean Beach North, open **Field guide → This swell**. How often was South
bigger on similar mornings? Compare 25 years of reconstructed 7 am waves.
At Cowell’s, open **Beach cam** and slide between a USGS photo and a
ten-minute exposure to see where waves keep breaking.

## Try it locally

Use Node.js 24 and pnpm 11 via Corepack. No paid data key, model or Cloudflare
account is needed.

### Offline demo (fastest)

Seed deterministic synthetic 7-day forecasts, buoys, ocean grids and 16-day
offshore outlooks for all 19 breaks into an isolated `.wrangler/demo-state`
database with zero forecast network calls (never overwriting your normal local
dev database; note that opening Cowell's Beach camera still fetches live USGS
imagery):

```bash
git clone https://github.com/aylee/surf.git
cd surf
corepack enable
pnpm install --frozen-lockfile
pnpm demo
```

Open [Surf](http://127.0.0.1:8787) or connect a local MCP client to
`http://127.0.0.1:8787/api/mcp`.

### Live public feeds

To pull real-time forecasts directly from NOAA and CDIP instead:

```bash
pnpm dev
```

Once the Worker is listening, run `pnpm ingest:local` and `pnpm smoke:local` in
a second terminal.

## Reading the forecast

Surf uses public CDIP and NOAA data. Heights estimate significant wave
height at a model point. Breaking faces can be very different. An hourly
chart can repeat a three-hour wave sample. NWS fallback heights follow the
provider's validity intervals. The regional swell components
describe separate wave systems and should not be added to the estimate.

Cowell’s, Jack’s, Rockaway Beach and Princeton Jetty use uncalibrated cove
approach proxies outside the breaks. Mavericks uses direct SM305 offshore
guidance with unmeasured reef amplification (neither modeled height nor a
window match predicts whether Mavericks breaks or its face height). Bolinas
uses a lower-confidence NWS fallback. Fort Point has no NWS wave grid fallback,
so missing modeled hours remain blank. Wind relative to
shore drives the surface label. Wind above a break's limit rules out Fair and
Clean even when offshore. Check **Sources** for location, timing, missing
readings and uncertainty. Use Surf for planning only. Consult official warnings
and check conditions at the beach.

## Architecture, hosting and contributing

- **Architecture:** Single Cloudflare Worker + D1 + R2 + one serialized ingest
  Queue, with deterministic scoring in `packages/forecast-core` and Python
  scientific calibration in `services/extractor`. See
  [architecture](docs/architecture.md) and the [public API & MCP reference](docs/public-api.md).
- **Observability & edge hardening:** OpenTelemetry export to Logfire with SQL
  queries for automated agent maintenance loops and a Cloudflare WAF/billing
  checklist in [observability](docs/observability.md).
- **Hosting & releases:** Start with [self-hosting](docs/self-hosting.md) and
  optional [Apple Maps](docs/self-hosting.md#optional-apple-maps-basemap). For
  an established instance, use [production releases](docs/production-releases.md)
  and [runtime operations](docs/runtime-operations.md).
- **Contributing:** See [CONTRIBUTING.md](CONTRIBUTING.md) and run `pnpm verify`
  (requires Python 3.12+ and [uv](https://docs.astral.sh/uv/)).
- **Credits & license:** See [data, art and font credits](apps/web/public/surf/credits.txt).
  The code is [MIT licensed](LICENSE).
