import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Memory } from '@matriarch/shared/types';
import { checkEvidence } from '../src/check/evidence';
import { checkVersions } from '../src/check/versions';

const base = resolve('temp/test-repos/check');
const repo = join(base, 'repo');

function git(...args: string[]): string {
  const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { cwd: repo });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function mem(o: Partial<Memory>): Memory {
  return {
    id: 'm1', projectId: 'p', typeId: 't', languageIds: [], tags: [], title: 't', summary: 's',
    body: { problem: '', cause: '', attempts: '', solution: '', verification: 'ok', limits: '' },
    triggers: { files: [], errorSignatures: [], keywords: [] }, appliesTo: [], status: 'active', authorId: 'a', tool: null,
    source: { kind: 'agent', ref: '' }, evidence: [], review: { score: 90, comments: '', model: 'x' }, version: 1, threadId: null,
    mergedInto: null, approvedBy: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), expiresAt: null, ...o,
  };
}
const daysAgo = (d: number) => new Date(Date.now() - d * 86400_000).toISOString();

let featureCommit = '';
beforeAll(() => {
  rmSync(base, { recursive: true, force: true });
  mkdirSync(join(repo, 'src'), { recursive: true });
  git('init', '-q');
  writeFileSync(join(repo, 'src/a.ts'), 'a');
  writeFileSync(join(repo, 'src/gone.ts'), 'g');
  git('add', '.');
  git('commit', '-qm', 'init');
  git('rm', '-q', 'src/gone.ts');
  git('commit', '-qm', 'remove gone');
  git('checkout', '-qb', 'feature');
  writeFileSync(join(repo, 'src/feature.ts'), 'f');
  git('add', '.');
  git('commit', '-qm', 'feature');
  featureCommit = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

test('证据文件存在 → ok', () => {
  expect(checkEvidence(repo, mem({ evidence: [{ path: 'src/a.ts' }] }))).toEqual({ status: 'ok', missing: [] });
});

test('删除并提交 → invalid', () => {
  expect(checkEvidence(repo, mem({ evidence: [{ path: 'src/a.ts' }, { path: 'src/gone.ts' }] }))).toEqual({ status: 'invalid', missing: ['src/gone.ts'] });
});

test('证据在未合并分支：创建 3 天 → pending-merge；15 天 → invalid', () => {
  const ev = [{ path: 'src/feature.ts', commit: featureCommit }];
  expect(checkEvidence(repo, mem({ evidence: ev, createdAt: daysAgo(3) })).status).toBe('pending-merge');
  expect(checkEvidence(repo, mem({ evidence: ev, createdAt: daysAgo(15) })).status).toBe('invalid');
  expect(checkEvidence(repo, mem({ evidence: [{ path: 'src/feature.ts' }], source: { kind: 'agent', ref: featureCommit }, createdAt: daysAgo(3) })).status).toBe('pending-merge');
});

test('来源提交已在主分支而文件不存在 → invalid（即使刚创建）', () => {
  const mainHead = git('rev-parse', 'main');
  expect(checkEvidence(repo, mem({ evidence: [{ path: 'src/gone.ts', commit: mainHead }], createdAt: daysAgo(1) })).status).toBe('invalid');
});

test('证据路径不能逃出仓库', () => {
  expect(checkEvidence(repo, mem({ evidence: [{ path: '../../../etc/passwd' }], createdAt: daysAgo(30) }))).toEqual({ status: 'invalid', missing: ['../../../etc/passwd'] });
});

test('版本：3.8.0 对 range 3.7.x → mismatch；满足 → ok；无 package.json → unknown', () => {
  const m = mem({ appliesTo: [{ pkg: 'cocos', range: '3.7.x' }] });
  expect(checkVersions(repo, m).status).toBe('unknown');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ dependencies: { cocos: '3.8.0' }, devDependencies: { vitest: '^1.2.0' } }));
  const r = checkVersions(repo, m);
  expect(r.status).toBe('mismatch');
  expect(r.details[0]).toContain('3.8.0');
  expect(checkVersions(repo, mem({ appliesTo: [{ pkg: 'vitest', range: '>=1.0.0 <2' }] })).status).toBe('ok');
  expect(checkVersions(repo, mem({ appliesTo: [] })).status).toBe('ok');
  expect(checkVersions(repo, mem({ appliesTo: [{ pkg: 'react', range: '18.x' }] })).status).toBe('unknown');
  writeFileSync(join(repo, 'package.json'), '{oops');
  expect(checkVersions(repo, m).status).toBe('unknown');
  rmSync(join(repo, 'package.json'));
});
