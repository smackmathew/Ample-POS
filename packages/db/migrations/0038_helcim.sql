-- Helcim as a third way to take cards.
--
--   helcim: the business's Helcim account. Ample POS sends each card payment
--           to a Helcim card reader paired with the register, using the
--           account's API token (kept encrypted with SECRETS_KEY). The token
--           comes from Helcim when a business signed up through Ample POS's
--           partner link, or the owner pastes one from their Helcim account.

alter table merchant_accounts drop constraint merchant_accounts_mode_check;
alter table merchant_accounts add constraint merchant_accounts_mode_check check (mode in ('off', 'platform', 'own', 'helcim'));
alter table merchant_accounts
  add column helcim_api_token text,
  -- Signs the business's own Helcim webhooks (card payment finished, canceled on the reader).
  add column helcim_verifier_token text,
  -- When the owner started Helcim's sign-up from Ample POS; cleared once Helcim approves.
  add column helcim_signup_at timestamptz;
alter table merchant_accounts add constraint merchant_accounts_helcim check (mode <> 'helcim' or helcim_api_token is not null);

grant select (helcim_signup_at) on merchant_accounts to pos_platform;

-- Helcim card readers (Smart Terminal, Card Reader), each paired by the
-- four-character code it shows in Pairing mode. A reader can be set to one
-- register device; a register without its own reader uses the store's only
-- reader, or asks which one.
create table card_readers (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  location_id uuid not null,
  code text not null check (code ~ '^[A-Z0-9]{4}$'),
  name text not null check (length(name) between 1 and 80),
  device_id uuid references devices (id) on delete set null,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, location_id) references locations (tenant_id, id),
  unique (tenant_id, code),
  unique (tenant_id, id)
);
create unique index card_readers_device on card_readers (device_id) where device_id is not null;

alter table card_readers enable row level security;
create policy tenant_isolation on card_readers using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());
grant select, insert, update, delete on card_readers to pos_app;

-- Helcim's partner webhook names the business by the id Ample POS gave it at sign-up.
create function app_tenant_exists(p_tenant uuid)
  returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select exists (select 1 from tenants where id = p_tenant) $$;
revoke execute on function app_tenant_exists(uuid) from public;
grant execute on function app_tenant_exists(uuid) to pos_app;
