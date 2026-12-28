-- Theo dõi nhân công: tổ đội hoặc nhà thầu phụ, và số người, số công mỗi ngày
-- gắn với hạng mục khối lượng để tính năng suất và chi phí nhân công.

create table crews (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null,
  project_id  uuid not null,
  name        text not null,
  kind        text not null check (kind in ('own','subcontractor')),
  company     text not null default '',
  trade       text not null default '',
  day_rate    numeric(14,2) not null default 0 check (day_rate >= 0),
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  unique (tenant_id, id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);

create table labor_entries (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null,
  project_id  uuid not null,
  work_date   date not null,
  crew_id     uuid not null,
  boq_item_id uuid,
  headcount   integer not null check (headcount >= 0),
  man_days    numeric(10,2) not null check (man_days >= 0),
  day_rate    numeric(14,2) not null default 0 check (day_rate >= 0),
  note        text not null default '',
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade,
  foreign key (tenant_id, crew_id) references crews (tenant_id, id),
  foreign key (tenant_id, boq_item_id) references boq_items (tenant_id, id)
);

do $$
declare t text;
begin
  foreach t in array array['crews','labor_entries']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant()) with check (tenant_id = app_tenant())', t);
    execute format('grant select, insert, update, delete on %I to pcon_app', t);
  end loop;
end $$;
create index crews_project_idx on crews (project_id);
create index labor_entries_project_idx on labor_entries (project_id, work_date);
create index labor_entries_tenant_idx on labor_entries (tenant_id);
