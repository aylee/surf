-- Only the newest accepted regional field per layer. Spot forecasts and
-- alerts are independent of this optional chart and its refresh cycle.
create table if not exists ocean_grids (
  layer text primary key check (layer in ('waves', 'wind')),
  fetched_at text not null,
  grid_json text not null
);
