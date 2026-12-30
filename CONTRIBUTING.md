# Contributing to Surf

Thanks for checking out Surf. Surf is a small, deterministic, self-hosted
Northern California surf forecast app and MCP server built on Cloudflare Workers
and D1.

## Quick start (offline)

Use Node.js 24 and pnpm 11 via Corepack. No API keys, accounts or network calls
are required to explore the app and MCP server locally:

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm demo
```

`pnpm demo` applies local D1 migrations, seeds a deterministic 7-day offline
dataset for all 19 breaks (including buoys, ocean grids and 16-day offshore
swell outlooks), and starts the local Worker at `http://127.0.0.1:8787` (MCP at
`http://127.0.0.1:8787/api/mcp`).

To test against live public NOAA and CDIP feeds instead:

```bash
pnpm dev
# in a second terminal:
pnpm ingest:local
pnpm smoke:local
```

## Verification gate

Every change must pass the repository verification gate before opening a PR
(requires Python 3.12+ and [uv](https://docs.astral.sh/uv/) for the extractor
tests):

```bash
pnpm verify
```

`pnpm verify` runs:

1. Fresh local D1 migration + 19-break seed verification (`pnpm verify:local-d1`)
2. Portability, secret-hygiene, CSP and Wrangler config checks (`scripts/check-portability.mjs`)
3. Architectural boundary checks (`scripts/check-architecture.mjs`)
4. TypeScript typechecking across all packages (`pnpm -r --if-present check`)
5. Release script tests (`node --test scripts/test/*.test.mjs`)
6. Web UI, Worker unit and real `workerd` integration tests (`pnpm -r --if-present test`)
7. Python extractor tests (`pytest` under `services/extractor/`)
8. Production client build + secretless Cloudflare dry-run (`pnpm check:cloudflare`)

## Where to start

| If you want to change… | Look here |
|---|---|
| Frontend views (Forecast, Compare, Map, Guide, History) | `apps/web/src/coast/` |
| HTTP API routes, caching, headers, telemetry | `apps/web/worker/index.ts`, `telemetry.ts` |
| MCP tools and response budgets | `apps/web/worker/mcp.ts` |
| Upstream NOAA / CDIP / PacIOOS / USGS adapters | `apps/web/worker/adapters/` |
| Deterministic scoring, wind surface labels, break catalog | `packages/forecast-core/src/` |
| Shared Zod contracts and freshness rules | `packages/contracts/src/` |
| D1 schema migrations and NorCal seed | `packages/db/migrations/`, `packages/db/seeds/` |
| Historical CDIP / NDFD calibration scripts | `services/extractor/` |
| Architecture & system data flow | [`docs/architecture.md`](docs/architecture.md) |
| Logfire telemetry & edge hardening | [`docs/observability.md`](docs/observability.md) |

## Project principles

- **Keep missing data missing.** Never fill unavailable wave heights, wind
  readings or alerts with zeros, guesses, adjacent breaks or synthetic fixtures.
- **Keep estimates distinct from measurements.** Label modeled point heights,
  outside-cove proxies (`cove_proxy`) and NWS fallbacks clearly.
- **Keep core scoring pure.** `packages/forecast-core/src` has zero network I/O
  and zero implicit clock reads (`Date.now()`, `new Date()`).
- **Keep public feeds free and keyless.** Adapters may only call public agency
  endpoints allowlisted in `scripts/lib/architecture-rules.mjs`.
- **Keep migrations append-only.** Never edit or delete existing files in
  `packages/db/migrations/`.
- **Keep the repo portable.** Never commit Cloudflare IDs, tokens, personal
  paths, proprietary forecasts or owner-specific domains.

## Updating the break catalog

If you add or adjust a break in `packages/forecast-core/src/spot-registry.ts`,
regenerate and verify the checked-in SQL seed:

```bash
pnpm spots:sync
pnpm spots:check
pnpm verify
```

Map a break to a CDIP MOP point or coastal grid only with documented coordinate
and coverage evidence; otherwise leave that feed unmapped so missing coverage
stays explicit.

## Pull requests

- Keep PRs focused on one logical change with tests covering the behavior.
- Use Conventional Commits titles (for example `feat(coast): ...`, `fix(worker): ...`).
- Never include live production deployment changes in a code PR.
