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

-- Also protects against an older Worker replacing a forecast during rollback,
-- or a correction to the document that preserves its generation metadata.
create trigger if not exists invalidate_coast_days
after update on forecast_read_models
when old.interval = '1h'
begin
  delete from coast_days where spot_id = old.spot_id;
end;
