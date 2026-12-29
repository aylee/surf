import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import {
  getOperationalObservedWaveSources,
  NORCAL_SPOTS
} from "@surf/forecast-core";
import { NORCAL_SEED_CONFIG } from "../src/norcal-seed-config";
import { generateNorcalSeedSql, validateNorcalSeedConfig } from "../src/norcal-seed";

const migrationSql = readFileSync(new URL("../migrations/0000_initial.sql", import.meta.url), "utf8");
const historyMigrationSql = readFileSync(
  new URL("../migrations/0001_forecast_history.sql", import.meta.url),
  "utf8"
);
const trustWorkbenchMigrationSql = readFileSync(
  new URL("../migrations/0002_trust_workbench.sql", import.meta.url),
  "utf8"
);
const readModelMigrationSql = readFileSync(
  new URL("../migrations/0003_forecast_read_models.sql", import.meta.url),
  "utf8"
);
const narrativeMigrationSql = readFileSync(
  new URL("../migrations/0004_narrative_jobs.sql", import.meta.url),
  "utf8"
);
const narrativeFallbackMigrationSql = readFileSync(
  new URL("../migrations/0005_narrative_fallback.sql", import.meta.url),
  "utf8"
);
const sharedRawMigrationSql = readFileSync(
  new URL("../migrations/0006_shared_raw_artifacts.sql", import.meta.url), "utf8"
);
const seedSql = readFileSync(new URL("../seeds/0000_v1_norcal.sql", import.meta.url), "utf8");

const migrationsUrl = new URL("../migrations/", import.meta.url);
const migrationFiles = readdirSync(migrationsUrl).filter((file) => file.endsWith(".sql")).sort();

// SQL migrations are the schema authority and are append-only: live databases
// have already run these exact bytes. Add a new file and its hash; never edit
// an old one. `shasum -a 256 packages/db/migrations/<file>` prints the hash.
//
// 0000 also creates spot_source_map, tide_observations,
// spot_scores, session_feedback, backtest_runs, backtest_metrics and
// forecast_reports. Nothing reads or writes them; they are not a contract.
const appliedMigrationHashes: Record<string, string> = {
  "0000_initial.sql": "f020c33694ac21a922820ed50b50588f6dfe6f2afca842ed53c091239860c482",
  "0001_forecast_history.sql": "4648120b46a8991a8b734a7546501461a16b2db37654eeeca629e471725293eb",
  "0002_trust_workbench.sql": "eb5b67858eba74687d29abf032d07b1e97beaa53bba4bc7f5126ae6fc4c0a04f",
  "0003_forecast_read_models.sql": "42a44afee196e04afb54c7b8a2b0080782b2846e410cf099e0560ca73bc410a7",
  "0004_narrative_jobs.sql": "ab61997d429abe59112a666fd47e3b994dc972a2c9bd23fa5461af57a71f298d",
  "0005_narrative_fallback.sql": "d379f82388ccf673bdda2e496481c4bfb75da3b4bfcedb132b2dd6a5d6a629a0",
  "0006_shared_raw_artifacts.sql": "bcc47e0eb5f2173770506a00cd6698ab5861e5c72b9430b22438cf6064618eb3",
  "0007_ocean_grids.sql": "fd0c8ffd609c96f0b8447a1f2f988c73a87c18f6829354852c34abd5f97788ed",
  "0008_coast_days.sql": "6539d637318e986c48944a8b3300a1875d71268754c9f455ff52e17879d5a525",
  "0009_manifest_expiry.sql": "185488a6fc595b6d5f1c150240808611d357822a69499673e1c34890878abca6",
  "0010_coast_projection_guard.sql": "72823c7adb43913b7e0678d91b31c11ab1a430f11448b6484f9285a47d4a1cbe",
  "0011_swell_outlooks.sql": "2df832579b68778bcb3d494fd08a747f6f5812846d634df6570cecd4da1f6746"
};

const allMigrationSql = migrationFiles
  .map((file) => readFileSync(new URL(file, migrationsUrl), "utf8"))
  .join("\n");

function tableBody(tableName: string): string {
  const match = allMigrationSql.match(
    new RegExp(`create table if not exists ${tableName}\\s*\\(([\\s\\S]*?)\\n\\);`, "i")
  );
  if (!match?.[1]) {
    throw new Error(`Missing table ${tableName}`);
  }
  return match[1].replace(/\s+/g, " ").toLowerCase();
}

