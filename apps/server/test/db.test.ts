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
  expect((db.query('select max(version) v from schema_version').get() as any).v).toBe(1);
  db.close();
  require('node:fs').rmSync(path, { force: true });
  for (const s of ['-wal', '-shm']) require('node:fs').rmSync(path + s, { force: true });
});

test('loadServerConfig 默认值与环境变量', () => {
  expect(loadServerConfig({}).port).toBe(8741);
  expect(loadServerConfig({}).dataDir).toBe('./data');
  expect(loadServerConfig({ MATRIARCH_DATA: '/x', MATRIARCH_PORT: '9000' })).toMatchObject({ dataDir: '/x', port: 9000 });
});
