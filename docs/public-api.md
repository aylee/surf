# Public forecast API and MCP

Surf serves the same deterministic hourly forecasts to the web app, a JSON API
and MCP clients. It needs no sign-in. A self-hosted instance uses the same paths
on its own origin.

## JSON API

- `GET /api/spots` lists the catalog.
- `GET /api/coast?date=YYYY-MM-DD` returns one row per spot for a Pacific date,
  from local midnight to the next local midnight, within the active 7-day
  Pacific forecast window (dates outside that window return HTTP 400).
- `GET /api/forecast/{spotId}?interval=1h` returns the full spot forecast with
  its evidence. Its `ETag` matches the coast row's `generationId` when both come
  from the same forecast.

Public read routes reject unknown or non-canonical query parameters with HTTP
`400` (`{"error":"unexpected_query_parameter"}`) to protect edge cache keys,
and D1-backed JSON routes reject `HEAD` with HTTP `405` (`Allow: GET`).
Responses carry bounded public caching (`s-maxage=60` on `/api/coast` and
`/api/buoys`, `s-maxage=300` on `/api/ocean/*` and `/api/swell-outlook/*`,
clamped before Pacific midnight on swell outlooks) so recently published issues
can take up to one edge cache window to propagate.

Each publication covers seven Pacific dates starting on the day of issue.
The last two are tentative. Height, period, direction, wind, gust and tide
can end at different hours. Consult the individual fields and source clocks.

A row's status is `available`, `missing` or `invalid`. An available row can still
have missing hours or fields. The forecast issue time and the latest alert check
are independent. Missing or delayed checks can hide alerts. On the coast and
MCP, `alertCheck.shoreZone` marks a second NWS point on the adjacent shore.
This includes county and zone products for that land point. Both point checks
must succeed. An event's `shoreZone` identifies the shore lookup.
Check NWS for actual warning boundaries. A failed check can retain earlier notices.

### Local model coverage

`/api/spots`, `list_spots`, `get_spot_forecast`, `compare_spots` and `find_windows`
include local limits in `notes` for these breaks. The hourly forecast,
historical mornings and seasonal power rank use the same CDIP point when available.
The shore pin, regional buoy and tide station represent different places.

