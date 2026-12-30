# Production releases

`pnpm release:prod` is the only supported way to change an established
instance. For a new instance, start with [Self-hosting](self-hosting.md).

## One-time profile

Copy [`production-profile.example.json`](production-profile.example.json) to
`/Users/YOU/Services/surf/production-profile.json` and replace every
placeholder with a canonical absolute path. For any other location, export
`SURF_PRODUCTION_PROFILE` with its path. Set `workersDevOrigin` to `null` when
`workers_dev: false` is configured on your private Wrangler overlay; otherwise
`customOrigin` and `workersDevOrigin` must differ.

Both private input files are required:

| Profile key | Contents |
|---|---|
| `wranglerSourcePath` | The private Wrangler source from self-hosting, including the D1 `database_id` |
| `operatorEnvironmentPath` | `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and `SURF_INGEST_TOKEN` only |

Make the profile and its inputs private:

```bash
chmod 600 /Users/YOU/Services/surf/production-profile.json
chmod 600 /Users/YOU/Services/surf/config/wrangler.source.jsonc
chmod 600 /Users/YOU/Services/surf/secrets/operator.env
```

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
