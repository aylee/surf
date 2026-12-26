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
are independent. An empty alert list with an unknown alert check is not an
all-clear.

## MCP

Connect a Streamable HTTP client to `https://surf.alexlee.ai/api/mcp`. A browser
client must run on the same origin.

| Tool | Use |
| --- | --- |
| `list_spots` | Find spot IDs. Pass `nextOffset` as `offset` for more. |
| `get_spot_forecast` | Read one spot |
| `compare_spots` | Read the same hours for two to four spots |

- `at` is an ISO 8601 time on the hour with an offset, such as
  `2026-12-23T09:00:00-08:00`.
- One call covers one to six hours within one Pacific date, from today through
  the next four dates.
- A `null` sample means that hour is missing.
- Read values from `structuredContent`. `units` gives the unit of each value.
- A large comparison moves evidence into `evidence.sourceFreshness` and
  `evidence.waveProvenance`. `sourceFreshnessRefs` and `waveProvenanceRef` are
  zero-based positions in those lists, and `null` means no evidence.
- Alerts carry only kind, severity, times and source. Follow `link` for the
  provider's wording.

Check a populated instance from a clone of its release, with an optional date as
the second argument:

```sh
node apps/web/scripts/smoke-public.mjs https://surf.alexlee.ai
```
