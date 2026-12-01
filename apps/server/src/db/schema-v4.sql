-- 三期：检查规则、记忆 Git 镜像、规则命中记录
alter table memories add column check_rule text;
alter table projects add column mirror text not null default '{"mode":"off","url":null,"branch":"main"}';

-- 镜像队列：每条变更一个提交；op = upsert / remove / full
-- version / status：入队时（变更之后）该记忆的版本与状态，drain 时按这个版本渲染（作者与内容一一对应）
-- manifest：full 项入队时项目里所有 active / expired 记忆的 [{id, version, status}]
create table if not exists mirror_queue (
  id text primary key,
  project_id text not null,
  memory_id text,
  op text not null,
  actor text not null,
  created_at text not null,
  done_at text,
  error text,
  version integer,
  status text,
  manifest text
);
create index if not exists mirror_queue_pending on mirror_queue(project_id, done_at, created_at);

create table if not exists mirror_state (
  project_id text primary key,
  last_commit text,
  last_push_at text,
  last_error text
);

-- 客户端上报的规则命中（问题复现）；同一成员同一位置（行 + 摘录）只记一次
-- false_positive = 1：人类确认的误报（计入统计、抑制上报、导出给 CI）；
-- fp_suggested = 1：Agent 认为是误报，待人确认（不计入任何统计）；fp_marked_by：最后标记者
create table if not exists rule_hits (
  id text primary key,
  memory_id text not null,
  member_id text not null,
  file text not null,
  line integer not null,
  excerpt text not null,
  false_positive integer not null default 0,
  fp_suggested integer not null default 0,
  fp_marked_by text,
  created_at text not null,
  unique (memory_id, member_id, file, line, excerpt)
);
create index if not exists rule_hits_memory on rule_hits(memory_id);
