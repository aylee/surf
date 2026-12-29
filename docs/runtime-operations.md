# Runtime operations

Run every command from the repository root. `pnpm wrangler -- ...` and
`pnpm ops:status` need `SURF_WRANGLER_CONFIG` and `SURF_WRANGLER_CONFIG_SHA256`,
the external config snapshot described in [self-hosting](self-hosting.md).
Never point them at the editable source. Releases are in
[production releases](production-releases.md).

## Health checks

```bash
export SURF_BASE_URL=https://your-worker.your-subdomain.workers.dev
pnpm ops:status
pnpm smoke:cloudflare
```

`ops:status` compares the spots in D1 with the checked-in catalog and requires a
ready forecast for every spot at `1h` and `3h`. To compare the spots an origin
serves, run `node apps/web/scripts/smoke-public.mjs ORIGIN` from the checkout of
the live release. `smoke:cloudflare` must report 0
`pendingForecastReadModels` and `scored forecasts present`.

Tail Worker logs and list the newest source runs:

```bash
pnpm wrangler -- tail
pnpm wrangler -- d1 execute DB --remote --command \
  "select source_id, status, started_at, completed_at, error from source_runs order by started_at desc limit 20"
```

- Check the newest run, not only HTTP availability. A healthy dashboard with
  stale source rows is a degraded forecast.
- Never replace stale inputs with fixture data.
- `503 forecast_temporarily_unavailable` has two causes. The Worker log says
  `forecast_read_model_missing` when no generation exists and
  `forecast_read_model_lookup_failed` when the D1 read failed.
- Cloudflare `1102` or `exceededCpu` on a public GET is a read-path regression.
  Fix it in the read path.
