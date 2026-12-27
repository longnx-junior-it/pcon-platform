-- PCon Platform: lược đồ multi-tenant cho PostgreSQL 16.
-- Mỗi công ty khách hàng là một tenant. Mọi bảng nghiệp vụ mang tenant_id và bị
-- khoá bằng Row Level Security: ứng dụng đặt `app.tenant_id` (và `app.user_id`)
-- cho từng giao dịch, cơ sở dữ liệu tự chặn mọi dòng của tenant khác.
-- Máy chủ kết nối bằng role chủ bảng, và chuyển sang role `pcon_app` (không BYPASSRLS)
-- bằng SET LOCAL ROLE trong mọi giao dịch đọc ghi dữ liệu của một công ty.
-- Các bảng nền tảng (tenants, users, memberships, sessions) không FORCE RLS để lớp
-- đăng nhập, chạy bằng role chủ bảng, tra cứu được trước khi biết công ty.

do $$ begin
  if not exists (select from pg_roles where rolname = 'pcon_app') then
    create role pcon_app nologin;
  end if;
  if not pg_has_role(current_user, 'pcon_app', 'SET') then
    execute format('grant pcon_app to %I', current_user);
  end if;
end $$;

create or replace function app_tenant() returns uuid language sql stable as
  $$ select nullif(current_setting('app.tenant_id', true), '')::uuid $$;
create or replace function app_user() returns uuid language sql stable as
  $$ select nullif(current_setting('app.user_id', true), '')::uuid $$;

-- ---------- Tầng nền tảng ----------
create table tenants (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  slug        text not null unique,
  plan        text not null default 'trial' check (plan in ('trial','standard','enterprise')),
  status      text not null default 'active' check (status in ('active','suspended')),
  created_at  timestamptz not null default now()
);

create table users (
  id          uuid primary key default gen_random_uuid(),
  email       text not null unique,
  full_name   text not null,
  password_hash      text,
  invite_token_hash  text unique,
  created_at  timestamptz not null default now()
);

create table sessions (
  token_hash  text primary key,
  user_id     uuid not null references users on delete cascade,
  expires_at  timestamptz not null,
  created_at  timestamptz not null default now()
);

-- Một người có thể thuộc nhiều công ty (ví dụ tư vấn giám sát làm cho nhiều chủ đầu tư).
create table memberships (
  tenant_id   uuid not null references tenants on delete cascade,
  user_id     uuid not null references users on delete cascade,
  role        text not null check (role in ('owner','admin','engineer','supervisor','viewer')),
  created_at  timestamptz not null default now(),
  primary key (tenant_id, user_id)
);

-- ---------- Tầng nghiệp vụ (mọi bảng có tenant_id) ----------
create table projects (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants on delete cascade,
  name        text not null,
  location    text not null default '',
  investor    text not null default '',
  contractor  text not null default '',
  start_date  date not null,
  end_date    date not null,
  legal_basis text not null default '',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (tenant_id, id),
  check (end_date >= start_date)
);

