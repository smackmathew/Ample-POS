-- Interac debit refunds on a Helcim card reader. Helcim only refunds debit
-- with the customer's card on the reader, so the money goes back first and
-- the sale's refund is recorded once Helcim confirms it: each attempt is kept
-- here until a refund uses it.
create table card_reader_refunds (
  id uuid primary key,
  tenant_id uuid not null references tenants (id) on delete cascade,
  sale_id uuid not null,
  payment_id uuid not null,
  amount_minor bigint not null check (amount_minor > 0),
  reader_code text not null,
  -- The Helcim purchase being refunded, and its card (first 6 / last 4), to find the refund Helcim makes.
  original_transaction_id bigint not null,
  card_number text,
  status text not null default 'pending' check (status in ('pending', 'succeeded', 'failed')),
  error text,
  -- Helcim's refund transaction, once found.
  provider_ref text,
  -- The sale refund that used this money, once recorded.
  refund_id uuid,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, sale_id) references sales (tenant_id, id),
  unique (tenant_id, provider_ref)
);
create index card_reader_refunds_payment on card_reader_refunds (payment_id);

alter table card_reader_refunds enable row level security;
create policy tenant_isolation on card_reader_refunds using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());
grant select, insert, update on card_reader_refunds to pos_app;
