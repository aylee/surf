# Production releases

Choose one publisher per instance. Existing operator-managed instances use
`pnpm release:prod`. After an explicit cutover, GitHub Actions
publishes compatible merges on `main` after `Verify` passes. For a new
instance, start with [Self-hosting](self-hosting.md).

## Rehearse an app build

Use a clean checkout without local dotenv files and Node 24.x (24.4+).
Run `pnpm install --frozen-lockfile` and `pnpm build:app` in the same
environment. The command builds the site and Worker once with synthetic
bindings and no optional MapKit inputs. It stamps the commit and digests,
runs `wrangler versions upload --no-bundle --dry-run`, then verifies the
Worker bytes, client files and local `/api/health` and `/build.json` replies.
Wrangler skips asset transfer in a dry run. There is no publish flag.
No operator profile, vault, release journal or token is needed.

## Configure the hosted publisher

The [CI workflow](../.github/workflows/ci.yml) publishes only on a push to
`main` in `aylee/surf`. Pull requests run verification only. After the
merged commit passes verification, a fresh runner checks it out without
persisting Git credentials and installs locked dependencies. Only the final
step receives production inputs and runs `node scripts/deploy-app.mjs`.
Main runs are serialized. New pushes leave a running deployment alone.

Restrict the GitHub [production environment](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
to the `main` branch. No per-release approval is needed. Configure these
inputs on the environment before enabling the publisher.

- Use environment secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`
  and `SURF_MAPKIT_TOKEN`. Scope the deployment token to **Individual Workers**
  with [Editor](https://developers.cloudflare.com/workers/authorization/workers/)
  on the existing Surf Worker alone. Give it no account-wide Workers or
  Queues access. Stop if a required Worker check is denied.
- Use environment variables `SURF_WORKER_NAME`, `SURF_BASE_URL` and
  `SURF_MAPKIT_DOMAIN`. Set the existing Worker name, single HTTPS origin
  and its hostname. The [domain-restricted MapKit token](self-hosting.md#optional-apple-maps-basemap)
  is public in the browser. Keep ingestion credentials, operator profiles
  and private keys out of the workflow.

The publisher checks the Worker's cron schedule and verifies the exact
`INGEST_QUEUE` producer name and target on both the active and uploaded
versions. Wrangler's raw upload binding carries the same queue name
without looking up Queues. The operator checks the consumer separately.

The command checks current main and the active version, builds once, uploads
the exact Worker and assets as one version without provisioning, and assigns
it 100% of traffic. It verifies the serving version, commit, digests and
static files. The hourly refresh runs separately.

## Switch an existing instance to GitHub Actions

Merging the workflow into `main` starts the first deployment. Complete
these steps before that merge.

1. Get the operator's approval for the cutover with a named backup and
   rollback. Check `pnpm release:status`, resolve incomplete releases and
   stop manual releases. Save the last receipt, the sole active deployment and
   version IDs, and the commit and digests from `/api/health` and
   `/build.json` on each origin. Resolve any disagreement before switching.
2. Check the connected Worker, account and domain together. Confirm the
   existing bindings, consumers, cron, CPU limit, compatibility date and flags
   match the template. Verify the consumer Worker, source and dead-letter
   queues, batch size, timeout, retries and concurrency against
   [the instance configuration](../apps/web/wrangler.jsonc). Record
   observability settings. Keep required checks
   on protected `main`, forbid force pushes, and disable preview deploys.
   Treat merged build code as privileged. The name-only
   activation config keeps Wrangler from patching observability.
3. Keep Cloudflare Workers Builds disconnected. GitHub Actions must be the
   sole publisher. Keep the old journal as history. Retire
   `pnpm deploy` and `pnpm release:prod` for this instance. They require the
   old deployment ID, even if a rollback restores the same version.

Compare the live commit to the whole candidate. The [path check](../scripts/lib/app-compatibility.mjs)
holds changes to Wrangler settings, D1 migrations and seeds, the spot
registry, persisted forecast schemas, projections and Queue contracts.
This check catches known high-impact paths. Review each change for
compatibility with stored rows and pending messages. Existing forecasts
stay available until the next successful scheduled refresh. A held change
also holds later merges until it is reverted or an operator separately
plans, backs up and completes the transition. Never reset the old journal.

## Recover a GitHub Actions release

If the result is uncertain, pause merges. Cancel queued main runs and any
still verifying. Let active deployments finish. Confirm no publisher is
running or pending. Recheck the consumer and its settings as at cutover.
Check the sole active deployment and both endpoints before another write.
If the new version is already serving, verify it instead of repeating the
deployment. Check a public forecast separately.
If a stale run left an inactive upload, confirm which commit is
serving and merge a fresh corrective commit once the publisher is idle.
A broken health or build endpoint blocks corrective merges. In that case
restore a compatible version before resuming.

For a [Cloudflare rollback](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/),
first follow the [Queue and schema checks](runtime-operations.md#rollback).
Select the recorded compatible version ID. Rollback creates a new
deployment and leaves D1, R2 and Queue contents in place. Verify the restored
version, both endpoints and the next scheduled refresh. Revert or fix the
bad commit on `main` before resuming merges.

## One-time profile

The following commands apply to operator-managed instances only.

Copy [`production-profile.example.json`](production-profile.example.json) to
`/Users/YOU/.local/state/surf/production-profile.json` and replace every
placeholder with a canonical absolute path. For any other location, export
`SURF_PRODUCTION_PROFILE` with its path. Set `workersDevOrigin` to `null` when
`workers_dev: false` is configured on your private Wrangler overlay; otherwise
`customOrigin` and `workersDevOrigin` must differ.

Both private input files are required:

| Profile key | Contents |
|---|---|
| `wranglerSourcePath` | The private Wrangler source from self-hosting, including the D1 `database_id` |
| `operatorEnvironmentPath` | `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `SURF_INGEST_TOKEN` (required whenever forecast generation runs, including first managed and `--force-full` releases), optional literal `SURF_MAPKIT_DOMAIN` + `SURF_MAPKIT_TOKEN`, and optional `OP_ACCOUNT` when using `op://` references |

Make the profile and its inputs private:

```bash
chmod 600 /Users/YOU/.local/state/surf/production-profile.json
chmod 600 /Users/YOU/.local/state/surf/config/wrangler.source.jsonc
chmod 600 /Users/YOU/.config/env/surf.env
```

### Optional 1Password secret references

Instead of storing plaintext server secrets in `surf.env`,
`CLOUDFLARE_API_TOKEN` and `SURF_INGEST_TOKEN` may use `op://vault/item/field`
references resolved in memory via `op run`. Account IDs and public
client-bundle MapKit settings (`CLOUDFLARE_ACCOUNT_ID`, `SURF_MAPKIT_DOMAIN`,
`SURF_MAPKIT_TOKEN`) must remain literal so private server credentials cannot
be referenced into the browser bundle. The `op://` substring
(case-insensitive) is reserved and cannot appear in plain token values.

```dotenv
CLOUDFLARE_ACCOUNT_ID=0123456789abcdef0123456789abcdef
CLOUDFLARE_API_TOKEN=op://Dev/surf/CLOUDFLARE_API_TOKEN
SURF_INGEST_TOKEN=op://Dev/surf/SURF_INGEST_TOKEN
SURF_MAPKIT_DOMAIN=surf.example.com
SURF_MAPKIT_TOKEN=<public-domain-scoped-mapkit-js-token>
```

When `op://` references are used, `release-prod.mjs` resolves them into child
process memory only (not written back to `operator.env`), strips ambient
`OP_SERVICE_ACCOUNT_TOKEN` and related `OP_*` auth variables before spawning
`op` or outer git subprocesses, and binds the prepared-release receipt to both
the verified file snapshot and resolved credential digest. If no value starts
with `op://`, `op` is never invoked. Finish any pending `--resume` recovery
before migrating an existing `operator.env` to `op://` pointers.

The first managed release adopts the live Worker and takes the
`conservative-full` lane.

## Preview

```bash
pnpm release:prod --plan
```

This fetches `origin/main`, runs `pnpm verify` in a detached checkout and prints
the lane and every planned mutation. It changes nothing in production.

## Release

```bash
pnpm release:prod
```

It prints the same preview and asks once before it changes anything. For
unattended use, pin the exact `origin/main` commit:

```bash
pnpm release:prod --yes --sha 0123456789abcdef0123456789abcdef01234567
```

`--force-full` selects the `conservative-full` lane. No option makes a release
less conservative.

A release that publishes a forecast can wait for the next safe point in the
hourly cron cycle. That wait is deliberate; removing it needs its own Queue and
D1 design.

Secret rotation and destructive migrations each need their own written plan. Do
not force them through `release:prod`.

## Recover a failed release

Read the local state first. This does not contact Cloudflare:

```bash
pnpm release:status
```

Find the release under `incomplete` and choose by its `state`, `resumeFrom` and
`failureCode`:

| Situation | Option |
|---|---|
| Interrupted or failed, and the same commit can still succeed | `--resume` |
| `needs-fix-forward`, and the repair is a new commit | `--fix-forward` |
| Failed from `planned` with no receipts | `--replace-pre-mutation` |
| `prepare_failed` from `verified`, or `upload_failed` from `prepared` with no uploaded version in Cloudflare | `--replace-before-upload` |
| `upload_failed` from `prepared`, and Cloudflare holds one inactive version tagged with the release ID | `--replace-inactive-upload` |

```bash
pnpm release:prod --resume RELEASE_ID
pnpm release:prod --fix-forward FAILED_RELEASE_ID
pnpm release:prod --replace-pre-mutation FAILED_RELEASE_ID
pnpm release:prod --replace-before-upload FAILED_RELEASE_ID
pnpm release:prod --replace-inactive-upload FAILED_RELEASE_ID
```

- `--resume` keeps the failed commit. Every other option needs the repair merged
  to `origin/main` first.
- Run a `--replace-*` option with `--plan` first. `--plan` does not work with
  `--resume` or `--fix-forward`.
- If a recovery is interrupted, run the same command again. Once the successor
  exists, the error names the release ID to `--resume`.
- An uploaded inactive version gets no traffic. Recovery neither activates nor
  deletes it.

## After activation, fix forward

There is no automatic rollback once the new Worker is active, because a Queue or
schema boundary may already be crossed. Before any manual rollback, follow
[Runtime operations](runtime-operations.md).

A release that changes migrations or the seed backs up D1 first. Its rollback
unit is both parts together: the Time Travel bookmark and the SQL export. Other
releases create no D1 backup.

## State files

Paths are relative to the profile's `stateDirectory` unless noted.

| Path | Contents |
|---|---|
| `journals/RELEASE_ID.json` | Current journal, including `receipts.d1Bookmark` |
| `journals/RELEASE_ID.revisions/` | Every journal revision, one file each |
| `pointers/active.json` | The release Cloudflare serves at 100% |
| `pointers/last-complete.json` | The last release that passed live verification |
| `attempts/RELEASE_ID/` | Pinned `wrangler.jsonc` and upload and backup receipts |
| `release.lock`, `stale-locks/` | The running release's lock, and locks left by dead runs |
| `<serviceRoot>/rollbacks/RELEASE_ID/surf-before.sql` | Full D1 export taken before the change |
| `<releasesDirectory>/GIT_SHA/` | The immutable checkout for that commit |

`attempts/` and `rollbacks/` hold production configuration and data. Keep them
private.

To run `pnpm wrangler -- ...` against a released instance, work from that
release's checkout. Set `SURF_WRANGLER_CONFIG` to its
`attempts/RELEASE_ID/wrangler.jsonc` and `SURF_WRANGLER_CONFIG_SHA256` to the
journal's `receipts.wranglerConfigSha256`.
