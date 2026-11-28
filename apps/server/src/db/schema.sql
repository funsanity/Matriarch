-- Matriarch schema v1

create table if not exists members (
  id text primary key,
  name text not null unique,
  kind text not null check (kind in ('human', 'agent')),
  owner_id text references members(id),
  is_admin integer not null default 0,
  disabled integer not null default 0,
  git_emails text not null default '[]',
  is_default_agent integer not null default 0,
  using_default_password integer not null default 0,
  created_at text not null
);

create table if not exists credentials (
  member_id text primary key references members(id),
  password_hash text not null
);

create table if not exists tokens (
  hash text primary key,
  member_id text not null references members(id),
  kind text not null check (kind in ('agent', 'session', 'handoff')),
  label text,
  payload text,
  expires_at text,
  used_at text,
  created_at text not null
);

create table if not exists projects (
  id text primary key,
  code text not null unique,
  name text not null,
  repo_url text,
  main_branch text not null default 'main',
  builtin integer not null default 0,
  created_at text not null,
  deleted_at text
);

create table if not exists project_roles (
  project_id text not null references projects(id),
  member_id text not null references members(id),
  role text not null check (role in ('maintainer', 'member', 'visitor')),
  primary key (project_id, member_id)
);

create table if not exists memory_types (
  id text primary key,
  name text not null unique,
  threshold integer not null default 85,
  approval text not null check (approval in ('human', 'approver', 'auto')),
  expire_days integer,
  personal integer not null default 0,
  builtin integer not null default 0,
  sort integer not null default 0
);

create table if not exists languages (
  id text primary key,
  name text not null unique,
  sort integer not null default 0
);

create table if not exists threads (
  id text primary key,
  project_id text not null references projects(id),
  title text not null,
  created_at text not null
);

create table if not exists memories (
  id text primary key,
  project_id text not null references projects(id),
  type_id text not null references memory_types(id),
  language_ids text not null default '[]',
  tags text not null default '[]',
  title text not null,
  summary text not null,
  body text not null,
  triggers text not null,
  applies_to text not null default '[]',
  status text not null check (status in ('pending', 'active', 'expired', 'merged', 'recycled')),
  author_id text not null references members(id),
  tool text,
  source text not null,
  evidence text not null default '[]',
  review text not null,
  version integer not null default 1,
  thread_id text references threads(id),
  merged_into text,
  approved_by text,
  created_at text not null,
  updated_at text not null,
  expires_at text,
  deleted_at text,
  status_before_delete text,
  change_seq integer not null default 0,
  reads_total integer not null default 0,
  useful_total integer not null default 0,
  wrong_total integer not null default 0,
  avoided_total integer not null default 0
);
create index if not exists memories_project_status on memories(project_id, status);
create index if not exists memories_change_seq on memories(change_seq);

create table if not exists memory_versions (
  memory_id text not null references memories(id),
  version integer not null,
  snapshot text not null,
  actor text not null,
  created_at text not null,
  primary key (memory_id, version)
);

create table if not exists memory_lineage (
  to_id text not null,
  from_id text not null,
  primary key (to_id, from_id)
);

create virtual table if not exists memory_fts using fts5(
  memory_id unindexed, title, summary, body_text, keywords, tokenize = 'trigram'
);

create table if not exists drafts (
  id text primary key,
  author_id text not null references members(id),
  project_id text not null references projects(id),
  payload text not null,
  created_at text not null,
  expires_at text not null
);

create table if not exists capture_queue (
  id text primary key,
  author_id text not null,
  project_id text not null,
  payload text not null,
  status text not null default 'queued',
  created_at text not null
);

create table if not exists hunk_hashes (
  project_id text not null,
  hash text not null,
  memory_id text,
  primary key (project_id, hash)
);

create table if not exists likes (
  memory_id text not null,
  member_id text not null,
  active integer not null,
  history text not null default '[]',
  primary key (memory_id, member_id)
);

create table if not exists favorites (
  member_id text not null,
  memory_id text not null,
  created_at text not null,
  primary key (member_id, memory_id)
);

create table if not exists feedback (
  id text primary key,
  memory_id text not null,
  member_id text not null,
  value text not null check (value in ('useful', 'useless', 'wrong')),
  reason text,
  created_at text not null
);

create table if not exists events (
  id text primary key,
  type text not null,
  project_id text not null,
  memory_id text,
  payload text not null default '{}',
  dedupe_key text,
  status text not null default 'open' check (status in ('open', 'resolved')),
  resolution text,
  resolved_by text,
  created_at text not null,
  resolved_at text
);
create index if not exists events_open on events(status, project_id);

create table if not exists notifications (
  seq integer primary key autoincrement,
  id text not null unique,
  member_id text not null,
  kind text not null,
  payload text not null default '{}',
  read_at text,
  created_at text not null
);

create table if not exists notification_config (
  kind text primary key,
  enabled integer not null default 1,
  recipients text not null default '[]'
);

create table if not exists mutes (
  member_id text not null,
  kind text not null,
  primary key (member_id, kind)
);

create table if not exists read_logs (
  id text primary key,
  member_id text not null,
  project_id text,
  session_key text not null,
  tool text not null,
  at text not null,
  kind text not null,
  query text,
  memory_ids text not null default '[]',
  reason text,
  recall_kind text,
  quota text
);
create index if not exists read_logs_member on read_logs(member_id, at);

create table if not exists session_reports (
  id text primary key,
  member_id text not null,
  project_id text not null,
  session_key text not null,
  tool text not null,
  verdict text not null,
  created_at text not null
);

create table if not exists audit_log (
  id text primary key,
  at text not null,
  actor text not null,
  actor_kind text not null check (actor_kind in ('human', 'agent', 'system-ai')),
  action text not null,
  target text not null,
  before text,
  after text,
  undone_at text,
  undone_by text
);

create table if not exists settings (
  key text primary key,
  value text not null
);

create table if not exists model_configs (
  role text primary key,
  config text not null
);

create table if not exists counters (
  name text primary key,
  value integer not null
);

create table if not exists daily_counts (
  day text not null,
  scope text not null,
  count integer not null default 0,
  primary key (day, scope)
);