describe("D1 migration", () => {
  const requiredTables = {
    spots: ["id text primary key", "region text not null", "config_json text not null"],
    sources: ["type text not null", "format text not null", "parser_runtime text not null", "attribution text not null"],
    source_runs: ["run_key text not null", "source_id text not null", "status text not null", "raw_r2_key text", "artifact_manifest_json text"],
    source_artifacts: ["source_run_id text not null", "r2_key text not null", "checksum_sha256 text"],
    wave_forecasts: ["source_run_id text", "model_cycle_at text not null", "forecast_at text not null", "lead_hour integer not null", "nearshore_height_m real"],
    tide_forecasts: ["station_id text not null", "forecast_at text not null", "tide_ft_mllw real not null", "tide_trend text"],
    wind_forecasts: ["forecast_at text not null", "wind_speed_ms real", "wind_direction_deg integer", "gust_ms real"],
    coast_days: ["spot_id text not null", "local_date text not null", "generation_id text not null", "samples text not null"],
    swell_outlooks: ["station_id text primary key", "issued_at text not null", "fetched_at text not null", "samples_json text not null"],
    ocean_grids: ["layer text primary key", "fetched_at text not null", "grid_json text not null"],
    wind_observations: ["observed_at text not null", "wind_speed_ms real", "wind_direction_deg integer", "gust_ms real"],
    wave_observations: ["observed_at text not null", "wave_height_m real", "peak_period_s real", "water_temp_c real"],
    hazard_events: ["event_id text not null", "headline text not null", "severity text", "starts_at text"],
    wind_forecast_issues: [
      "source_run_id text not null",
      "issue_key text not null",
      "issued_at text not null",
      "forecast_at text not null",
      "lead_hours real"
    ],
    forecast_snapshots: [
      "issue_id text not null",
      "captured_at text not null",
      "issued_at text not null",
      "valid_at text not null",
      "lead_hours real not null",
      "surface_condition text not null",
      "displayed_height_label text not null",
      "source_run_ids_json text not null",
      "raw_facts_json text not null",
      "spot_config_hash text not null",
      "forecast_engine_version text not null"
    ],
    forecast_configs: [
      "config_hash text not null",
      "config_json text not null",
      "created_at text not null"
    ],
    forecast_issues: [
      "issue_id text not null",
      "captured_at text not null",
      "issued_at text not null",
      "source_issue_fingerprint text not null",
      "spot_config_hash text not null",
      "issue_context_json text not null",
      "expected_window_count integer not null"
    ],
    tide_events: [
      "station_id text not null",
      "event_at text not null",
      "tide_ft_mllw real not null",
      "event_type text not null"
    ],
    forecast_brief_revisions: [
      "local_date text not null",
      "revision integer not null",
      "input_fingerprint text not null",
      "material_fingerprint text not null",
      "status text not null",
      "brief_json text not null",
      "fact_refs_json text not null",
      "validation_json text not null"
    ],
    forecast_read_models: [
      "interval text not null",
      "generation_id text not null",
      "source_issue_fingerprint text not null",
      "schema_version integer not null",
      "forecast_json text not null",
      "materialized_at text not null"
    ],
    forecast_fact_bundles: [
      "local_date text not null",
      "generation_id text not null",
      "input_fingerprint text not null",
      "material_fingerprint text not null",
      "schema_version integer not null",
      "fact_bundle_json text not null"
    ],
    narrative_jobs: [
      "job_id text primary key",
      "domain text not null",
      "entity_id text not null",
      "generation_fingerprint text not null unique",
      "deadline_at text not null",
      "job_json text not null",
      "validation_snapshot_json text not null"
    ],
    narrative_revisions: [
      "revision_id text primary key",
      "job_id text not null unique",
      "revision_fingerprint text not null unique",
      "model_id text not null",
      "report_json text not null",
      "validation_json text not null"
    ],
    narrative_fallback_attempts: [
      "attempt_id text primary key",
      "job_id text not null",
      "submission_id text not null",
      "provider_id text not null",
      "model_id text not null",
      "inference_route text not null",
      "state text not null",
      "claimed_at text not null"
    ]
  };

  it("pins every migration byte-for-byte, so a shipped file cannot change", () => {
    expect(
      Object.fromEntries(
        migrationFiles.map((file) => [
          file,
          createHash("sha256").update(readFileSync(new URL(file, migrationsUrl))).digest("hex")
        ])
      )
    ).toEqual(appliedMigrationHashes);
  });

  it("numbers migrations so Wrangler applies them in this order", () => {
    // Wrangler sorts by number and the release tool by name. Four digits and no gaps keep both the same.
    expect(migrationFiles.map((file) => /^(\d{4})_[a-z0-9_]+\.sql$/.exec(file)?.[1])).toEqual(
      migrationFiles.map((_, index) => String(index).padStart(4, "0"))
    );
  });

  it("allows shared raw keys without rewriting evidence rows or weakening capture identity", () => {
    expect(sharedRawMigrationSql).not.toMatch(/drop (table|index)|delete from|alter table/i);
    expect(sharedRawMigrationSql).toContain("id text primary key");
    expect(sharedRawMigrationSql).toContain("create table if not exists raw_artifact_captures");
    expect(sharedRawMigrationSql).toContain("on raw_artifact_captures (r2_key)");
    expect(sharedRawMigrationSql).toContain("on raw_artifact_captures (metadata_expires_at)");
  });

  it("creates the normalized v1 operational tables with required columns", () => {
    for (const [tableName, columns] of Object.entries(requiredTables)) {
      const body = tableBody(tableName);
      for (const column of columns) {
        expect(body, `${tableName}.${column}`).toContain(column);
      }
    }
  });

  it("keeps idempotency and read-path indexes for source runs and core forecast rows", () => {
    const normalizedSql = allMigrationSql.replace(/\s+/g, " ").toLowerCase();

    expect(normalizedSql).toContain("create unique index if not exists source_runs_run_key_idx on source_runs (run_key)");
    expect(normalizedSql).toContain("create index if not exists wave_forecasts_spot_forecast_at_idx on wave_forecasts (spot_id, forecast_at)");
    expect(normalizedSql).toContain("create index if not exists tide_forecasts_spot_forecast_at_idx on tide_forecasts (spot_id, forecast_at)");
    expect(normalizedSql).toContain("create index if not exists wind_forecasts_spot_forecast_at_idx on wind_forecasts (spot_id, forecast_at)");
    expect(normalizedSql).toContain("create index if not exists wind_forecast_issues_spot_forecast_at_idx on wind_forecast_issues (spot_id, forecast_at)");
    expect(normalizedSql).toContain("create index if not exists forecast_snapshots_spot_valid_at_idx on forecast_snapshots (spot_id, valid_at)");
    expect(normalizedSql).toContain("create index if not exists forecast_snapshots_captured_at_idx on forecast_snapshots (captured_at)");
    expect(normalizedSql).toContain("create index if not exists wind_forecast_issues_captured_at_idx on wind_forecast_issues (captured_at)");
    expect(normalizedSql).toContain("create index if not exists source_runs_started_at_idx on source_runs (started_at)");
    expect(normalizedSql).toContain("create index if not exists source_artifacts_created_at_idx on source_artifacts (created_at)");
    expect(normalizedSql).toContain("create index if not exists wave_forecasts_forecast_at_idx on wave_forecasts (forecast_at)");
    expect(normalizedSql).toContain("create index if not exists tide_forecasts_forecast_at_idx on tide_forecasts (forecast_at)");
    expect(normalizedSql).toContain("create index if not exists wind_forecasts_forecast_at_idx on wind_forecasts (forecast_at)");
    expect(normalizedSql).toContain("create index if not exists wave_observations_observed_at_idx on wave_observations (observed_at)");
    expect(normalizedSql).toContain("create index if not exists hazard_events_updated_at_idx on hazard_events (updated_at)");
    expect(normalizedSql).toContain("create index if not exists tide_events_spot_event_at_idx on tide_events (spot_id, event_at)");
    expect(normalizedSql).toContain("create unique index if not exists forecast_brief_revisions_input_idx on forecast_brief_revisions (spot_id, local_date, input_fingerprint)");
    expect(normalizedSql).toContain("create index if not exists forecast_brief_revisions_latest_idx on forecast_brief_revisions (spot_id, local_date, revision desc)");
    expect(normalizedSql).toContain("create index if not exists forecast_read_models_materialized_at_idx on forecast_read_models (materialized_at)");
    expect(normalizedSql).toContain("create index if not exists forecast_fact_bundles_generation_idx on forecast_fact_bundles (spot_id, generation_id, local_date)");
  });

  it("adds forecast history without altering or dropping the live read-model tables", () => {
    const normalizedHistory = historyMigrationSql.replace(/\s+/g, " ").toLowerCase();

    expect(normalizedHistory).not.toContain("alter table");
    expect(normalizedHistory).not.toContain("drop table");
    expect(normalizedHistory).toContain(
      "primary key (spot_id, source_id, issue_key, forecast_at)"
    );
    expect(normalizedHistory).toContain("primary key (spot_id, issue_id, valid_at)");
    expect(normalizedHistory).toContain("primary key (spot_id, config_hash)");
    expect(normalizedHistory).toContain("primary key (spot_id, issue_id)");
    expect(normalizedHistory).toContain(
      "foreign key (spot_id, spot_config_hash) references forecast_configs(spot_id, config_hash)"
    );
  });

  it("adds the trust workbench tables without destructive statements", () => {
    const normalizedTrust = trustWorkbenchMigrationSql.replace(/\s+/g, " ").toLowerCase();

    expect(normalizedTrust).not.toContain("alter table");
    expect(normalizedTrust).not.toContain("drop table");
    expect(normalizedTrust).toContain("primary key (spot_id, station_id, event_at)");
    expect(normalizedTrust).toContain("primary key (spot_id, local_date, revision)");
    expect(normalizedTrust).toContain("status text not null check (status in ('validated'))");
  });

  it("adds request-time read models without altering operational or history tables", () => {
    const normalizedReadModel = readModelMigrationSql.replace(/\s+/g, " ").toLowerCase();

    expect(normalizedReadModel).not.toContain("alter table");
    expect(normalizedReadModel).not.toContain("drop table");
    expect(normalizedReadModel).toContain("primary key (spot_id, interval)");
    expect(normalizedReadModel).toContain("primary key (spot_id, local_date)");
    expect(normalizedReadModel).toContain("check (interval in ('1h', '3h'))");
  });

  it("adds the narrative ledger and revision history without altering v2 storage", () => {
    const normalizedNarrative = narrativeMigrationSql.replace(/\s+/g, " ").toLowerCase();

    expect(normalizedNarrative).not.toContain("alter table");
    expect(normalizedNarrative).not.toContain("drop table");
    expect(normalizedNarrative).not.toContain("forecast_brief_revisions");
    expect(normalizedNarrative).toContain("generation_fingerprint text not null unique");
    expect(normalizedNarrative).toContain("job_id text not null unique");
    expect(normalizedNarrative).toContain("foreign key (job_id) references narrative_jobs(job_id)");
    expect(normalizedNarrative).toContain(
      "narrative_jobs_retention_idx on narrative_jobs (updated_at, local_date, status, deadline_at)"
    );
    expect(normalizedNarrative).toContain(
      "narrative_revisions_retention_idx on narrative_revisions (published_at, local_date)"
    );
  });

  it("adds a bounded fallback ledger and revision provenance without destructive rewrites", () => {
    const normalizedFallback = narrativeFallbackMigrationSql
      .replace(/\s+/g, " ")
      .toLowerCase();

    expect(normalizedFallback).not.toContain("drop table");
    expect(normalizedFallback).toContain(
      "alter table narrative_revisions add column provider_id text not null default 'legacy'"
    );
    expect(normalizedFallback).toContain(
      "alter table narrative_revisions add column inference_route text not null default 'legacy'"
    );
    expect(normalizedFallback).toContain("unique (job_id, submission_id)");
    expect(normalizedFallback).toContain("inference_route = 'fallback'");
    expect(normalizedFallback).toContain("provider_id = 'google-ai'");
    expect(normalizedFallback).toContain("'fallback_failed'");
    expect(normalizedFallback).toContain(
      "narrative_fallback_attempts_claimed_idx on narrative_fallback_attempts (claimed_at)"
    );
    expect(normalizedFallback).toContain(
      "narrative_fallback_attempts_replay_idx on narrative_fallback_attempts (state, updated_at)"
    );
  });
});

