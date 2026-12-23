-- A business's logo, shown on Business details. Kept in the database, private
-- to the business (served only to its members through the API), with the type
-- taken from the file's own bytes and the size capped at 1 MB.
create table tenant_logos (
  tenant_id uuid primary key references tenants (id) on delete cascade,
  content_type text not null check (content_type in ('image/png', 'image/jpeg', 'image/webp')),
  bytes bytea not null check (octet_length(bytes) between 1 and 1048576),
  updated_by uuid,
  updated_at timestamptz not null default now()
);

alter table tenant_logos enable row level security;
create policy tenant_isolation on tenant_logos using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());
grant select, insert, update, delete on tenant_logos to pos_app;
