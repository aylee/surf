-- One complete, independently aged GFS-Wave issue per offshore station.
-- The array index is the UTC lead hour, from 0 through 384 inclusive.
create table if not exists swell_outlooks (
  station_id text primary key,
  issued_at text not null,
  fetched_at text not null,
  samples_json text not null
);
