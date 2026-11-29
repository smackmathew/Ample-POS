-- What a store on QuickBooks POS keeps that Ample POS couldn't hold yet:
-- customer store credit and charge accounts, price levels and customer
-- discounts, suppliers' part numbers and costs, and reorder points.

-- Customer accounts ---------------------------------------------------------------
-- Two balances per customer, each the sum of its entries:
--   store_credit: what the store owes the customer (positive = credit to spend)
--   charge:       what the customer owes the store on account (positive = owed)
create table customer_account_entries (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  customer_id uuid not null,
  account text not null check (account in ('store_credit', 'charge')),
  -- adjust: by hand or by an import. Sales and payments on account come later.
  kind text not null check (kind in ('adjust')),
  amount_minor bigint not null check (amount_minor <> 0),
  note text,
  created_by uuid references users (id),
  created_at timestamptz not null default now(),
  foreign key (tenant_id, customer_id) references customers (tenant_id, id) on delete cascade
);
create index customer_account_entries_customer on customer_account_entries (tenant_id, customer_id, account, created_at);

-- Pricing and limits on the customer.
alter table customers
  add column price_level smallint check (price_level between 1 and 5),
  add column discount_bps integer check (discount_bps between 0 and 10000),
  add column charge_limit_minor bigint check (charge_limit_minor >= 0);

-- Price levels ----------------------------------------------------------------------
-- Level 1 is the variant's own price. Levels 2-5 are optional per variant, with
-- names the business chooses (QuickBooks POS calls them Price 2-5, often "Wholesale" etc.).
create table price_levels (
  tenant_id uuid not null references tenants (id) on delete cascade,
  level smallint not null check (level between 2 and 5),
  name text not null check (length(trim(name)) between 1 and 40),
  primary key (tenant_id, level)
);
create table variant_prices (
  tenant_id uuid not null references tenants (id) on delete cascade,
  variant_id uuid not null,
  level smallint not null check (level between 2 and 5),
  price_minor bigint not null check (price_minor >= 0),
  primary key (tenant_id, variant_id, level),
  foreign key (tenant_id, variant_id) references product_variants (tenant_id, id) on delete cascade
);

-- Suppliers' items ----------------------------------------------------------------------
create table supplier_products (
  tenant_id uuid not null references tenants (id) on delete cascade,
  supplier_id uuid not null,
  variant_id uuid not null,
  -- The supplier's own part number for it.
  supplier_sku text check (length(supplier_sku) <= 64),
  -- What this supplier charges per unit.
  cost_minor bigint check (cost_minor >= 0),
  -- The one to order from by default.
  is_primary boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, supplier_id, variant_id),
  foreign key (tenant_id, supplier_id) references suppliers (tenant_id, id) on delete cascade,
  foreign key (tenant_id, variant_id) references product_variants (tenant_id, id) on delete cascade
);
create unique index supplier_products_one_primary on supplier_products (tenant_id, variant_id) where is_primary;
create index supplier_products_variant on supplier_products (tenant_id, variant_id);

-- Reorder points -------------------------------------------------------------------------
create table reorder_points (
  tenant_id uuid not null references tenants (id) on delete cascade,
  location_id uuid not null,
  variant_id uuid not null,
  -- Reorder when on hand falls to this or below.
  reorder_point integer not null check (reorder_point >= 0),
  -- How many to order then (optional).
  reorder_quantity integer check (reorder_quantity > 0),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, location_id, variant_id),
  foreign key (tenant_id, location_id) references locations (tenant_id, id) on delete cascade,
  foreign key (tenant_id, variant_id) references product_variants (tenant_id, id) on delete cascade
);

do $$
declare t text;
begin
  foreach t in array array['customer_account_entries', 'price_levels', 'variant_prices', 'supplier_products', 'reorder_points']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant())', t);
    -- The super admin dashboard reads every business (see 0019).
    execute format('grant select on %I to pos_platform', t);
    execute format('create policy platform_read on %I for select to pos_platform using (true)', t);
  end loop;
end
$$;
-- Account history is append-only for the app.
grant select, insert on customer_account_entries to pos_app;
grant select, insert, update, delete on price_levels, variant_prices, supplier_products, reorder_points to pos_app;

-- Imports can now record changes to these.
alter table import_batch_items drop constraint import_batch_items_entity_type_check;
alter table import_batch_items add constraint import_batch_items_entity_type_check
  check (entity_type in ('product', 'variant', 'barcode', 'customer', 'supplier', 'gift_card', 'loyalty',
                         'customer_account', 'variant_price', 'supplier_product', 'reorder_point'));
