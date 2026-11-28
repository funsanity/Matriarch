import { expect, test } from 'bun:test';
import { rollbackMemory, updateContent } from '../src/memories/ops';
import { getMemory, getSnapshot, insertMemory } from '../src/memories/store';
import { getSettings, patchSettings } from '../src/settings/store';
import { getNotificationConfig } from '../src/notify/config';
import { api, newMemory, startTestServer } from './helpers';

async function testServer() {
  const s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  return Object.assign(s, { admin });
}

const sys = { kind: 'system-ai', role: 'reviewer' } as const;
const rule = { kind: 'regex' as const, pattern: '\\.toFixed\\(2\\)', files: ['src/**/*.ts'], message: '金额不要用 toFixed 舍入' };

test('检查规则随记忆保存、进入版本快照；更新内容可改规则；回滚恢复旧规则', async () => {
  const s = await testServer();
  try {
    const p = (await s.admin.post('/projects', { code: 'g', name: 'g' })).body.project;
    const m = insertMemory(s.db, { ...newMemory(s, p.id), checkRule: rule }, sys);
    expect(getMemory(s.db, m.id)!.checkRule).toEqual(rule);
    expect(getSnapshot(s.db, m.id, 1)!.checkRule).toEqual(rule);
    const plain = insertMemory(s.db, newMemory(s, p.id, { title: '无规则' }), sys);
    expect(getMemory(s.db, plain.id)!.checkRule).toBeNull();
    const cur = getMemory(s.db, m.id)!;
    const human = { kind: 'human', memberId: 'x' } as const;
    updateContent(s.db, human, m.id, { title: cur.title, summary: cur.summary, body: cur.body, triggers: cur.triggers, checkRule: null }, cur.version, 'update');
    expect(getMemory(s.db, m.id)!.checkRule).toBeNull();
    rollbackMemory(s.db, human, m.id, 1);
    expect(getMemory(s.db, m.id)!.checkRule).toEqual(rule);
  } finally {
    s.stop();
  }
});

test('设置：realtime 默认 poll、规则误报阈值默认；pit-recurred 通知默认发给作者与维护者', async () => {
  const s = await testServer();
  try {
    expect(getSettings(s.db).realtime).toBe('poll');
    expect(getSettings(s.db).rules).toEqual({ fpMin: 3, fpRate: 0.5 });
    patchSettings(s.db, { realtime: 'websocket', rules: { fpMin: 5 } });
    expect(getSettings(s.db)).toMatchObject({ realtime: 'websocket', rules: { fpMin: 5, fpRate: 0.5 } });
    expect(getNotificationConfig(s.db)['pit-recurred'].recipients).toEqual(['author', 'maintainers']);
  } finally {
    s.stop();
  }
});

test('项目镜像配置默认关闭', async () => {
  const s = await testServer();
  try {
    const p = (await s.admin.post('/projects', { code: 'g', name: 'g' })).body.project;
    const r = s.db.query('select mirror from projects where id = ?').get(p.id) as any;
    expect(JSON.parse(r.mirror)).toEqual({ mode: 'off', url: null, branch: 'main' });
    expect(s.db.query("select name from sqlite_master where name in ('mirror_queue','mirror_state','rule_hits') order by name").all().map((x: any) => x.name)).toEqual(['mirror_queue', 'mirror_state', 'rule_hits']);
  } finally {
    s.stop();
  }
});
