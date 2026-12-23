-- One-off tasks: anyone who does tasks can give themselves one; managers can
-- give them to others. Recurring checklists stay in the checklist tables.

create table tasks (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  title text not null check (length(trim(title)) between 1 and 200),
  notes text check (char_length(notes) <= 2000),
  priority text not null default 'normal' check (priority in ('low', 'normal', 'high')),
  status text not null default 'open' check (status in ('open', 'in_progress', 'done')),
  due_date date,
  assignee_user_id uuid not null references users (id),
  created_by uuid not null references users (id),
  completed_at timestamptz,
  completed_by uuid references users (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((status = 'done') = (completed_at is not null)),
  unique (tenant_id, id)
);

create index tasks_assignee on tasks (tenant_id, assignee_user_id, status);
create index tasks_creator on tasks (tenant_id, created_by, status);

alter table tasks enable row level security;
create policy tenant_isolation on tasks using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());

grant select, insert, delete on tasks to pos_app;
grant update (title, notes, priority, status, due_date, assignee_user_id, completed_at, completed_by, updated_at) on tasks to pos_app;
