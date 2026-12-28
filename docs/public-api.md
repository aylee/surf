# Public forecast API and MCP

Surf serves the same deterministic hourly forecasts to the web app, a JSON API
and MCP clients. It needs no sign-in. A self-hosted instance uses the same paths
on its own origin.

## JSON API

- `GET /api/spots` lists the catalog.
- `GET /api/coast?date=YYYY-MM-DD` returns one row per spot for a Pacific date,
  from local midnight to the next local midnight.
- `GET /api/forecast/{spotId}?interval=1h` returns the full spot forecast with
  its evidence. Its `ETag` matches the coast row's `generationId` when both come
  from the same forecast.

A row's status is `available`, `missing` or `invalid`. An available row can still
have missing hours or fields. The forecast issue time and the latest alert check
are independent. Missing or delayed checks can hide alerts. On the coast and
MCP, `alertCheck.shoreZone` marks a second NWS point on the adjacent shore.
This includes county and zone products for that land point. Both point checks
must succeed. An event's `shoreZone` identifies the shore lookup.
Check NWS for actual warning boundaries. A failed check can retain earlier notices.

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

Earlier releases expose the first three tools. The [smoke test](../apps/web/scripts/smoke-public.mjs)
has runnable requests for all five.

### Reading an hour

Use `list_spots` for IDs. Pass `nextOffset` as `offset` to continue.
`get_spot_forecast` reads one break. `compare_spots` lines up two to four
breaks. Give `at` as an ISO timestamp on the hour with a UTC offset.
Request up to six hours in one Pacific day. Split at Pacific midnight.

Hours before `replayBefore` are model estimates that can differ from both
the original forecast and observed conditions. Read `structuredContent`
with its `units`. A null sample marks a gap.
`format: "brief"` includes wave and wind context. The default `full` adds
regional swell, buoys, tide events and evidence. One wave sample can span
three hourly readings. Check `validFrom` and `validTo` before counting
distinct samples. Large responses use zero-based `sourceFreshnessRefs` and
`waveProvenanceRef` into the corresponding `evidence` arrays.

When available, `waveState.pointPower` gives modeled wave power at the
CDIP `modelPointId`. `kwPerM` (`powerKwPerM` in brief samples) is the
all-direction energy flux per metre of wave crest. `longPeriodPct` is
the percentage of that flux (`power12sPct`) in bands centered at periods of 12 seconds
or longer. These values describe the unscaled point, which can lie
outside a cove. They share the native wave interval. Missing or stale
spectra leave power unavailable. The full forecast endpoint returns
the original published snapshot with its source clocks.

### Finding sessions

Use `find_windows` once per Pacific date from today through the next four
days. Omit `spotIds` for the whole coast. Split oversized queries by break.
Each full daylight hour must still be ahead with fresh wave and wind data.
Lower bounds are inclusive, upper bounds and end times exclusive. Filters
use unrounded values. Fair includes clean. Calm is outside offshore.

`excludedHours` counts failures by filter, which can overlap. Gaps appear
under `unusableHours`. `longestMatchHours` is measured before the minimum
duration filter. Check `alertCheck` for every result and use `hazardIndexes`
to find overlapping entries in the break’s `hazards` list. Follow `link`
for the provider’s wording.

### Similar mornings

Pass `spotId` and `at` to `similar_mornings`. Surf matches a fresh CDIP
point to 7 am Pacific reconstructions from 2000–2024, then compares
other points on the same dates. Read the returned tolerances, rounding
and counts. Fewer than 30 pairs yields no statistics. Several mornings
can belong to one storm. A cove can share an offshore point. Bolinas has
no matching point. Use a separate forecast call for current conditions.

### Verify a release

For a populated Worker, use the matching checkout and pass its origin
and optionally a Pacific date.

```sh
node apps/web/scripts/smoke-public.mjs http://127.0.0.1:8787
```

This compares published data across APIs. Check `generatedAt`, `waveBasis`
and `sourceStatus` for an older issue or fallback. Check the ingest result
separately for feed failures.
