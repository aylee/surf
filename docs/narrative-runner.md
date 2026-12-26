# Local narrative runner

The narrative runner pulls Analysis jobs from a Cloudflare Queue, calls a local
oMLX model server, and posts the result to the Worker. It is off by default
(`NARRATIVE_ENABLED=false`) and is kept only for rollback. Forecasts do not
depend on it.

- Problem now: [Stop and roll back](#stop-and-roll-back) or
  [Recover](#recover).
- First install: [Install](#install), then [Run and check](#run-and-check).

Commands that touch Cloudflare need explicit operator authorization. Before the
first one, record:

- the D1 Time Travel bookmark from `pnpm wrangler -- d1 time-travel info DB`;
- the exact Queue names of this instance;
- the rollback command.

The examples use the reference instance `surf`. A renamed instance uses
`<instance>-narrative`, `<instance>-narrative-dlq` and
`<instance>-narrative-fallback`.

## Keep the tokens safe

- Keep the Worker-secret file and the runner environment file outside every
  checkout, mode `0600`, not symlinks. Start from
  `apps/web/.worker-secrets.example` and `apps/narrative-runner/.env.example`,
  and reference both from the
  [production profile](production-releases.md#one-time-profile).
- Generate one random result token in a password manager. Paste it into
  `NARRATIVE_RESULT_TOKEN` in the Worker file and `SURF_NARRATIVE_RESULT_TOKEN`
  in the runner file. Do not put it in a command argument, stdout, a clipboard
  log or shell history.
- Give each callback origin its own token, and map a token only to an HTTPS
  endpoint you control. A shared token lets one origin act on another.
- If you use `apps/narrative-runner/.env`, run `chmod 600` on it before you put a
  credential in it. Production credentials stay in the external file.
- The Cloudflare API token needs Queues Read and Write, because pull, ACK and
  retry all change leases. It belongs only in `NARRATIVE_RUNNER_CF_API_TOKEN`.
- Never put a token in the target map, a plist, an issue, a test fixture or a
  job payload.
- Every credential change needs a new environment file and a new activation. See
  [Switch release or credentials](#switch-release-or-credentials). Editing the
  file in place never updates a running service.

## Install

Keep `NARRATIVE_ENABLED=false` until step 6.

### 1. Queues

`pnpm setup:cloudflare` creates missing Queues. `pnpm release:prod` does so only
when its preview lists Queue changes; preview with `--plan --force-full` if a
Queue is absent. Only if you use neither, list first and create only the names
that are absent:

```bash
pnpm wrangler -- queues list
# Run each create only when that exact name is absent.
pnpm wrangler -- queues create surf-narrative
pnpm wrangler -- queues create surf-narrative-dlq
pnpm wrangler -- queues create surf-narrative-fallback
```

### 2. HTTP pull consumer

Wrangler config cannot declare an HTTP pull consumer, so register it by hand:

```bash
pnpm wrangler -- queues consumer http add surf-narrative \
  --batch-size 1 \
  --message-retries 0 \
  --dead-letter-queue surf-narrative-dlq \
  --retry-delay-secs 30 \
  --visibility-timeout-secs 900
pnpm wrangler -- queues info surf-narrative
pnpm wrangler -- queues consumer http list surf-narrative --json
```

Expect exactly one consumer, `http_pull`, with those values, and no Worker
consumer. The runner refuses to pull from anything else.

Copy the `queue_id` of `surf-narrative` into `NARRATIVE_RUNNER_CF_QUEUE_ID`. Do
not use the display name or the ID of the ingest Queue or DLQ.

### 3. No old work

The runner accepts only `surf.analysis.v5` jobs. Require `active_v4_jobs=0`:

```bash
pnpm wrangler -- d1 execute DB --remote --command \
  "select count(*) as active_v4_jobs from narrative_jobs where result_target='surf.analysis.v4' and status in ('enqueueing','enqueue_failed','pending')"
```

Then use Cloudflare Queue metrics to prove that the primary, DLQ and fallback
Queues have zero available, delayed, leased and retrying messages. A consumer
list is not backlog evidence. If anything is nonzero, leave v5 disabled and let
the compatible predecessor drain it.

### 4. Model server

Run an [oMLX server](https://github.com/jundot/omlx) and set
`NARRATIVE_RUNNER_OMLX_MODEL` to an exact ID from its `GET /v1/models`. Choose
one owner for port 8000:

- **Managed:** Surf installs an `ai.alex.omlx-server` LaunchAgent. Its supervisor
  script restarts the model server, because launchd deferred `KeepAlive` and
  `StartInterval` restarts in a crash drill.
- **External:** the oMLX desktop app owns the server. Keep the same loopback
  endpoint, API authentication and model. Turn on launch at login and automatic
  server start. Quitting the app stops inference for every client.

For a first managed activation, stop the server once you have checked the model
ID. Activation waits for `127.0.0.1:8000` to be free. Leave an external server
running.

### 5. Render and activate

If a managed release already exists, compare its recorded runner activation with
the one you plan to install. An enabled release refuses a runner that differs
from its record, so plan that migration first.

`pnpm release:prod` handles later runner releases, but it needs an earlier
activation record. The first activation is manual. Run it from the Surf
checkout:

```bash
release_sha=REPLACE_WITH_EXACT_MERGED_40_CHARACTER_SHA
release_path="/Users/YOU/Services/surf/releases/${release_sha}"
activation_id="${release_sha}-r1"
launch_agents_path="/Users/YOU/Services/surf/launch-agents/${activation_id}"
runner_env_path="/Users/YOU/Services/surf/secrets/${activation_id}.env"
model_id="REPLACE_WITH_ACCEPTED_EXACT_OMLX_MODEL_ID"
model_artifact_path="$(realpath "/Users/YOU/.omlx/models/${model_id}")"

git worktree add --detach "$release_path" "$release_sha"
corepack pnpm --dir "$release_path" install --frozen-lockfile
install -d -m 0700 "$launch_agents_path"
```

Create `$runner_env_path`, mode `0600`, from the runner environment file. Set
`NARRATIVE_RUNNER_RELEASE_SHA` to `$release_sha`. Then build and render:

```bash
set -euo pipefail
test "$(stat -f '%Lp' "$runner_env_path")" = "600"
pnpm --dir "$release_path" --filter @surf/narrative-runner build

pnpm --dir "$release_path" --filter @surf/narrative-runner \
  launch-agents:render \
  --outputDir "$launch_agents_path" \
  --repositoryPath "$release_path" \
  --releaseSha "$release_sha" \
  --runnerEnvPath "$runner_env_path" \
  --launchAgentsDir "$HOME/Library/LaunchAgents" \
  --runnerExitTimeoutSeconds 930 \
  --runnerArtifactPath "$release_path/apps/narrative-runner/dist/narrative-runner.mjs" \
  --runnerArtifactManifestPath "$release_path/apps/narrative-runner/dist/narrative-runner.manifest.json" \
  --nodeBinPath "$(dirname "$(realpath "$(command -v node)")")" \
  --omlxPath "$(realpath "$(command -v omlx)")" \
  --omlxDataPath "/Users/YOU/.omlx" \
  --modelArtifactPath "$model_artifact_path" \
  --logDir "/Users/YOU/Services/surf/logs"
plutil -lint "$launch_agents_path/ai.alex.narrative-runner.plist"
plutil -lint "$launch_agents_path/ai.alex.omlx-server.plist"
```

For an external server, replace the `--omlxPath` line with
`--omlxLifecycle external` and skip the second `plutil`. Keep `--omlxDataPath`.

Activate. The controller installs the plists, starts oMLX, then the runner, and
waits for both to be healthy:

```bash
record="$launch_agents_path/activation-record.json"
pnpm --dir "$release_path" --filter @surf/narrative-runner \
  launch-agents:activate --record "$record"
```

To install the plists without starting anything, use
`launch-agents:install "$record"` and then
`launch-agents:verify-installed "$record"`. Plists must live in
`~/Library/LaunchAgents`, because jobs loaded from other paths do not survive
every login.

Configure log rotation outside the repository.

### 6. Enable

Only when the Queues, consumer, `NARRATIVE_RESULT_TOKEN`, `GEMINI_API_KEY`,
target map, healthy runner and rollback checkpoint all exist: set `vars.NARRATIVE_ENABLED` to `"true"` in the
private Wrangler source and run `pnpm release:prod`.

The rollout is proven only by one fresh authorized ingest, a job the runner
consumes, and the matching published revision in the API and the ledger.

## Run and check

```bash
release_path="/Users/YOU/Services/surf/releases/REPLACE_WITH_ACTIVE_SHA"
record="/Users/YOU/Services/surf/launch-agents/REPLACE/activation-record.json"
guard="$release_path/apps/narrative-runner/scripts/run-verified-runner.mjs"
node "$guard" --record "$record" --command check
node "$guard" --record "$record" --command status
node "$guard" --record "$record" --command once
```

- `check` is read-only. It proves the settings, the model and the Queue
  consumer. Run it first.
- `status` adds the heartbeat. It exits 0 only when `healthy` is true.
- `once` pulls one real batch and can ACK or retry it. Run it only when you mean
  to consume work.

If the guard prints only `runner activation verification failed`, run
`pnpm --dir "$release_path" --filter @surf/narrative-runner launch-agents:verify "$record"`
for the reason.

Raise `NARRATIVE_RUNNER_CONCURRENCY` above 1 only after comparing job arrival
rate, model latency, expired jobs and Queue depth. A healthy host should rarely
lose a job to the paid Gemini fallback, which covers a partial host outage and
not every spot and date.

## Stop and roll back

Follow the order. The flag stops new jobs only: a running runner can still pull,
and its callback can still publish.

1. Set `vars.NARRATIVE_ENABLED` to `"false"` in the private Wrangler source and
   run `pnpm release:prod`.
2. Unload the runner and prove it stopped. Do not use a bare `kill`, because
   launchd can restart the job.

   ```bash
   set -euo pipefail
   domain="gui/${UID}"
   runner_label="ai.alex.narrative-runner"
   wait_label_unloaded() {
     local label="$1" max_seconds="$2" attempt
     for ((attempt = 0; attempt < max_seconds; attempt += 1)); do
       if ! launchctl print "$domain/$label" >/dev/null 2>&1; then
         return 0
       fi
       sleep 1
     done
     echo "$label did not unload inside ${max_seconds}s" >&2
     return 1
   }

   if launchctl print "$domain/$runner_label" >/dev/null 2>&1; then
     launchctl bootout "$domain/$runner_label"
   fi
   # bootout is asynchronous. 960 seconds covers the 930-second ExitTimeOut.
   wait_label_unloaded "$runner_label" 960

   status_json="$(mktemp)"
   release_path="/Users/YOU/Services/surf/releases/REPLACE_WITH_ACTIVE_SHA"
   record="/Users/YOU/Services/surf/launch-agents/REPLACE/activation-record.json"
   if node "$release_path/apps/narrative-runner/scripts/run-verified-runner.mjs" \
     --record "$record" --command status \
     > "$status_json"; then
     echo "runner unexpectedly still healthy" >&2
     exit 1
   fi
   jq -e '.heartbeat.state == "stopped" and (.pidAlive | not) and (.healthy | not)' \
     "$status_json"
   ```

   Expect `true`. Stop here if the label, heartbeat or PID proof fails.
3. Record Cloudflare Queue metrics, remove the consumer, then record them again:

   ```bash
   pnpm wrangler -- queues consumer http remove surf-narrative
   ```

   The primary Queue may keep available messages. It must show no HTTP consumer
   and no leased or retrying message. Record the primary and DLQ counts from
   metrics. Do not pull either Queue to inspect it.
4. Keep the disabled current Worker live for at least 32 minutes, the longest wait
   with the default 600-second `NARRATIVE_FALLBACK_DELAY_SECONDS`. Then require
   Queue metrics to show `surf-narrative-fallback` with zero available, delayed,
   leased and retrying messages. Only then activate an older Worker that does not
   understand the fallback payload.
5. Revoke the result and Queue credentials only after steps 2 to 4 are proven.

Never delete a Queue, the DLQ or D1 rows as a rollback. Leave migration 0005 in
place.

If Queue or model cost is the problem, steps 1 to 3 are enough.

## Switch release or credentials

Record the current and prior release paths, activation directories, environment
files, model directories and activation records first. Keep each set together as
one rollback unit, and keep model-cache cleanup away from its model directory.

Repeat [step 5](#5-render-and-activate) with a new `activation_id`, such as
`-r2`, and a new environment file. Reuse the release worktree if the SHA is the
same. Then pass the loaded activation as the prior record:

```bash
pnpm --dir "$release_path" --filter @surf/narrative-runner \
  launch-agents:activate \
  --record "$record" \
  --prior-record "$prior_activation_record"
```

Roll back by running the same controller from the prior release:

```bash
pnpm --dir "$prior_release_path" --filter @surf/narrative-runner \
  launch-agents:rollback \
  --record "$prior_activation_record" \
  --prior-record "$current_activation_record"
```

Never edit an activation directory or run two services with the same label.

### Change who owns the model server

- **Managed to external:** render a new activation with
  `--omlxLifecycle external` and activate it with the prior record. The
  controller drains the runner and stops the managed server. Start the desktop
  server when port 8000 is free. The controller waits up to 120 seconds for it.
  If activation fails, rerun the same command. Do not erase transition files or
  start a second server.
- **External to managed:** stop the desktop server first, then activate. The
  controller refuses an occupied port before it drains the runner.

After either change, or a desktop update, require a healthy `status` and run the
synthetic inference check of every other client of the server. Only then
uninstall the old runtime, because that removes the immediate way back. Keep
model weights, settings and caches.

## Recover

- **`backing_off`** clears by itself.
- **`halted`** does not. Read `heartbeat.lastErrorCode` from `status` and fix the
  named credential, URL, Queue consumer or callback contract. If the fix changes
  the environment file, [switch activation](#switch-release-or-credentials).
  Otherwise stop the runner with step 2 of
  [Stop and roll back](#stop-and-roll-back), then run `launch-agents:activate`
  again with the same `--record`.
- **First activation installed the plists but did not become healthy:** rerun it
  with the target as both records. It resumes and starts only what is not loaded.
  Do not boot out services or overwrite files by hand.

  ```bash
  pnpm --dir "$release_path" --filter @surf/narrative-runner \
    launch-agents:activate --record "$record" --prior-record "$record"
  ```

- **Messages in the DLQ:** leave them. The Worker reissues work from the D1
  ledger.

## Move to another Mac

1. Leave the current runner on. Prepare a detached release worktree at the exact
   merged SHA on the new Mac, with matching Node and pnpm versions.
2. Install oMLX there and copy the model with the model server's own mechanism.
3. Create a new mode-`0600` environment file with a distinct
   `NARRATIVE_RUNNER_ID`. Move tokens through the password manager.
4. Start the model server there, then run the package script `config:check`. It
   reads `apps/narrative-runner/.env`, needs `NARRATIVE_EXPECTED_RELEASE_SHA`
   exported, and fails if the model server is down. It does not pull or settle a
   message. Stop a managed server again before step 6, which needs port 8000 free.
5. Stop the old runner with step 2 of
   [Stop and roll back](#stop-and-roll-back). Unacknowledged leases remain
   recoverable.
6. Activate on the new Mac, require a healthy `status`, and watch one Queue and
   result cycle.
7. Keep the old release, environment file and plists for the rollback window. To
   go back, stop the new runner and reactivate the old one.

## Limits

- [Runtime operations](runtime-operations.md) has the Queue and storage limits
  that stop new narrative jobs. Check them before you add retries, poll faster or
  add a region or domain.
- Another domain needs its own Queue, runner process, environment file, status
  file and D1 capacity plan, because one persistent callback failure halts all
  intake. Separate Queues still share the account allowance.

## Choose a model

The bakeoff scores local models against the production validator. It publishes
nothing. Copy the example, fill in exact IDs from `/v1/models`, and put its token
variable in `apps/narrative-runner/.env`:

```bash
cp apps/narrative-runner/bakeoff.example.json \
  apps/narrative-runner/bakeoff.local.json
chmod 600 apps/narrative-runner/bakeoff.local.json
pnpm analysis:bakeoff -- plan \
  --config apps/narrative-runner/bakeoff.local.json
pnpm analysis:bakeoff -- run \
  --config apps/narrative-runner/bakeoff.local.json \
  --runner-isolation stopped \
  --max-calls REPLACE_WITH_totalCallsUpperBound_FROM_PLAN
```

- Use `stopped` only after step 2 of [Stop and roll back](#stop-and-roll-back).
  Use `dedicated-endpoint` only when no bakeoff endpoint serves production. A
  shared server can expire a leased job and spend Gemini quota.
- Accept a model only with at least 98% first-pass valid output, no loss of
  factual fidelity, mean actionability and naturalness of at least 4 out of 5,
  90% agreement after swapping order, and an owner review of samples.
- Prefer two judges from other model families. First test each on fixed swapped
  pairs that include identical reports, and count its failed calls.
- If no judge passes, use `generator_only` with owner review, and do not call the
  result a quality win.
- Compare runs only when facts, versions, models, seeds and thinking setting
  match. Start a new run after an interruption.

To change the prompt or output contract, deploy Worker and runner support first,
generate the current spots and dates, then switch reads. To undo it, disable
production or restore the previous contract constants.
