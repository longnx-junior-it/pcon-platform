-- Cấu hình riêng của từng công ty và sổ rủi ro của từng dự án.

create table tenant_settings (
  tenant_id   uuid primary key references tenants on delete cascade,
  settings    jsonb not null,
  updated_by  uuid references users,
  updated_at  timestamptz not null default now()
);

create table risks (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null,
  project_id  uuid not null,
  category    text not null check (category in ('schedule','cost','quality','safety','legal','other')),
  title       text not null,
  probability smallint not null check (probability between 1 and 5),
  impact      smallint not null check (impact between 1 and 5),
  mitigation  text not null default '',
  owner_name  text not null default '',
  status      text not null default 'open' check (status in ('open','mitigating','closed')),
  due_date    date,
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);

-- Nhật ký thao tác ghi thêm nội dung thay đổi (ví dụ cấu hình trước và sau).
alter table audit_log add column detail jsonb;

do $$
declare t text;
begin
  foreach t in array array['tenant_settings','risks']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant()) with check (tenant_id = app_tenant())', t);
  end loop;
end $$;
create index risks_tenant_idx on risks (tenant_id);
create index risks_project_idx on risks (project_id);

grant select, insert, update on tenant_settings to pcon_app;
grant select, insert, update, delete on risks to pcon_app;
