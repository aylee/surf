# Surf

An ad-free, self-hosted forecast for 14 Northern California surf breaks.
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

## Run it locally

Use Node.js 24 and pnpm 11. No paid data key, model or Cloudflare account is
needed for a local forecast.

```bash
git clone https://github.com/aylee/surf.git
cd surf
corepack enable
pnpm install --frozen-lockfile
pnpm dev
```

Once the Worker is listening, run `pnpm ingest:local` and `pnpm smoke:local` in
a second terminal. Open [Surf](http://127.0.0.1:8787) or connect a local MCP
client to `http://127.0.0.1:8787/api/mcp`.

## Reading the forecast

Surf uses public CDIP and NOAA data. Heights estimate significant wave
height at a model point. Breaking faces can be very different. An hourly
chart can repeat a three-hour wave sample. NWS fallback heights follow the
provider's validity intervals. The regional swell components
describe separate wave systems and should not be added to the estimate.

Cowell’s and Jack’s use uncalibrated proxies outside the breaks. Bolinas
uses a lower-confidence NWS fallback. Wind relative to shore drives the
surface label. Wind above a break's limit rules out Fair and Clean even
when offshore. Check **Sources** for location, timing, missing readings
and uncertainty. Use Surf for planning only. Consult official warnings
and check conditions at the beach.

## Development and hosting

- For the local database, see [local development](docs/self-hosting.md#run-it-locally).
  Run `pnpm verify` with Python 3.12 and [uv](https://docs.astral.sh/uv/).
  Live checks are separate. See [API verification](docs/public-api.md#verify-a-release).
- To host an instance, start with [Cloudflare setup](docs/self-hosting.md)
  and optional [Apple Maps](docs/self-hosting.md#optional-apple-maps-basemap).
  For an established instance, use the [release workflow](docs/production-releases.md)
  and [operations guide](docs/runtime-operations.md). The [legacy analysis
  runner](docs/narrative-runner.md) is off by default.
- See [data, art and font credits](apps/web/public/surf/credits.txt).
  The code is [MIT licensed](LICENSE).