describe("NorCal reference seed SQL", () => {
  it("is generated deterministically from the validated reference config", () => {
    expect(() => validateNorcalSeedConfig()).not.toThrow();
    expect(seedSql).toBe(generateNorcalSeedSql());
  });

  it("seeds every configured spot and public source record", () => {
    for (const spotId of NORCAL_SPOTS.map((spot) => spot.id)) {
      expect(seedSql).toContain(`'${spotId}'`);
    }

    for (const sourceId of NORCAL_SEED_CONFIG.sources.map((source) => source.id)) {
      expect(seedSql).toContain(`'${sourceId}'`);
    }
  });

  it("keeps generated spot aliases synchronized with the shared catalog", () => {
    for (const spot of NORCAL_SPOTS) {
      const escapedAliasJson = `"aliases":${JSON.stringify(spot.aliases)}`.replaceAll("'", "''");
      expect(seedSql).toContain(escapedAliasJson);
    }
  });

  it("uses upserts for spots and sources", () => {
    const normalizedSeed = seedSql.replace(/\s+/g, " ").toLowerCase();

    expect(normalizedSeed.match(/on conflict\(id\) do update set/g)).toHaveLength(2);
  });

  it("derives adapter station metadata and retires superseded generated sources", () => {
    const operationalNdbcStationIds = [
      ...new Set(
        NORCAL_SPOTS.flatMap((spot) =>
          getOperationalObservedWaveSources(spot).map((source) => source.stationId)
        )
      )
    ];
    const runtimeTideStationIds = [
      ...new Set(NORCAL_SPOTS.map((spot) => spot.sourceMap.coopsTide.stationId))
    ];
    expect(seedSql).toContain(`"stations":${JSON.stringify(operationalNdbcStationIds)}`);
    expect(seedSql).toContain(`"stations":${JSON.stringify(runtimeTideStationIds)}`);
    expect(seedSql).toContain(
      "update sources set active = 0\nwhere id in ('noaa-gfswave-norcal', 'cdip-mop-norcal-unmapped', 'nws-grid-norcal', 'nws-alerts-norcal');"
    );
  });
});
