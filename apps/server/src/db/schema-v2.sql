-- 二期：健康分、复审、建议、抽查、简报、向量、整理指令
alter table memories add column health integer;
alter table memories add column health_parts text;
alter table memories add column reviewed_at text;
alter table memories add column curator_verdict text;
alter table memories add column review_flips integer not null default 0;
create index if not exists memories_health on memories(health);

create table if not exists review_runs (
  id text primary key,
  kind text not null check (kind in ('scheduled', 'manual', 'trigger', 'command')),
  scope text not null default '{}',
  status text not null check (status in ('queued', 'running', 'done', 'failed')),
  estimate integer not null default 0,
  summary text not null default '{}',
  started_by text,
  started_at text not null,
  finished_at text,
  error text,
  memory_id text -- 触发型运行：被触发的记忆（用于去重）
);
create index if not exists review_runs_status on review_runs(status, kind);

create table if not exists proposals (
  id text primary key,
  run_id text,
  project_id text not null,
  kind text not null check (kind in ('merge', 'delete', 'update', 'expire', 'promote', 'relearn')),
  memory_ids text not null,
  content text,
  reason text not null default '',
  must_confirm integer not null default 0,
  must_reason text,
  status text not null check (status in ('proposed', 'applied', 'rejected', 'undone', 'stale')),
  audit_id text,
  base_versions text not null default '{}',
  created_at text not null,
  decided_by text,
  decided_at text
);
create index if not exists proposals_status on proposals(project_id, status);

create table if not exists spot_checks (
  id text primary key,
  audit_id text not null unique,
  role text not null,
  action text not null,
  memory_ids text not null default '[]',
  reason text not null default '',
  must text,
  before text,
  after text,
  status text not null default 'pending' check (status in ('pending', 'confirmed', 'overturned')),
  created_at text not null,
  decided_by text,
  decided_at text,
  note text
);
create index if not exists spot_checks_status on spot_checks(status, role);

create table if not exists briefs (
  id text primary key,
  week text not null unique,
  stats text not null,
  text text not null,
  created_at text not null
);

create table if not exists memory_vectors (
  memory_id text primary key,
  version integer not null,
  model text not null,
  dim integer not null,
  vector blob not null
);

create table if not exists curator_commands (
  id text primary key,
  project_id text,
  text text not null,
  status text not null check (status in ('preview', 'confirmed', 'cancelled', 'failed')),
  proposal_ids text not null default '[]',
  reply text not null default '',
  created_by text not null,
  created_at text not null,
  decided_at text
);
