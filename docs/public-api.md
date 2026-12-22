# Public forecast API and MCP

Surf publishes the NorCal reference catalog and deterministic forecast readings.
The tools use the same published hourly windows as the coastal table and atlas.

## Browser reads

`GET /api/coast?date=YYYY-MM-DD` returns the requested Pacific date from local
midnight to the next local midnight. The response includes one row per catalog
spot. Each row carries its active generation, available hourly windows, and
explicit missing instants. A repeated local hour on the fall-back day has two
distinct UTC instants.

Forecast status is `available`, `missing`, or `invalid`. An available row can still
have missing hours or fields. The forecast's issue time and the alert feed's latest
check have independent freshness. Failed alert checks preserve previously
received notices, and an empty list with an unknown check offers no assurance
about current conditions. The endpoint sends `Cache-Control: no-store`.

`GET /api/forecast/{spotId}?interval=1h` remains available for the full spot
forecast and evidence. Match the coast `generationId` to the spot response's ETag
before showing evidence for the selected wave forecast.

## Connect an MCP client

Use `https://surf.alexlee.ai/api/mcp` as the Streamable HTTP server URL. For a
self-hosted release, use the same path on the instance's web origin. This public
endpoint has no sign-in step or persistent MCP session. Browser requests with
an Origin header must match the endpoint's origin.

| Tool | Inputs | Result |
| --- | --- | --- |
| `list_spots` | Optional `query`, `offset`, `limit` | Matching catalog IDs and coordinates, with `nextOffset` for remaining matches |
| `get_spot_forecast` | `spotId`, `at`, optional `hours` | Hourly samples and source evidence for the selected break |
| `compare_spots` | Two to four distinct `spotIds`, `at`, optional `hours` | Aligned hourly samples and evidence for those breaks |

`at` is an ISO 8601 instant on the hour with an explicit offset. For example,
`2026-12-23T09:00:00-08:00` means 9am Pacific on December 23. A call can retrieve
one to six consecutive hours within a Pacific date in the five-date forecast
horizon. Compare at most 24 total samples per call. A missing sample has a
`null` value at its requested instant.

The full tool result has a 96 KiB limit. Clients can read the samples and
evidence in `structuredContent`. Larger successful results include a short text
summary with forecast links.

Large comparisons can also include an `evidence` object with
`sourceFreshness` and `waveProvenance` arrays of evidence objects. In that
format, resolve a sample's `sourceFreshnessRefs` and `waveProvenanceRef` using
zero-based indices into the respective arrays. A null reference means evidence
is unavailable. Forecast values and validity intervals remain in each sample.

Tool results carry units, source times, confidence, daylight phases, alert
check status, and a link preserving the selected spot, hour, and known forecast
issuance. CO-OPS heights use feet above MLLW. Incoming directions use degrees
true. Alert results show a known notice category, severity, timing, and
attribution. Follow the linked forecast to read original provider wording.

Run the wire smoke against a populated instance. Pass a date in the forecast
horizon as a second argument to override today.

```sh
node apps/web/scripts/smoke-public.mjs https://surf.alexlee.ai
```

The smoke checks protocol initialization, discovery, forecast reads and
comparison, matching coast data and generations, actionable links, invalid input,
and Origin rejection.