-- Phân quyền theo dự án: ai trong công ty được vào dự án nào.
create table project_members (
  tenant_id   uuid not null,
  project_id  uuid not null,
  user_id     uuid not null references users on delete cascade,
  role        text not null check (role in ('manager','engineer','supervisor','viewer')),
  primary key (project_id, user_id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade,
  foreign key (tenant_id, user_id) references memberships (tenant_id, user_id) on delete cascade
);

create table boq_items (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null,
  project_id  uuid not null,
  code        text not null,
  name        text not null,
  unit        text not null,
  design_qty  numeric(16,3) not null check (design_qty >= 0),
  unit_price  numeric(16,0) not null check (unit_price >= 0),
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  unique (project_id, code),
  unique (tenant_id, id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);

create table tasks (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null,
  project_id  uuid not null,
  name        text not null,
  phase       text not null check (phase in ('design','construction','finishing','handover')),
  start_date  date not null,
  end_date    date not null,
  boq_item_id uuid,
  manual_pct  numeric(5,2) not null default 0 check (manual_pct between 0 and 100),
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade,
  foreign key (tenant_id, boq_item_id) references boq_items (tenant_id, id),
  check (end_date >= start_date)
);

create table site_logs (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null,
  project_id  uuid not null,
  log_date    date not null,
  raw_text    text not null,
  summary     text not null default '',
  weather     text not null default '',
  workers     integer not null default 0 check (workers >= 0),
  equipment   text not null default '',
  ai_status   text not null default 'pending' check (ai_status in ('pending','done','skipped')),
  created_by  uuid references users,
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  unique (tenant_id, id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);

create table log_works (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null,
  log_id      uuid not null,
  boq_item_id uuid,
  qty         numeric(16,3) not null check (qty > 0),
  location    text not null default '',
  source      text not null default 'manual' check (source in ('manual','ai')),
  foreign key (tenant_id, log_id) references site_logs (tenant_id, id) on delete cascade,
  foreign key (tenant_id, boq_item_id) references boq_items (tenant_id, id)
);

create table inspections (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null,
  project_id  uuid not null,
  title       text not null,
  boq_item_id uuid,
  qty         numeric(16,3) not null default 0 check (qty >= 0),
  location    text not null default '',
  insp_date   date not null,
  status      text not null default 'pending' check (status in ('pending','passed','failed')),
  checklist   jsonb not null default '[]',
  minutes     text not null default '',
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade,
  foreign key (tenant_id, boq_item_id) references boq_items (tenant_id, id)
);

create table issues (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null,
  project_id  uuid not null,
  kind        text not null check (kind in ('quality','safety')),
  title       text not null,
  location    text not null default '',
  severity    text not null check (severity in ('high','medium','low')),
  status      text not null default 'open' check (status in ('open','closed')),
  source      text not null default 'manual' check (source in ('manual','ai_log','ai_photo')),
  opened_on   date not null default current_date,
  note        text not null default '',
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);

create table rfis (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null,
  project_id  uuid not null,
  title       text not null,
  question    text not null,
  answer      text not null default '',
  status      text not null default 'open' check (status in ('open','answered')),
  opened_on   date not null default current_date,
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);

create table handover_docs (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null,
  project_id  uuid not null,
  name        text not null,
  done        boolean not null default false,
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);

-- Nhật ký thao tác: ai làm gì, ở công ty nào. Chỉ ghi thêm.
create table audit_log (
  id          bigint generated always as identity primary key,
  tenant_id   uuid not null references tenants on delete cascade,
  user_id     uuid,
  action      text not null,
  entity      text not null,
  entity_id   uuid,
  at          timestamptz not null default now()
);

-- ---------- Row Level Security ----------
do $$
declare t text;
begin
  foreach t in array array['projects','project_members','boq_items','tasks','site_logs','log_works',
                           'inspections','issues','rfis','handover_docs','audit_log','memberships']
  loop
    execute format('alter table %I enable row level security', t);
    if t <> 'memberships' then
      execute format('alter table %I force row level security', t);
    end if;
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant()) with check (tenant_id = app_tenant())', t);
    execute format('create index if not exists %I on %I (tenant_id)', t || '_tenant_idx', t);
  end loop;
end $$;

-- Công ty chỉ thấy chính mình.
alter table tenants enable row level security;
create policy tenant_self on tenants using (id = app_tenant());

-- Người dùng: thấy chính mình và đồng nghiệp cùng công ty đang chọn.
alter table users enable row level security;
alter table sessions enable row level security;
create policy user_visible on users for select using (
  id = app_user() or exists (select 1 from memberships m where m.user_id = users.id and m.tenant_id = app_tenant())
);

grant usage on schema public to pcon_app;
grant select on tenants to pcon_app;
grant select (id, email, full_name, created_at) on users to pcon_app;
grant select, insert, update, delete on memberships, projects, project_members, boq_items, tasks, site_logs,
  log_works, inspections, issues, rfis, handover_docs to pcon_app;
grant select, insert on audit_log to pcon_app;

create index site_logs_project_idx on site_logs (project_id, log_date);
create index log_works_log_idx on log_works (log_id);
create index sessions_user_idx on sessions (user_id);
