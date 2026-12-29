-- One Pacific day of raw inputs, projected from the active hourly document.
-- This table can be empty during rollout. Current ages and independent NWS
-- alert checks are always computed on read.
create table if not exists coast_days (
  spot_id text not null,
  local_date text not null,
  interval text not null default '1h' check (interval = '1h'),
  generation_id text not null,
  generated_at text not null,
  schema_version integer not null,
  document_spot_id text,
  document_generated_at text,
  document_interval text,
  window_type text,
  samples text not null,
  hazards text,
  alert_check text,
  sun_phases text,
  tide_events text not null,
  local_tide_events text not null,
  primary key (spot_id, local_date),
  foreign key (spot_id, interval) references forecast_read_models (spot_id, interval)
    on delete cascade
);

-- Keep the exact projected input for each active hourly model only. SQLite
-- checks equality on write and removes an edited model from this small index,
-- even if an older writer keeps the same generation ID and issue timestamp.
-- A deployment with no projections or a rollback can keep using the old rows.
alter table forecast_read_models add column coast_input text;

create index if not exists current_coast_inputs
  on forecast_read_models (spot_id, interval, generation_id, generated_at, schema_version)
  where coast_input = forecast_json;
