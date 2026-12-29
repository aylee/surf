-- Match the guarded expressions in pruneRetainedData exactly. Malformed
-- manifests must remain writable, including during a Worker rollback.
create index if not exists source_runs_manifest_expiry_idx
  on source_runs (json_extract(
    case when json_valid(artifact_manifest_json) then artifact_manifest_json else '{}' end,
    '$.metadataExpiresAt'
  ))
  where json_extract(
    case when json_valid(artifact_manifest_json) then artifact_manifest_json else '{}' end,
    '$.schemaVersion'
  ) = 2;

-- Only legacy runs have an R2 manifest pointer. The provider allowlist and
-- the later of the two timestamps still determine which pointers can expire.
create index if not exists source_runs_legacy_raw_key_idx
  on source_runs (raw_r2_key) where raw_r2_key is not null;
