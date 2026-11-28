import { expect, test } from 'bun:test';
import { judgeSession, type SessionTrace, type ToolRun } from '../src/session-judge';
import { entryWith } from './helpers';

const ERR = "TypeError: Cannot read properties of undefined (reading 'updateArea')";
const t = (s: number) => new Date(Date.UTC(2026, 10, 28, 10, 0, s)).toISOString();
const run = (s: number, command: string, exitCode: number | null, output = ''): ToolRun => ({ at: t(s), command, exitCode, output });
const trace = (p: Partial<SessionTrace>): SessionTrace => ({ runs: [], recalls: [], feedback: [], endedNormally: true, ...p });

test('改文件前召回后无报错且正常结束 → 避坑', () => {
  const m = entryWith({ errorSignatures: [ERR], files: ['src/TopBar.ts'] });
  const v = judgeSession(trace({
    recalls: [{ memoryId: m.id, kind: 'pre-edit', reason: '你正在改 src/TopBar.ts', at: t(1) }],
    runs: [run(5, 'npm test', 0, 'all passed')],
  }), [m]);
  expect(v.avoided).toEqual([m.id]);
  expect(v.missed).toEqual([]);
});

test('先报错后召回 → 漏召回，且不算避坑', () => {
  const m = entryWith({ errorSignatures: [ERR] });
  const v = judgeSession(trace({
    runs: [run(3, 'npm test', 1, `${ERR}\n at /x/TopBar.ts:3:4`), run(9, 'npm test', 0, 'ok')],
    recalls: [{ memoryId: m.id, kind: 'on-error', reason: '报错一致', at: t(3) }],
  }), [m]);
  expect(v.missed.map((x) => x.memoryId)).toEqual([m.id]);
  expect(v.missed[0]!.at).toBe(t(3));
  expect(v.avoided).toEqual([]);
});

test('召回后反馈 wrong → 不算避坑', () => {
  const m = entryWith({ files: ['a.ts'] });
  const v = judgeSession(trace({
    recalls: [{ memoryId: m.id, kind: 'pre-edit', reason: '', at: t(1) }],
    feedback: [{ memoryId: m.id, value: 'wrong' }],
  }), [m]);
  expect(v.avoided).toEqual([]);
});

test('无错误特征的记忆：召回 + 有用反馈即避坑，即使会话异常结束', () => {
  const m = entryWith({ files: ['a.ts'] });
  const v = judgeSession(trace({
    endedNormally: false,
    recalls: [{ memoryId: m.id, kind: 'search', reason: '', at: t(1) }],
    feedback: [{ memoryId: m.id, value: 'useful' }],
  }), [m]);
  expect(v.avoided).toEqual([m.id]);
});

test('会话异常结束且无反馈 → 不算避坑', () => {
  const m = entryWith({ files: ['a.ts'] });
  const v = judgeSession(trace({ endedNormally: false, recalls: [{ memoryId: m.id, kind: 'search', reason: '', at: t(1) }] }), [m]);
  expect(v.avoided).toEqual([]);
});

test('npm test 失败后 npm test 成功 → failThenFix', () => {
  const v = judgeSession(trace({ runs: [run(1, 'npm test', 1, 'Error: boom'), run(2, 'npm test', 0, 'ok')] }), []);
  expect(v.failThenFix?.command).toBe('npm test');
  expect(v.failThenFix?.errorText).toContain('boom');
});

test('npm test 失败后 npm run build 成功 → 无 failThenFix', () => {
  const v = judgeSession(trace({ runs: [run(1, 'npm test', 1, 'Error: boom'), run(2, 'npm run build', 0, 'ok')] }), []);
  expect(v.failThenFix).toBeNull();
});

test('同一命令参数中的路径与数字不影响"同一命令"判断', () => {
  const v = judgeSession(trace({
    runs: [run(1, 'bun test /tmp/a/x.test.ts --seed 123', 1, 'error: failed'), run(2, 'bun test /home/b/x.test.ts --seed 456', 0, 'ok')],
  }), []);
  expect(v.failThenFix?.command).toBe('bun test /home/b/x.test.ts --seed 456');
});

test('未被召回的记忆没出现报错 → 既不避坑也不漏召回', () => {
  const m = entryWith({ errorSignatures: [ERR] });
  const v = judgeSession(trace({ runs: [run(1, 'npm test', 0, 'ok')] }), [m]);
  expect(v.avoided).toEqual([]);
  expect(v.missed).toEqual([]);
});

test('会话开始注入的收藏不算避坑（它们没有针对本次操作）', () => {
  const m = entryWith({ errorSignatures: [ERR], files: ['src/TopBar.ts'] });
  const v = judgeSession(trace({
    recalls: [{ memoryId: m.id, kind: 'session-start', reason: '收藏', at: t(1) }],
    runs: [run(5, 'npm test', 0, 'all passed')],
  }), [m]);
  expect(v.avoided).toEqual([]);
  expect(v.missed).toEqual([]);
});

test('漏召回项附带会话上下文（任务描述与改过的文件）；没有上下文时不带', () => {
  const m = entryWith({ errorSignatures: [ERR] });
  const runs = [run(3, 'npm test', 1, ERR)];
  const v = judgeSession(trace({ runs, context: { task: '修一下顶栏', files: ['src/TopBar.ts'] } }), [m]);
  expect(v.missed[0]).toMatchObject({ memoryId: m.id, task: '修一下顶栏', files: ['src/TopBar.ts'] });
  const bare = judgeSession(trace({ runs }), [m]);
  expect(bare.missed[0]!.task).toBeUndefined();
  expect(bare.missed[0]!.files).toBeUndefined();
});
