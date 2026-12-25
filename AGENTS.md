# surf

A free surf forecast for Northern California, built from public ocean and weather feeds.

- `pnpm verify` is the gate and matches CI. A failing check says which rule it
  protects and why. Fix the code, not the check.
- Leave live instances alone. `wrangler --remote`, `pnpm ingest:remote`,
  `setup:cloudflare`, `release:prod`, and any remote D1, R2, queue or secret
  change need the operator to ask for that exact action and to name the backup
  and rollback. Credentials on this machine are not permission.
- Missing data stays missing. Never fill a gap with a fixture or a guess, and
  never present an estimate as a measurement.
- Never commit secrets or proprietary forecasts, or put a token in a command
  line, log, fixture or issue.
- This helps people plan a surf. It is not navigation or safety advice.
