# Self-hosting

This guide goes from a clone to a verified Cloudflare deployment. A fork needs
nothing that belongs to the maintainer.

## Prerequisites

- Node.js 24, pnpm 11 through Corepack, and `jq`.
- Python 3.12 or newer and [uv](https://docs.astral.sh/uv/) for `pnpm verify`,
  which `pnpm release:prod` also runs.
- A Cloudflare account on Workers Paid, with D1, R2 and Queues. Workers Free
  cannot run this Worker.
- For updates after the first install, a custom domain on the Worker. The
  [production profile](production-releases.md#one-time-profile) requires one.

## Run it locally

```bash
git clone https://github.com/aylee/surf.git
cd surf
corepack enable
pnpm install --frozen-lockfile
pnpm dev
```

When the Worker is listening on `http://127.0.0.1:8787`, load forecasts from a
second terminal:

```bash
pnpm ingest:local
pnpm smoke:local
```

Ingest calls live public endpoints and is safe to rerun.

## Optional Apple Maps basemap

The checked-in [map configuration](../apps/web/src/coast/mapkit-config.json)
ships empty so forks and default builds keep the strict self-only content
security policy (`script-src 'self'`, bundled local map). No Apple account is
needed for forecasts.

To opt into Apple Maps for your own domain at build time:

1. Once membership is active, [create a Maps token](https://developer.apple.com/documentation/mapkitjs/creating-a-maps-token).
   Choose **MapKit JS** and **Domain**. Restrict it at Apple to the exact
   hostname serving Surf, for example `surf.example.org`.
2. Supply `SURF_MAPKIT_DOMAIN` (that lowercase hostname without scheme, port, or
   path) and `SURF_MAPKIT_TOKEN` (the **public, domain-restricted browser token**):
   - For managed production releases (`pnpm release:prod`), add both keys to
     your private `operatorEnvironmentPath` file (`operator.env`). `release:prod`
     passes them only to the Vite client build and folds them into the client
     build digest so rotating a token triggers an `assets-only` release.
   - For standalone builds, export both variables before running
     `pnpm --filter @surf/web build`.
   Never commit tokens to Git and never put a private key or server secret
   here. Apple enforces the domain restriction on the token.
3. Build or release (`pnpm release:prod` or `pnpm --filter @surf/web build`). Opening Map on
   that host loads MapKit JS from Apple, which receives map requests for the
   viewed area. Check that tiles load, pins follow a pan and pinch, and Apple's
   legal links remain accessible below the hour controls. Toggle **Satellite**
   and confirm the view and forecast hour stay in place. Check a different
   hostname for the local map.

If initialization takes over ten seconds or MapKit reports an error, the
bundled map remains available. Reload to retry. To disable Apple Maps, unset
both variables and rebuild; this also restores the default self-only asset
policy.

## Deploy to Cloudflare

### 1. Prepare the account

1. On a new account, open
   [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages)
   and choose a `workers.dev` subdomain. Setup cannot answer that prompt.
2. Confirm Workers Paid in the billing dashboard. A Worker version that reports
   `standard` does not prove it. Setup never changes your plan.
3. Sign in:

```bash
pnpm --filter @surf/web exec wrangler login
pnpm --filter @surf/web exec wrangler whoami
```

Never put a token in the repository or on a command line.

### 2. Stage the private config

Leave `apps/web/wrangler.jsonc` unchanged, because setup requires a clean Git
worktree. Edit a private copy outside the repository, then stage a pinned
snapshot of it:

```bash
set -euo pipefail
config_root="/Users/YOU/Services/surf/config"
activation_id="$(date -u +%Y%m%dT%H%M%SZ)-setup"
config_source="$config_root/wrangler.source.jsonc"
config_snapshot="$config_root/activations/$activation_id/wrangler.instance.jsonc"
install -d -m 0700 "$config_root" "$(dirname "$config_snapshot")"
install -m 0600 apps/web/wrangler.jsonc "$config_source"
${EDITOR:-vi} "$config_source"
snapshot_json="$(pnpm wrangler:snapshot \
  --source "$config_source" --output "$config_snapshot")"
export SURF_WRANGLER_CONFIG="$(printf '%s' "$snapshot_json" | jq -er .path)"
export SURF_WRANGLER_CONFIG_SHA256="$(printf '%s' "$snapshot_json" | jq -er .sha256)"
```

The first `install -m 0600` overwrites the private source. Run it only once per
instance.

In the private source:

- To rename the instance, replace the `surf` prefix in `name`, `database_name`
  and every Queue and dead-letter Queue name. Keep the binding names. Setup lists
  any mismatch before it changes Cloudflare.
- Set `vars.SURF_USER_AGENT` to an application name and a contact you monitor.
  NOAA/NWS asks API clients to identify one.
- Keep `vars.NARRATIVE_ENABLED` at `"false"`.
- Leave out `database_id` and `bucket_name`. Wrangler creates D1 and R2 during
  setup.

If automatic provisioning is not available for your account, create the
resources with
[Cloudflare's manual setup](https://developers.cloudflare.com/workers/wrangler/configuration/#bindings).
Put the D1 `database_id` and the bucket name `<name>-raw-artifacts` in the
private source, then stage a new snapshot. Do not guess IDs.

### 3. Provision and deploy

Run this in the same shell. It is only for an instance that has no Worker yet:

```bash
pnpm setup:cloudflare
```

It creates the Queues, D1 and R2, deploys the Worker, applies migrations and the
seed, and smokes the API. Success prints `"dataCheck":"API structure only"` and
then `"checkpoint":"post-smoke"`.

Keep both snapshots, both hashes and the source revision together. The
`bootstrap-release-identity-ready` line prints the second snapshot's path and
hash.

If setup fails:

- Before the Worker exists, fix the reported error and rerun the command.
- After the Worker exists, do not rerun it. Keep its identity receipt. Set the
  ingest token (step 4) if it is missing, and add the D1 `database_id` to the
  private source. Then set up the
  [production profile](production-releases.md#one-time-profile) and use
  `pnpm release:prod` to adopt the Worker and fix forward.
- Do not delete resources to retry.

### 4. Set the ingest token

Scheduled ingest does not need this token. Manual ingest and managed releases do.
Enter a long random value at the hidden prompt:

```bash
pnpm wrangler -- secret put INGEST_TOKEN
```

Keep the same value as `SURF_INGEST_TOKEN` in the private operator environment
file. Never paste it into a script or a GitHub issue.

### 5. Populate and verify

Load `SURF_INGEST_TOKEN` from that private environment or the ignored root
`.env` (mode `0600`). Use the URL that setup printed.

```bash
export SURF_BASE_URL=https://your-worker.your-subdomain.workers.dev
pnpm ingest:remote
pnpm smoke:cloudflare
```

`pnpm ingest:remote` returns after every spot has published, or names the ones
that did not. The deployment is verified when:

- the smoke reports `"dataCheck":"scored forecasts present"`;
- [`pnpm ops:status`](runtime-operations.md#health-checks) passes;
- the dashboard shows current windows, source freshness and low-confidence
  caveats; and
- the hourly trigger and the ingest Queue consumer are present in Cloudflare.

### 6. Prepare for updates

Add the D1 `database_id` that Cloudflare created to the private source. Then set
up the [production profile](production-releases.md#one-time-profile).

## Turn on Analysis (optional)

Forecasts work without Analysis. Start only when the deployment above is healthy.

1. Record the D1 Time Travel bookmark and export D1, as in
   [backup and restore](runtime-operations.md).
2. Follow the [narrative runner guide](narrative-runner.md) in order. It keeps
   Analysis disabled until the Queues are proven empty and the runner is healthy.

To turn it off, deploy `NARRATIVE_ENABLED=false` first, then follow
[narrative rollback quiescence](runtime-operations.md#narrative-rollback-quiescence).
Never delete a Queue, the DLQ, D1 rows or the `ForecastBriefAgent` namespace to
retry.

## Update an instance

1. Update the checkout:

   ```bash
   git pull --ff-only
   pnpm install --frozen-lockfile
   ```

2. Merge new keys and bindings from `apps/web/wrangler.jsonc` into the private
   source by hand. Keep the instance name, resource IDs, operator contact, routes
   and `NARRATIVE_ENABLED` value. Do not overwrite the source with a fresh copy,
   and do not put secrets in it.
3. Back up D1 before a migration that changes or removes data. See
   [runtime operations](runtime-operations.md).
4. Preview, then release. The preview names any missing or wrong config key:

   ```bash
   export SURF_PRODUCTION_PROFILE=/absolute/path/to/production-profile.json
   pnpm release:prod --plan
   pnpm release:prod
   ```

If a release fails, use
[production releases](production-releases.md#recover-a-failed-release). Do not
roll back by hand before the checks in
[runtime operations](runtime-operations.md): an older Worker may not understand
queued messages.

## Change the spot catalog

After you edit the catalog, run:

```bash
pnpm spots:sync
pnpm spots:check
pnpm test
```

Map a new spot to a CDIP point or coastal grid only with evidence that it
represents the break. Otherwise leave it unavailable or low-confidence.
