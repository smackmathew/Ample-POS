-- A running import touches heartbeat_at every 30 seconds. When it stops
-- (Ample POS restarted, for an update for example), the run is known to be
-- cut off within a couple of minutes, instead of an hour after it started.
alter table import_batches add column heartbeat_at timestamptz;