| Break | CDIP point | Interpretation |
| --- | --- | --- |
| Fort Point | [SF070](https://cdip.ucsd.edu/mops/?xitem=info&mop=SF070) | At the bridge. Tide height alone cannot predict current. The bay grid provides wind and alerts but no usable wave fallback, so missing CDIP heights stay unknown. |
| Rockaway Beach | [SM391](https://cdip.ucsd.edu/mops/?xitem=info&mop=SM391) | Approach outside the cove. The headlands can shelter the beach. |
| Sharp Park | [SM406](https://cdip.ucsd.edu/mops/?xitem=info&mop=SM406) | Pacifica transect off the beach by the pier. Sandbars shift. |
| Princeton Jetty | [SM290](https://cdip.ucsd.edu/mops/?xitem=info&mop=SM290) | Approach about 2.3 km from Surfers Beach. The model misses reflections along the breakwater. |
| Mavericks | [SM305](https://cdip.ucsd.edu/mops/?xitem=info&mop=SM305) | Off the reef. Neither the height nor a window match predicts whether Mavericks breaks or its face height. |

The five profiles apply no height correction. Their initial wind, swell and tide
preferences are uncalibrated. `sourceMap.nwsWaveGrid.coverageStatus` in
`/api/spots` describes the wave fallback only. A value of `absent` leaves
the separate NWS wind and alert checks in place.

## Buoys and offshore forecasts

`GET /api/buoys` returns the catalog's NOAA NDBC stations and the latest
usable observations. Read `observedAt` and `status` for waves, and
`windObservedAt` and `windStatus` for wind. A wave-only station can have
fresh waves and no wind. Heights are in feet, periods in seconds and wind
in knots. The station link identifies the source.

`GET /api/ocean/waves` serves significant wave height in feet and the peak
wave direction from [PacIOOS WaveWatch III](https://pae-paha.pacioos.hawaii.edu/erddap/griddap/ww3_global.html).
`GET /api/ocean/wind` serves wind speed in knots and direction at 10 m from
[NOAA GFS via PacIOOS](https://pae-paha.pacioos.hawaii.edu/erddap/griddap/ncep_global.html).
These fields describe the region. They never feed the break ratings.

Each three-hour frame has a UTC `validAt` and parallel `values` and
`directions` arrays. Read 18 columns from west to east, then 15 rows from
north to south, starting at 41° N, 129° W with a 0.5° step. Directions give
the true bearing the waves or wind come **from**. The map arrows point the
way they travel. A null cell has no reading. `fetchedAt` records retrieval.
The composite series has no single issue time. An unavailable or expired
layer returns HTTP 503 with `Retry-After`.

`GET /api/swell-outlook/{spotId}` returns [16 Pacific dates](#offshore-swell-outlook)
from the latest usable [NOAA GFS-Wave](https://nomads.ncep.noaa.gov/pub/data/nccf/com/gfs/prod/)
station bulletin. The outlook is independent of the map grids. A station
number locates the model point. Buoy observations come from `/api/buoys`.
Surf marks an issue late after 18 hours and returns 503 with `Retry-After`
after 36 hours or if no valid issue is available. An unknown break returns 404.

## Cowell’s Beach camera

`GET /api/cowells/snapshot` and `GET /api/cowells/exposure` serve the latest
original [USGS photographs](https://www.usgs.gov/centers/pcmsc/science/using-video-imagery-study-coastal-change-santa-cruz-beaches)
as JPEGs. Use the time printed on the image. File updates may lag capture by
hours or repeat overnight. Each exposure averages ten minutes.

## MCP

Use Streamable HTTP without a key. Browser clients must use the same origin.
Check `tools/list` for the running version and argument schemas.

- Hosted · `https://surf.alexlee.ai/api/mcp`
- Local Worker · `http://127.0.0.1:8787/api/mcp`

Six tools read forecasts and history. A seventh, `send_feedback`, can send a
short report to Surf's maintainers. The [smoke test](../apps/web/scripts/smoke-public.mjs)
checks discovery and exercises the reads without submitting feedback.

### Connecting and limits

Send one JSON-RPC request per POST with `Content-Type: application/json` and
`Accept: application/json, text/event-stream`. On a 403, verify HTTPS
(HTTP is accepted on loopback), a matching `Host` including any non-default
port, and an exact match between `Origin` and the URL's origin. Server clients
can omit `Origin`. No particular `User-Agent` is required. MCP does not offer
cross-origin browser access.

Each Worker isolate accepts up to 60 requests per client address and 600
total per UTC minute. `RateLimit-Limit` and `RateLimit-Remaining` report the
local client allowance. `RateLimit-Reset` gives seconds to the next minute.
These headers are advisory. On HTTP 429, wait for `Retry-After` seconds.
Requests are limited to 16 KiB. Tool results are limited to 96 KiB.
The server measures `resultBytes` as UTF-8 bytes of the JSON tool result,
excluding JSON-RPC and streaming overhead.

### Response size

All six read tools default to `verbosity: "standard"`, with unrounded forecast
readings and a text copy of the facts. A large full comparison may carry
brief facts in text. If that copy contains `sampleColumns`, pair its names
in order with the values in each non-null `sample` array. The structured
samples keep their usual object fields.

Clients that consume `structuredContent` can opt into
`verbosity: "minimal"` for a one-line text summary and displayed measurements
rounded to two decimal places. Criteria and matching use the original numbers.
For instance, 11.999 kt passes a strict 12 kt limit and displays as 12.
In minimal mode, both spot and window `hazardIndexes` point directly into
the top-level `hazards` array. All indexes start at zero.

### Reading an hour

Use `list_spots` for IDs. Pass `nextOffset` as `offset` to continue.
`spotDates.from` through `spotDates.through` give the seven Pacific dates
you can request, including today. Days 6 and 7 start at `tentativeFrom`
and carry `tentative: true` and a caveat. Recheck closer to the day.

`get_spot_forecast` reads one break. `compare_spots` lines up two to four
breaks. Give `at` as an ISO timestamp on the hour with a UTC offset.
Request up to six hours in one Pacific day. Split at Pacific midnight.
Each break's `freshHours` counts requested hours with fresh wave height,
wind speed and direction, and tide height separately. A row can contain
only a tide prediction. Older forecasts may have no rows for later dates.

Hours before `replayBefore` are model estimates that can differ from both
the original forecast and observed conditions. Read `structuredContent`
with its `units`. A null sample marks a gap.
`format: "brief"` includes wave and wind context. The default `full` adds
regional swell, buoys, tide events and evidence. Check `waveState.validFrom`
and `validTo` for the height interval. NWS can combine many hours of equal
height while period and direction vary. Use `regionalSwell`'s own timestamps
for regional swell components. Large full responses and all minimal full
responses use zero-based `sourceFreshnessRefs` and `waveProvenanceRef` into
the corresponding `evidence` arrays.

### Modeled wave power

`get_spot_forecast` and `compare_spots` report CDIP MOP estimates at the
unscaled model point. A `cove_proxy` samples the approach to the break.
Cowell’s shares a point with Steamer Lane, and Jack’s shares one with
Pleasure Point. The estimates describe energy moving past the point. They
cannot predict the impact of a breaking wave.

| Full sample under `waveState.pointPower` | Brief sample | Meaning |
| --- | --- | --- |
| `modelPointId` | `powerPointId` | CDIP point used for the estimate and its historical comparison |
| `kwPerM` | `powerKwPerM` | Power from all directions in kW per metre of wave crest |
| `longPeriodPct` | `power12sPct` | Percentage of power in bands centered at periods of at least 12 seconds |
| `energy` | `powerEnergy` | `kj` crossing 1 m of crest over one spectral energy period Te, given by `periodSec` |
| `seasonal` | `powerSeasonal` | Historical `month`, time block (`part`), number of hourly `samples` and `percentile` |

Energy in kJ equals kW/m × 1 m × Te in seconds. Te comes from the wave
spectrum and can differ from the peak period. The percentile is the
rounded percentage of matching 2000–2024 CDIP model hours with power at
or below the forecast value. Report 0 as <1% and 100 as >99%.

Match the Pacific month and six-hour block of the selected `forecastAt`.
Overnight, morning, afternoon and evening begin at 00, 06, 12 and 18 PT.
One held power reading can have different percentiles across a boundary.
Missing history leaves the rank unavailable. Missing or stale spectra
leave power unavailable. The brief response adds `powerPointId`,
`powerEnergy` and `powerSeasonal` when any sample has energy or a rank,
using null for missing fields. Older responses can omit them.
The full forecast endpoint returns the published snapshot with its source clocks.

The reference uses [CDIP MOP](https://cdip.ucsd.edu/documents/index/product_docs/mops/mop_intro.html)
hourly reconstructions at the same coordinates and depth. Each block needs
90% coverage overall and at least 20 years with 90% coverage each. The
historical and forecast spectra use different bands. After checking height
against the full spectrum, integrate energy flux across the forecast range
(0.0375–0.255 Hz) using the published widths and finite-depth group speeds.
The calculation assumes uniform energy density within each band, so only
0.03 Hz of the historical 0.225–0.275 Hz band counts. Differences between
the forecast and historical models can shift the rank. It describes the
reconstructed hours and does not predict the chance of a future event.

To rebuild the Worker’s lookup table from the public archive, run
`uv run --project services/extractor --locked --extra grib python -m surf_extractor.power_climate`.
The build checks each source revision against the point catalog and prints
the archive IDs and input digests. No historical download runs on a forecast request.

### Finding sessions

Use `find_windows` once per Pacific date from today through the next six
days. Omit `spotIds` for the whole coast. Split oversized queries by break.
Each full daylight hour must still be ahead with fresh wave and wind data.
Lower bounds are inclusive, upper bounds and end times exclusive. Filters
use unrounded values. Fair includes clean. Calm is outside offshore.

For two or more hours at 2 to under 6 ft with prevailing wind below 12 kt,
pass `minimumHours: 2`, `waveAtLeastFt: 2`, `waveBelowFt: 6`, `windBelowKt: 12`
and `surface: "fair"`. `gust.maxKt` covers only `gust.reportedHours`.
Set `gustBelowKt` to require reported gusts below a separate limit every hour.
`waveSamples` counts distinct height intervals. A window's `link` carries
the original issue, exact interval and filters into Surf. Surf checks those
hours again against the current forecast and flags gaps or changes.

`excludedHours` counts failures by filter, which can overlap. Gaps appear
under `unusableHours`. `longestMatchHours` is measured before the minimum
duration filter. Check `alertCheck` for every result. In standard mode a
window's `hazardIndexes` select overlapping entries in the break’s `hazards`
list. Follow `link` for the provider’s wording.

### Offshore swell outlook

Call `get_swell_outlook` with `{"spotId":"obsf-north"}` or another ID from
`list_spots`. It returns 16 Pacific dates starting today at a representative
offshore station. Nearby breaks can share a station. Check `issuedAt`,
`fetchedAt`, `validFrom`, `validThrough` and `freshness`. Accuracy declines
farther out. Open `link` for today or substitute a returned `date` for
`{date}` in `dayLinkTemplate`.

Each `peak` is the largest listed NOAA GFS-Wave component that day without
a probable local wind flag. Height is in feet, period in seconds and direction
in degrees true, measured from where the swell comes. `peak.at` identifies
the model sample. Use spot forecasts for surf heights and session times.

Zero `samples` means the date has no data. A positive count below
`expectedSamples` means partial coverage. `swellSamples` counts samples
with a separate swell. A null peak on a sampled day means none was
identified. If the outlook is unavailable, the tool returns
`swell_outlook_unavailable`. Missing data never establishes flat surf.

### Similar mornings

Pass `spotId` and `at` to `similar_mornings`. Surf matches a fresh CDIP
point to 7 am Pacific reconstructions from 2000–2024, then compares
other points on the same dates. Read the returned tolerances, rounding
and counts. Fewer than 30 pairs yields no statistics. Several mornings
can belong to one storm. A cove can share an offshore point.
`list_spots` reports point coverage as `similarMornings`. Bolinas has no
mapped point. Even at a mapped break, a stale or incomplete reading or an
NWS fallback can return `no_point_match`. Use `get_spot_forecast` for current
conditions.

### Report a problem

At the end of a task, call `send_feedback` once if a tool was missing, an
answer was misleading or you worked around a limitation. Skip ordinary
retries and correct empty results. Give enough detail to reproduce it.

```json
{
  "what_happened": "Comparing four dates with the same wind limit took four calls and a manual merge. I wanted the longest window across the weekend.",
  "tool_name": "find_windows",
  "blocked": false
}
```

`what_happened` takes up to 1,000 characters. `tool_name` is a forecast tool or
`other` (the default). `blocked` means you could not finish. Include relevant
break IDs, dates and filters. Leave out credentials and unrelated conversation.
The note goes into a dedicated trace in the operator's private logs. Only
this tool submits report text. It cannot change forecasts or read reports.

The response confirms acceptance for best-effort delivery. There is no ticket
or guarantee of review. Continue without retrying even if the trace is
unavailable. Feedback also has its own limit of two requests per client
and twelve in total per isolate per UTC minute.

### Verify a release

For a populated Worker, use the matching checkout and pass its origin
and optionally a Pacific date.

```sh
node apps/web/scripts/smoke-public.mjs http://127.0.0.1:8787
```

This compares published data across APIs. Check `generatedAt`, `waveBasis`
and `sourceStatus` for an older issue or fallback. Check the ingest result
separately for feed failures.

After ingesting fresh CDIP spectra, append `--require-power` to require
a seasonal rank and energy in the selected forecast. The default also
accepts older publications and periods without spectral data.
