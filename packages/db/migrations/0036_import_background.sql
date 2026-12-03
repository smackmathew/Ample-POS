-- Big imports run in the background: the request that starts one answers
-- straight away, and the import's page (or the Migration Assistant) checks
-- back until it's done. A run that fails goes back to preview with its error.
alter table import_batches drop constraint import_batches_status_check;
alter table import_batches add constraint import_batches_status_check check (status in ('preview', 'running', 'committed', 'undone'));
alter table import_batches
  add column started_at timestamptz,
  add column error text,
  -- The rows that couldn't be imported (the first 200), for whoever checks back.
  add column failures jsonb;
