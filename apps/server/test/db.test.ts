import { expect, test } from 'bun:test';
import { openDb } from '../src/db/index';
import { seed } from '../src/db/seed';
import { loadServerConfig } from '../src/config';

test('seed 两次后 admin 仅 1 个且为人类管理员、使用默认密码', () => {
  const db = openDb(':memory:');
  seed(db);
  seed(db);
  const admins = db.query("select * from members where name = 'admin'").all() as any[];
  expect(admins).toHaveLength(1);
  expect(admins[0].kind).toBe('human');
  expect(admins[0].is_admin).toBe(1);
  expect(admins[0].using_default_password).toBe(1);
  const cred = db.query('select password_hash from credentials where member_id = ?').get(admins[0].id) as any;
  expect(Bun.password.verifySync('7410', cred.password_hash)).toBe(true);
});

test('四种默认类型门槛均为 85，团队标准需要人批准，个人记忆为 personal', () => {
  const db = openDb(':memory:');
  seed(db);
  const types = db.query('select * from memory_types order by sort').all() as any[];
  expect(types.map((t) => t.name)).toEqual(['项目知识', '团队标准', '临时记忆', '个人记忆']);
  expect(types.every((t) => t.threshold === 85)).toBe(true);
  expect(types.find((t) => t.name === '团队标准').approval).toBe('human');
  expect(types.find((t) => t.name === '个人记忆').personal).toBe(1);
  expect(types.find((t) => t.name === '临时记忆').expire_days).toBe(30);
});

test('公共知识库项目存在且为内置', () => {
  const db = openDb(':memory:');
  seed(db);
  const p = db.query("select * from projects where code = 'public'").get() as any;
  expect(p.builtin).toBe(1);
});

test('默认语言与通知配置已写入', () => {
  const db = openDb(':memory:');
  seed(db);
  const langs = (db.query('select name from languages').all() as any[]).map((r) => r.name);
  expect(langs).toEqual(expect.arrayContaining(['TypeScript', 'JavaScript', 'C#', 'Lua', 'Python']));
  const cfg = db.query("select * from notification_config where kind = 'deleted'").get() as any;
  expect(JSON.parse(cfg.recipients)).toEqual(['author', 'favoriters']);
});

test('memory_fts 可插入中文并按 3 字查询命中', () => {
  const db = openDb(':memory:');
  db.run("insert into memory_fts(memory_id, title, summary, body_text, keywords) values ('m1', '横屏切换后安全区未刷新', '', '', '')");
  const rows = db.query("select memory_id from memory_fts where memory_fts match '安全区'").all();
  expect(rows).toHaveLength(1);
});

test('迁移幂等：重复 openDb 同一文件不报错', () => {
  const path = `${process.cwd()}/temp/db-test-${Date.now()}.sqlite`;
  openDb(path).close();
  const db = openDb(path);
  expect((db.query('select max(version) v from schema_version').get() as any).v).toBe(3);
  db.close();
  require('node:fs').rmSync(path, { force: true });
  for (const s of ['-wal', '-shm']) require('node:fs').rmSync(path + s, { force: true });
});

test('loadServerConfig 默认值与环境变量', () => {
  expect(loadServerConfig({}).port).toBe(8741);
  expect(loadServerConfig({}).dataDir).toBe('./data');
  expect(loadServerConfig({ MATRIARCH_DATA: '/x', MATRIARCH_PORT: '9000' })).toMatchObject({ dataDir: '/x', port: 9000 });
});

test('loadServerConfig：维护任务间隔 MATRIARCH_MAINTENANCE_INTERVAL_MS 默认 1 小时，最小 1000 ms，无效值用默认', () => {
  expect(loadServerConfig({}).maintenanceIntervalMs).toBe(3_600_000);
  expect(loadServerConfig({ MATRIARCH_MAINTENANCE_INTERVAL_MS: '5000' }).maintenanceIntervalMs).toBe(5000);
  expect(loadServerConfig({ MATRIARCH_MAINTENANCE_INTERVAL_MS: '10' }).maintenanceIntervalMs).toBe(1000);
  expect(loadServerConfig({ MATRIARCH_MAINTENANCE_INTERVAL_MS: 'abc' }).maintenanceIntervalMs).toBe(3_600_000);
  expect(loadServerConfig({ MATRIARCH_MAINTENANCE_INTERVAL_MS: '' }).maintenanceIntervalMs).toBe(3_600_000);
});

test('一期库升级到 v2：保留数据，新列为空，新表存在', async () => {
  const { Database } = await import('bun:sqlite');
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const v1 = (await import('../src/db/schema.sql', { with: { type: 'text' } })).default as unknown as string;
  const file = join(mkdtempSync(join(tmpdir(), 'mtr-db-')), 'v1.sqlite');
  const old = new Database(file, { create: true });
  old.run('create table schema_version (version integer not null)');
  old.exec(v1);
  old.run('insert into schema_version(version) values (1)');
  old.run(
    `insert into memories(id, project_id, type_id, title, summary, body, triggers, status, author_id, source, review, created_at, updated_at)
     values ('M1', 'P', 'T', 't', 's', '{}', '{}', 'active', 'A', '{}', '{}', 'x', 'x')`,
  );
  old.close();
  const db = openDb(file);
  expect((db.query('select max(version) as v from schema_version').get() as any).v).toBe(3);
  const m = db.query("select health, health_parts, reviewed_at, review_flips from memories where id = 'M1'").get() as any;
  expect(m.health).toBeNull();
  expect(m.review_flips).toBe(0);
  for (const t of ['proposals', 'review_runs', 'spot_checks', 'briefs', 'memory_vectors', 'curator_commands']) {
    expect((db.query(`select count(*) as n from ${t}`).get() as any).n).toBe(0);
  }
});

test('v2 库升级到 v3：已有令牌补上唯一 id，last_used_at 为空，登录失败表存在', async () => {
  const { Database } = await import('bun:sqlite');
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const v1 = (await import('../src/db/schema.sql', { with: { type: 'text' } })).default as unknown as string;
  const v2 = (await import('../src/db/schema-v2.sql', { with: { type: 'text' } })).default as unknown as string;
  const file = join(mkdtempSync(join(tmpdir(), 'mtr-db-')), 'v2.sqlite');
  const old = new Database(file, { create: true });
  old.run('create table schema_version (version integer not null)');
  old.exec(v1);
  old.exec(v2);
  old.run('insert into schema_version(version) values (1), (2)');
  old.run("insert into members(id, name, kind, created_at) values ('A', 'a', 'human', 'x')");
  old.run("insert into tokens(hash, member_id, kind, created_at) values ('h1', 'A', 'session', 'x'), ('h2', 'A', 'agent', 'x')");
  old.close();
  const db = openDb(file);
  const rows = db.query('select id, last_used_at from tokens order by hash').all() as any[];
  expect(rows.every((r) => typeof r.id === 'string' && r.id.length > 0 && r.last_used_at === null)).toBe(true);
  expect(new Set(rows.map((r) => r.id)).size).toBe(2);
  expect((db.query('select count(*) n from login_failures').get() as any).n).toBe(0);
});

test('二期通知类型已写入默认配置', () => {
  const db = openDb(':memory:');
  seed(db);
  const rows = db.query("select kind, recipients from notification_config where kind in ('promoted','overturned','weekly-brief') order by kind").all() as any[];
  expect(rows.map((r) => [r.kind, JSON.parse(r.recipients)])).toEqual([
    ['overturned', ['author', 'admins']],
    ['promoted', ['author', 'favoriters']],
    ['weekly-brief', ['admins', 'maintainers']],
  ]);
});
