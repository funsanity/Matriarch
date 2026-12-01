-- 容量：客户端同步按成员读取通知，避免每次扫全表
create index if not exists notifications_member on notifications(member_id, seq);
