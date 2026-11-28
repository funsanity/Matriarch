-- 一期遗留加固：令牌可按 id 列出 / 吊销并记录最后使用时间；登录失败限速
alter table tokens add column id text;
alter table tokens add column last_used_at text;
update tokens set id = lower(hex(randomblob(16))) where id is null;
create unique index if not exists tokens_id on tokens(id);
create index if not exists tokens_member on tokens(member_id, kind);

-- key：'name:<用户名>' 或 'ip:<地址>'
create table if not exists login_failures (
  key text primary key,
  count integer not null default 0,
  locked_until text,
  updated_at text not null
);
