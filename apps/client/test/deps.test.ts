import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RecallEntry } from '@matriarch/shared/types';
import { detectUpgrades } from '../src/check/deps';
import { installedVersions, satisfies } from '../src/check/versions';
import type { Binding } from '../src/config/binding';
import { homePath } from '../src/config/home';
import { RecallIndex } from '../src/local/recall-index';
import { syncOnce } from '../src/local/sync';
import { serverWithAgent, tempHome } from './local-helpers';

const t = tempHome('deps');
beforeEach(() => t.setup());
afterEach(() => t.teardown());

const binding = (): Binding => ({ repoRoot: t.repo, project: 'game', profile: { name: 'bot', server: 'http://127.0.0.1:9', kind: 'agent', memberId: 'agent-1', token: 'tok' } });

function entry(id: string, appliesTo: RecallEntry['appliesTo']): RecallEntry {
  return {
    id, projectId: 'p1', version: 1, title: `标题${id}`, summary: '', typeId: 't', appliesTo, likes: 0, quality: 0,
    triggers: { files: [], errorSignatures: [], keywords: [] },
  };
}

function index(entries: RecallEntry[]): RecallIndex {
  const idx = RecallIndex.load('game');
  idx.projectId = 'p1';
  idx.apply({ upserts: entries, removed: [] });
  idx.save();
  return idx;
}

/** Cocos Creator 3.x 工程：引擎版本写在 package.json 的 creator.version。 */
function writePkg(creator: string | null, deps: Record<string, string> = {}) {
  writeFileSync(join(t.repo, 'package.json'), JSON.stringify({ name: 'game', ...(creator ? { creator: { version: creator } } : {}), dependencies: deps }));
}

function queued(kind: string): any[] {
  try {
    return readdirSync(homePath('queue')).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(homePath('queue'), f), 'utf8'))).filter((x) => x.kind === kind);
  } catch {
    return [];
  }
}

test('installedVersions：读 dependencies / devDependencies（node_modules 安装版本优先）与 Cocos creator.version；satisfies 容错', () => {
  writeFileSync(join(t.repo, 'package.json'), JSON.stringify({ creator: { version: '3.7.2' }, dependencies: { lodash: '^4.17.0' }, devDependencies: { typescript: '~5.4.2', weird: 'github:x/y' } }));
  mkdirSync(join(t.repo, 'node_modules/lodash'), { recursive: true });
  writeFileSync(join(t.repo, 'node_modules/lodash/package.json'), JSON.stringify({ version: '4.17.21' }));
  expect(installedVersions(t.repo)).toEqual({ 'cocos-creator': '3.7.2', lodash: '4.17.21', typescript: '5.4.2' });
  expect(satisfies('3.7.2', '3.7.x')).toBe(true);
  expect(satisfies('3.8.0', '3.7.x')).toBe(false);
  expect(satisfies('3.8.0', 'not a range ###')).toBe(false);
  writeFileSync(join(t.repo, 'package.json'), '{ broken');
  expect(installedVersions(t.repo)).toEqual({});
});

test('首次同步只写快照，不上报', () => {
  writePkg('3.7.2');
  const idx = index([entry('m1', [{ pkg: 'cocos-creator', range: '3.7.x' }])]);
  expect(detectUpgrades(binding(), idx)).toEqual({ changed: [], reported: [] });
  expect(JSON.parse(readFileSync(homePath('cache', 'game', 'deps.json'), 'utf8')).versions).toEqual({ 'cocos-creator': '3.7.2' });
  expect(queued('event')).toHaveLength(0);
});

test('cocos-creator 3.7.2 → 3.8.0，记忆适用 3.7.x → 上报一次且 reason=upgrade；再同步不重复', () => {
  writePkg('3.7.2', { lodash: '4.17.21' });
  const idx = index([
    entry('m1', [{ pkg: 'cocos-creator', range: '3.7.x' }]),
    entry('m2', [{ pkg: 'cocos-creator', range: '>=3.0.0' }]),
    entry('m3', [{ pkg: 'lodash', range: '4.x' }]),
    entry('m4', []),
  ]);
  detectUpgrades(binding(), idx);
  writePkg('3.8.0', { lodash: '4.17.21' });
  const r = detectUpgrades(binding(), idx);
  expect(r.changed).toEqual([{ pkg: 'cocos-creator', from: '3.7.2', to: '3.8.0' }]);
  expect(r.reported).toEqual(['m1']);
  const events = queued('event');
  expect(events).toHaveLength(1);
  expect(events[0].body).toEqual({ type: 'version-mismatch', memoryId: 'm1', payload: { pkg: 'cocos-creator', from: '3.7.2', to: '3.8.0', range: '3.7.x', reason: 'upgrade' } });
  expect(events[0].scope).toBe('bot');
  expect(detectUpgrades(binding(), idx)).toEqual({ changed: [], reported: [] });
  expect(queued('event')).toHaveLength(1);
});

test('升级后仍满足范围 → 不上报；新加的依赖 from 为 null', () => {
  writePkg('3.7.2');
  const idx = index([entry('m1', [{ pkg: 'cocos-creator', range: '3.7.x' }]), entry('m2', [{ pkg: 'lodash', range: '^4.0.0' }])]);
  detectUpgrades(binding(), idx);
  writePkg('3.7.5', { lodash: '4.17.21' });
  const r = detectUpgrades(binding(), idx);
  expect(r.changed).toEqual([{ pkg: 'cocos-creator', from: '3.7.2', to: '3.7.5' }, { pkg: 'lodash', from: null, to: '4.17.21' }]);
  expect(r.reported).toEqual([]);
  expect(queued('event')).toHaveLength(0);
});

test('syncOnce 末尾检测依赖升级，并立即把版本不符上报给服务端（触发复审）', async () => {
  const ctx = await serverWithAgent(t.repo);
  try {
    const sys = { kind: 'system-ai', role: 'reviewer' } as const;
    const { insertMemory } = await import('../../server/src/memories/store');
    const { newMemory } = await import('../../server/test/helpers');
    const m = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { appliesTo: [{ pkg: 'cocos-creator', range: '3.7.x' }] }), sys);
    writePkg('3.7.2');
    await syncOnce(ctx.binding);
    expect(ctx.s.db.query("select count(*) n from events where type = 'version-mismatch'").get()).toEqual({ n: 0 });
    writePkg('3.8.0');
    await syncOnce(ctx.binding);
    const ev = ctx.s.db.query("select * from events where type = 'version-mismatch' and memory_id = ?").get(m.id) as any;
    expect(ev).toBeTruthy();
    expect(JSON.parse(ev.payload)).toMatchObject({ pkg: 'cocos-creator', from: '3.7.2', to: '3.8.0', range: '3.7.x', reason: 'upgrade' });
    const run = ctx.s.db.query("select * from review_runs where kind = 'trigger' and memory_id = ?").get(m.id) as any;
    expect(JSON.parse(run.scope).reason).toContain('cocos-creator 3.7.2 → 3.8.0');
    expect(queued('event')).toHaveLength(0);
  } finally {
    ctx.s.stop();
  }
});
