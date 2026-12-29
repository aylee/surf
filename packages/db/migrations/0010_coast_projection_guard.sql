-- Seven-date hourly documents can exceed half a D1 row. Stop duplicating
-- the document in coast_input. The trigger evicts derived days even when
-- a correction leaves generation metadata and the projection marker alone.
create trigger if not exists invalidate_coast_days_on_forecast_change
after update of forecast_json on forecast_read_models
when old.interval = '1h' and old.forecast_json is not new.forecast_json
begin
  delete from coast_days where spot_id = old.spot_id;
end;

-- Version 1 readers keep their original partial index and read the complete
-- forecast when they see a version 2 marker. This index accepts either writer.
create index if not exists current_coast_inputs_v2
  on forecast_read_models (spot_id, interval, generation_id, generated_at, schema_version)
  where coast_input = 'projected-v2' or coast_input = forecast_json;