- `ops:status` proves Queue wiring only. Use
  [Queue metrics](https://developers.cloudflare.com/queues/observability/metrics/)
  for backlog, retries and the DLQ, and
  [Workers Observability](https://developers.cloudflare.com/workers/observability/errors/)
  or Logfire for `exceededCpu` and `1102`.
- Pulling a DLQ message leases it, reveals its body and changes its delivery
  state.

To see which version is live:

```bash
pnpm wrangler -- deployments status --json
```

It must show exactly one version at 100%. `versions list` is upload history and
does not say what is live. Check this before you retry or roll back a failed
activation.

After ingest, `stale_past` should be zero in every row of this query. Run it with
`pnpm wrangler -- d1 execute DB --remote --command`:

```sql
select 'tide_forecasts' as table_name, count(*) as total,
  coalesce(sum(case when julianday(forecast_at) < julianday('now', '-2 days') then 1 else 0 end), 0) as stale_past
from tide_forecasts
union all
select 'wind_forecasts', count(*),
  coalesce(sum(case when julianday(forecast_at) < julianday('now', '-2 days') then 1 else 0 end), 0)
from wind_forecasts
union all
select 'wave_forecasts', count(*),
  coalesce(sum(case when julianday(forecast_at) < julianday('now', '-2 days') then 1 else 0 end), 0)
from wave_forecasts;
```

## After a release

1. Run `pnpm smoke:cloudflare` once with the custom hostname and once with
   the `workers.dev` origin, when the deployment has both.
2. After the next hourly run at minute 17, find its `ingestId` in Logfire and
   require:
   - one `source_ingest_dispatched`;
   - one `source_ingest_published` for each
     [batch key](../apps/web/worker/ingest/source-batches.ts);
   - one `forecast_materialization_published` for each spot at `1h` and `3h`;
   - no `exceededCpu` or `1102`.

A redelivery may add `forecast_materialization_skipped` with
`reasonCode: "forecast_generation_already_active"`. Do not count it as a
publication. A missing or duplicate publication, or any other skip reason, is a
failure.

### Change the CPU limit

On `exceededCpu`, inspect CPU traces and D1 rows read, then shrink or split the
work before you raise `limits.cpu_ms`. `rows_read` is a cost signal, not a CPU
measurement. Before a first setup, verify Workers Paid in the Cloudflare billing
dashboard.

1. Record the active Worker version and a D1 Time Travel bookmark:

   ```bash
   pnpm wrangler -- deployments status --json
   pnpm wrangler -- d1 time-travel info DB
   ```

2. Run `pnpm check:cloudflare`, then `pnpm release:prod`.
3. Inspect the exact version the release printed:

   ```bash
   pnpm wrangler -- versions view <version-id> --json
   ```

4. Require `resources.script_runtime.usage_model` to be `standard`, one active
   deployment at 100%, one complete ingest, and zero `exceededCpu` Queue
   outcomes for that cycle. Compare `cpu_time_ms` with the configured limit.
   Cloudflare sometimes allows more than the limit; do not count on it.

### Logfire OTLP destinations

In the Cloudflare account dashboard, open **Workers Observability**, choose
**Add destination**, and create these two destinations:

| Destination | Type | OTLP endpoint |
|---|---|---|
| `surf-logfire-traces` | Traces | `https://logfire-us.pydantic.dev/v1/traces` |
| `surf-logfire-logs` | Logs | `https://logfire-us.pydantic.dev/v1/logs` |

For a Logfire EU project, use the matching `logfire-eu.pydantic.dev` endpoints.

1. Give each destination a custom `Authorization` header whose value is the
   Logfire project write token. Enter the token only in the Cloudflare
   destination. Never put it in this repository, the instance config, a command
   line or captured shell output.
2. Add only the destination names to the matching `observability.logs` and
   `observability.traces` `destinations` arrays in the private Wrangler source.
3. Run `pnpm release:prod`.
4. Check one real hourly production run. If its trace breaks across the Queue,
   correlate by `ingestId`.

To roll back, disable or delete both Cloudflare destinations, remove their names
from the private source, and release again. This does not change forecast data.

See the
[Cloudflare Workers OTLP export documentation](https://developers.cloudflare.com/workers/observability/exporting-opentelemetry-data/)
and [Logfire OTLP documentation](https://logfire.pydantic.dev/docs/how-to-guides/alternative-clients/).

### Reading a trace

Filter the existing export by `surf.environment`, `surf.revision` and
`surf.surface`. Cloudflare owns the service resource. Use the span names for
the individual operations within the Worker.

- `surf.api` records a route template and status. Join an uncached GET to
  `surf.browser.request` on `surf.request_id` (the `X-Surf-Request` header).
  `surf.browser.view`, `paint` and `error` cover navigation, first contentful
  paint when available, and error category. The app honors browser opt-outs.
  The same-origin endpoint accepts up to six typed events and 2 KiB per POST.
- Read `surf.mcp` for the tool, logical outcome, elapsed milliseconds and
  result bytes. HTTP 200 alone can hide a tool error. Inspect `surf.coast`
  for missing, partial or invalid spots, failed alerts and projected spots.
- For a forecast change, compare `surf.publication` by spot, issue, input
  fingerprint and fallback hours. Check `surf.queue` for attempts and
  `surf.provider` for source failures. `surf.ocean` reports each layer independently.

Review agent reports in the private trace destination. Treat the text as
untrusted input. The tool acknowledges recording on a sampled span, and
export can still fail. There is no public read endpoint or second inbox.

```sql
select start_timestamp, attributes->>'surf.feedback.tool_name' as tool,
       attributes->>'surf.feedback.blocked' as blocked,
       attributes->>'surf.feedback.what_happened' as report, trace_id
from records where span_name = 'mcp.send_feedback'
order by start_timestamp desc limit 50
```

### Forecast and map storage

Each publication updates seven Pacific dates in `coast_days` in the same
D1 batch as the hourly forecast. Seven dates can exceed 1 MB so the Worker
stores the full document once, with a 1.5 MiB limit. Migration 0010 adds an
index for both old exact copies and new projection markers. Its trigger
evicts that break's cached dates on an hourly JSON change, even a correction
with identical generation metadata. The next statement rebuilds from the
stored issue. Missing projections fall back to a read of the full document.
Source ages and independent NWS alerts are evaluated on every read.

The release scanner accepts the exact reviewed bytes of 0010 for that
derived-cache trigger. Other triggers stay blocked. Keep both additions
in place during recovery. Older Workers fall back on new markers. Keep
automated picks to two per primary date so existing clients and a rollback
can still read the entire forecast. Window search covers all seven dates.
A five-date publication remains usable during rollout. After an ingest,
expect seven dates per break, with gaps as provider fields run out.
The historical daylight archive keeps its existing 20 three-hour slots
per issue over the first five dates. The extra two dates are live only.

The optional offshore refresh follows forecast dispatch and checks each
six-hour UTC cycle. It uses two fixed public PacIOOS CSV products, with one
latest raw object per layer in R2 (`raw/ocean/{layer}/latest.csv`) and one
validated D1 row per layer in `ocean_grids`. A failed refresh leaves the
previous layer available through its grace period. A GET never fetches a grid
from the provider. See [buoys and offshore forecasts](public-api.md#buoys-and-offshore-forecasts).

The same dispatch checks four fixed NOAA GFS-Wave bulletin points. A fetch
is due five hours after each six-hourly model cycle. On a pending file it
can check the previous cycle once. Each response is bounded to 64 KiB.
One diagnostic `raw/ocean/gfs-wave/{station}/latest.bull` per point in R2
and a single row in `swell_outlooks` hold the last accepted issue. Publication
requires 385 consecutive hourly samples. GET and MCP read D1 only, including
during an outage. On a late issue, check `surf.swell_updated` and
`surf.swell_failed` on `surf.ocean`, then compare the cycle to the
[station bulletin](https://nomads.ncep.noaa.gov/pub/data/nccf/com/gfs/prod/).
A failed station cannot block other stations, local forecasts or the map.
Leave the additive table in place during rollback.

## Manual ingest

Production needs the Worker secret `INGEST_TOKEN` and the same value in
`SURF_INGEST_TOKEN`, from the shell or the ignored root `.env`. Run
`chmod 600 .env` before you put a credential in it.

```bash
export SURF_BASE_URL=https://your-worker.your-subdomain.workers.dev
pnpm ingest:remote
```

The command waits for publication. On timeout it names the spot and interval
pairs that did not publish. If an error says `do not retry`, the ingest may
already be queued, and running the command again adds a second one. Check the
ingest Queue and recent `source_runs` first.

Do not weaken production authentication to simplify automation. Use the scheduled
Queue path.

## Provider failure

1. Inspect recent `source_runs` and Worker logs.
2. Confirm whether one adapter or the full ingest failed.
3. Check the provider's public endpoint and timestamps. Never substitute a
   different product under the same source ID.
4. Retry one manual ingest after a transient outage.
5. If the provider contract changed, capture a bounded fixture, update the
   adapter and tests, then deploy. Keep the stale or unavailable status visible
   until the new parser is verified.

Raw R2 artifacts and source hashes are the evidence for parser and provider
disagreements.

## Forecast read-model failure

A failed spot keeps its previous generation, and the other spots keep advancing.
Inspect all pairs without printing forecast JSON:

```bash
pnpm wrangler -- d1 execute DB --remote --command \
  "with intervals(interval) as (values ('1h'), ('3h')) select s.id as spot_id, i.interval, case when r.spot_id is null then 'missing' else 'ready' end as state, r.generated_at, r.materialized_at, length(r.forecast_json) as json_chars from spots s cross join intervals i left join forecast_read_models r on r.spot_id=s.id and r.interval=i.interval where s.active=1 order by s.id,i.interval"
```

Require exactly one `ready` row for every checked-in spot at both `1h` and `3h`.

If any pair is missing:

1. Tail the Worker logs.
2. Run one `pnpm ingest:remote`.
3. Rerun the query.
4. Run `pnpm smoke:cloudflare`.
5. Before you retry again, inspect `forecast materialization failed for <spot>`
   in the logs and the `<instance>-ingest-dlq` Queue.

Do not insert or hand-edit read-model JSON. A narrative Queue, runner, oMLX or
result validation failure cannot remove these rows.

## Analysis failure

`/brief` returns `published`, `pending` or `unavailable`. Never replace `pending`
or `unavailable` with deterministic prose. The charts run independently of `/brief`.

1. Inspect ledger metadata only, not stored prompts or snapshots:

   ```bash
   pnpm wrangler -- d1 execute DB --remote --command \
     "select status, count(*) as jobs from narrative_jobs group by status order by status"
   pnpm wrangler -- d1 execute DB --remote --command \
     "select entity_id, local_date, status, enqueue_attempts, deadline_at, last_reason_code, updated_at from narrative_jobs order by updated_at desc limit 30"
   ```

2. Check the runner without printing credentials or job payloads. For the
   production runner, use the verified `check` and `status` commands in
   [local narrative runner](narrative-runner.md). For a runner in this checkout:

   ```bash
   export NARRATIVE_EXPECTED_RELEASE_SHA="$(git rev-parse HEAD)"
   pnpm --filter @surf/narrative-runner config:check
   pnpm --filter @surf/narrative-runner status
   ```

3. Before one deliberate retry, inspect the narrative DLQ metrics, the runner
   status error code, the D1 reason code and oMLX health.

### Narrative rollback quiescence

Follow the steps in order. The runner commands are in
[local narrative runner](narrative-runner.md).

1. Deploy `NARRATIVE_ENABLED=false`. This stops new jobs. The runner keeps
   polling and can still publish callbacks until step 3 passes.
2. Boot out the runner LaunchAgent. `launchctl bootout` is asynchronous, so use
   the runner guide's bounded poll through `ExitTimeOut`, not one immediate
   `launchctl print`.
3. Prove the drain completed: `state: "stopped"`, a dead PID and an unloaded
   launchd label. Do not continue until all three hold.
4. Remove the HTTP pull consumer from the `<instance>-narrative` Queue.
5. Record that `<instance>-narrative` has no leased or retrying messages. Record
   its available backlog and the DLQ count. Do not pull or delete either.
6. Keep the disabled current Worker active for at least the fallback delay. With
   the tracked `NARRATIVE_FALLBACK_DELAY_SECONDS` of 600, a watchdog can wait up
   to 32 minutes.
7. Prove with Queue metrics that `<instance>-narrative-fallback` has zero
   available, delayed, leased and retrying messages. Only then activate a
   payload-incompatible predecessor.
8. Revoke result or Queue credentials only after all of these proofs.

Do not delete a Queue, the DLQ, D1 ledger rows or the fallback ledger as
recovery. Leave additive migration 0005 in place.

Keep the prior release directory, activation record and rendered plists as the
runner rollback target. Install LaunchAgents only with the runner guide's
controller, from a clean detached release worktree at the recorded merged SHA
after a frozen install. Never run them from a developer checkout.

## Backup and restore

Before risky schema or retention work, record the current D1 Time Travel
bookmark, then create a dated export outside the repository:

```bash
pnpm wrangler -- d1 time-travel info DB
mkdir -p "$HOME/surf-backups"
pnpm wrangler -- d1 export DB --remote \
  --output "$HOME/surf-backups/surf-$(date -u +%Y%m%dT%H%M%SZ).sql"
```

1. Copy the bookmark from the output into the rollout record. Do not run a
   restore.
2. Verify that the export file is not empty.
3. Treat the export as sensitive operational data and store it under your own
   backup policy.

To restore:

1. Restore into a new recovery database first, not over the active instance.
2. Bind the recovery database to a temporary Worker, apply the export and smoke
   it.
3. Only then change the production binding.

A Time Travel restore overwrites the remote database in place. Use it only for
confirmed data corruption, with explicit operator approval. For application
defects, prefer a forward fix or a recovery database.

A restore also rewinds `narrative_fallback_attempts`, the ledger that caps paid
Gemini calls. If Analysis is on, first finish
[narrative rollback quiescence](#narrative-rollback-quiescence) and export that
table. Compare it with the restored table before you turn Analysis back on.

A D1 export does not include R2. Deleting raw artifacts, or changing how long
they are kept, needs its own lifecycle and recovery plan. Deploying code does not
install the R2 lifecycle policy or delete stored objects.

## Raw storage

Raw R2 bodies are evidence for incidents. Forecasts never read them.

- Nothing in this repository installs an R2 expiry rule. An operator applies
  [the proposed policy](raw-storage-lifecycle.proposed.json) by hand, once it is
  authorized. Keep the bucket's multipart-abort rule and every unrelated rule.
- Expiry also deletes objects that already exist, usually within 24 hours.
  Removing the rule stops later expiry and restores nothing. Export any evidence
  you need for longer than 30 days first.
- D1 metadata outlives a body by five days. If expiry is blocked for longer,
  bodies outlive their metadata, so inspect both.
- Aim for under 1 GiB. Investigate at 2 GiB, or at more than 50 MiB of new
  `storedBytes` a day in the `raw_artifact_storage` log. At 8 GiB across the
  account, find the cause before you capture more. None of these is an installed
  alert.
- To stop growth, stop capture. Never stop the forecast schedule.

List objects without changing anything:

```bash
pnpm storage:audit --bucket YOUR_BUCKET --prefix raw/ \
  --before 2026-10-02T00:00:00Z --output /tmp/raw-inventory.jsonl
```

The listing is not a snapshot, and it includes objects newer than the cutoff. For
an approved cleanup:

1. Name the bucket, prefixes, cutoff, selected object count and bytes, age range,
   dependencies, manifest checksum and feature impact in the approval.
2. Confirm the live binding and every writer.
3. Recheck each key's ETag, size and modification time. Skip changed objects and
   stop on any doubt.
4. Delete only the approved, rechecked R2 keys. Then use the verified deletion
   receipts to clear only their `source_artifacts` rows and `source_runs` archive
   pointers. Never delete a source run that a forecast references.

Leave migration 0006 in place on a rollback. During a long rollback, keep
expiring v2 metadata, because its foreign keys block source-run retention.
Reverting the writer does not bring back expired bodies. Do not resume unbounded
legacy writes without a time limit and a storage limit.

## Capacity limits

- Review the measured breakdown at 700,000 projected month-end Queue operations.
  Stop new narrative admission before the projection reaches 900,000. Workers
  Paid includes 1,000,000 operations a month for the whole account.
- To stop admission, complete steps 1 to 4 of
  [narrative rollback quiescence](#narrative-rollback-quiescence). Forecasts stay
  available.
- Never drain the DLQ to save quota. It adds billed reads and deletes.
- Do not add retries, shorten polling or admit another region or domain unless a
  new combined projection stays below the included allowance.
- Alert at 500 MB of narrative storage or 4 GB of total D1. Shorten the horizon
  or reduce admission before either grows further.
- Change a retention horizon only with a capacity estimate, fresh-D1 retention
  tests, and a named backup and rollback.
- Before you add a region or domain, measure serialized job chunks, Queue
  operations, depth, retries and DLQ rate, terminal job rate, stored job,
  snapshot and revision bytes, rejection and expiry rate, and the seven-day D1
  total.
- Do not put another domain's ledger in the Surf D1 database without its own
  capacity decision.

## Rollback

Worker activation is the rollback boundary: cron, traffic or backlog can use the
new version immediately. Fix forward by default, as described in
[production releases](production-releases.md).

A manual rollback also blocks `pnpm release:prod`. The live Worker no longer
matches the active release receipt, and no option adopts it again. Plan how you
will release afterwards before you start.

Roll back only after you prove that the Queue is quiescent, no consumer is in
flight, and every queued payload is compatible with the predecessor.

If the predecessor does not understand the current `source-batch` or
`analysis-signal` payloads:

1. Deploy `NARRATIVE_ENABLED=false`.
2. Stop new work. Remove the cron trigger in the Cloudflare dashboard and run no
   manual ingest. Most releases do not restore it, so add `17 * * * *` back by
   hand after the recovered Worker passes its smoke test.
3. Wait for every root, source-batch, materialization and Analysis-signal job to
   settle. Keep Queue delivery on, because a paused Queue does not drain.
4. Prove that the ingest Queue has no available, delayed, leased or retrying
   messages.
5. Pause Queue delivery.
6. Inspect the ingest DLQ. Do not replay a `source-batch` or `analysis-signal`
   message into the predecessor.
7. Complete [narrative rollback quiescence](#narrative-rollback-quiescence).

Then, if the schema is backward compatible, roll back to the exact version you
verified. Without an ID, Wrangler picks the previous deployment, which can be the
Worker you just disabled:

```bash
pnpm wrangler -- versions list
pnpm wrangler -- rollback VERIFIED_VERSION_ID
```

- Do not roll Worker code behind an incompatible schema. Leave additive D1 tables
  and indexes, and R2 data, in place.
- The rollback target must still export `ForecastBriefAgent`. Do not enable,
  remove or tombstone it during a rollback.
- A failed release can leave an inactive uploaded version. Never activate it by
  hand. Diagnose the failure and retry the supported release.
- If a release fails after activation, the new Worker is live. Fix forward.
- For a risky migration, name a forward fix or a recovery-database plan in the
  pull request and release notes before you deploy.
- A Queue consumer change that breaks old payloads must keep handling them or add
  a message-level version fence before it ships.

## Stop ingest during recovery

1. Pause Queue delivery and remove the cron trigger in the Cloudflare dashboard.
2. Wait for in-flight work to finish.
3. Confirm that `source_runs` has stopped advancing.
4. After the recovered Worker passes a smoke test, resume Queue delivery, add the
   `17 * * * *` cron trigger back by hand, and check it in Cloudflare.

## Removing an instance

Export any data you want to keep. Then delete the Worker and each D1, R2 and
Queue resource from your own Cloudflare account. Deletion is not reversible, and
this repository does not automate it.
