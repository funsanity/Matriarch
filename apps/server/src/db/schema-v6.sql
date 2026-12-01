-- 收藏推送有效期：null = 长期；时间 ≤ 现在 = 已过期（仍是收藏，只是不主动推送）
alter table favorites add column push_until text;
-- 检索档位：cap 由管理员设置，tier 由成员自选；null = 默认（人类：新成员默认上限 / 低档；Agent：跟随负责人）
alter table members add column search_tier_cap text;
alter table members add column search_tier text;
