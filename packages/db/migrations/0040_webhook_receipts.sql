-- Signed webhook deliveries already handled, so a delivery sent again (a
-- replay) is acknowledged without being processed twice. Webhooks arrive
-- before a business is chosen, so the table is only reached through the
-- function below. Rows are kept for a day; signatures older than five
-- minutes are refused anyway.
create table webhook_receipts (
  source text not null,
  webhook_id text not null check (length(webhook_id) between 1 and 200),
  received_at timestamptz not null default now(),
  primary key (source, webhook_id)
);
create index webhook_receipts_received on webhook_receipts (received_at);

alter table webhook_receipts enable row level security;
-- No policies and no grants: pos_app reaches it only through app_webhook_first.

-- True the first time a (source, id) is seen. Runs in the caller's
-- transaction, so if handling the webhook fails and rolls back, the sender's
-- retry is handled; a concurrent duplicate waits for the first, then gets false.
create function app_webhook_first(p_source text, p_id text)
  returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  inserted int;
begin
  delete from webhook_receipts where received_at < now() - interval '1 day';
  insert into webhook_receipts (source, webhook_id) values (p_source, p_id) on conflict do nothing;
  get diagnostics inserted = row_count;
  return inserted = 1;
end
$$;
revoke execute on function app_webhook_first(text, text) from public;
grant execute on function app_webhook_first(text, text) to pos_app;
