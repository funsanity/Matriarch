import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fakeFromScript } from '../src/models/fake';
import { validateRule } from '../src/rules/validate';
import { selfTestRule } from '../src/rules/selftest';
import { REVIEW_SCHEMA } from '../src/pipeline/review';
import { genOutput, pipelineServer } from './pipeline-helpers';

const rule = (o: Record<string, unknown> = {}) => ({ kind: 'regex', pattern: '\\.toFixed\\(2\\)', files: ['src/**/*.ts'], message: '金额不要用 toFixed(2)，用整数分', ...o });

const PAY_DIFF = [
  'diff --git a/src/pay.ts b/src/pay.ts',
  '--- a/src/pay.ts',
  '+++ b/src/pay.ts',
  '@@ -1,3 +1,3 @@',
  ' export function total(amount: number) {',
  '-  return amount.toFixed(2);',
  '+  return toCents(amount);',
  ' }',
].join('\n');

test('validateRule：合格规则通过，flags 规范化', () => {
  const r = validateRule(rule({ flags: 'mi' }));
  expect(r.ok).toBe(true);
  if (r.ok) expect(r.rule).toEqual({ kind: 'regex', pattern: '\\.toFixed\\(2\\)', flags: 'im', files: ['src/**/*.ts'], message: '金额不要用 toFixed(2)，用整数分' });
  const r2 = validateRule(rule({ flags: '' }));
  expect(r2.ok && r2.rule.flags).toBeUndefined();
  // 有界量词、字符类里的括号、转义的括号都不是嵌套量词
  for (const p of ['x{1,5}y', '(ab){2}', '[(a+)+]z', '\\(a+\\)+', 'foo(?:Bar)?\\(', '(?:get|set)Item\\(']) expect(validateRule(rule({ pattern: p })).ok).toBe(true);
});

test('validateRule：超长、无法编译、反向引用、嵌套量词、匹配空串、过宽 glob、缺字段 → 拒绝', () => {
  const bad: [Record<string, unknown>, RegExp][] = [
    [rule({ pattern: 'a'.repeat(301) }), /300/],
    [rule({ pattern: '(' }), /编译/],
    [rule({ pattern: '(a)\\1' }), /反向引用/],
    [rule({ pattern: '(?<x>a)\\k<x>' }), /反向引用/],
    [rule({ pattern: '(a+)+$' }), /嵌套量词|回溯/],
    [rule({ pattern: '(a*)*' }), /嵌套量词|回溯/],
    [rule({ pattern: '(a|a)*' }), /嵌套量词|回溯/],
    [rule({ pattern: '(?:\\w+\\s?)+$' }), /嵌套量词|回溯/],
    [rule({ pattern: '((ab)+c){2,}' }), /嵌套量词|回溯/],
    [rule({ pattern: 'x*' }), /空/],
    [rule({ files: ['**/*'] }), /过宽|所有文件/],
    [rule({ files: ['*'] }), /过宽|所有文件/],
    [rule({ files: ['**'] }), /过宽|所有文件/],
    [rule({ files: [] }), /files/],
    [rule({ files: ['../etc/*.conf'] }), /路径/],
    [rule({ flags: 'g' }), /flags/],
    [rule({ kind: 'ast' }), /kind/],
    [rule({ message: ' ' }), /message/],
    [rule({ pattern: '' }), /pattern/],
  ];
  for (const [r, reason] of bad) {
    const v = validateRule(r);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toMatch(reason);
  }
  expect(validateRule(null).ok).toBe(false);
});

test('selfTestRule：命中删除行且不命中新增行 → 通过；只命中新增行 / 两边都命中 / 没命中删除行 / 文件范围不覆盖 → 不通过', async () => {
  expect(await selfTestRule(validated(rule()), PAY_DIFF)).toEqual({ ok: true, reason: '' });
  const onlyAdded = await selfTestRule(validated(rule({ pattern: 'toCents\\(' })), PAY_DIFF);
  expect(onlyAdded.ok).toBe(false);
  expect(onlyAdded.reason).toMatch(/删除/);
  const both = await selfTestRule(validated(rule({ pattern: 'return ' })), PAY_DIFF);
  expect(both.ok).toBe(false);
  expect(both.reason).toMatch(/修复后|新增/);
  const outside = await selfTestRule(validated(rule({ files: ['lib/**/*.js'] })), PAY_DIFF);
  expect(outside.ok).toBe(false);
});

test('selfTestRule：修复只删行时，过宽的规则（命中未改动的上下文行）不通过；没有任何正常代码行可检验 → 不通过', async () => {
  const onlyRemoved = [
    'diff --git a/src/pay.ts b/src/pay.ts',
    '--- a/src/pay.ts',
    '+++ b/src/pay.ts',
    '@@ -1,4 +1,3 @@',
    ' export function total(amount: number) {',
    '-  console.log(amount.toFixed(2));',
    '   return toCents(amount);',
    ' }',
  ].join('\n');
  for (const pattern of [';', '\\w', 'amount']) {
    const r = await selfTestRule(validated(rule({ pattern })), onlyRemoved);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/未改动|上下文/);
  }
  expect(await selfTestRule(validated(rule()), onlyRemoved)).toEqual({ ok: true, reason: '' });
  // 新增行与上下文行都没有：无法检验是否过宽
  const bare = 'diff --git a/src/pay.ts b/src/pay.ts\n--- a/src/pay.ts\n+++ b/src/pay.ts\n@@ -1,1 +0,0 @@\n-  console.log(amount.toFixed(2));';
  const r = await selfTestRule(validated(rule()), bare);
  expect(r.ok).toBe(false);
  expect(r.reason).toMatch(/正常代码|无法/);
});

test('selfTestRule：失控的写法（多项式回溯）在预算内返回不通过，服务端不被卡住', async () => {
  const long = `-${'a'.repeat(5000)}`;
  const diff = `diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,1 +1,1 @@\n${long}\n+ok`;
  const r = validated(rule({ pattern: '.*.*.*.*x' }));
  const t = performance.now();
  const out = await selfTestRule(r, diff, { budgetMs: 300 });
  expect(performance.now() - t).toBeLessThan(1500);
  expect(out.ok).toBe(false);
  expect(out.reason).toMatch(/超时/);
});

function validated(r: unknown) {
  const v = validateRule(r);
  if (!v.ok) throw new Error(v.reason);
  return v.rule;
}

// ---- 流水线：生成起草、自检把关、审查把关 ----

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());

async function setup(checkRule: unknown) {
  ctx = await pipelineServer();
  ctx.models.setGen({ ...genOutput({ path: 'src/pay.ts', title: '金额用整数分计算' }), checkRule });
  return ctx.human('A', 'member');
}

test('生成提示与 schema 带 checkRule；自检通过的规则随记忆保存，审查请求里能看到规则', async () => {
  const a = await setup(rule());
  const r = await ctx.capture(a.bot, { diff: PAY_DIFF });
  expect(r.body.kind).toBe('pending');
  const m = (await ctx.admin.get(`/memories/${r.body.memoryId}`)).body.memory;
  expect(m.checkRule).toMatchObject({ kind: 'regex', pattern: '\\.toFixed\\(2\\)', files: ['src/**/*.ts'] });
  expect(ctx.models.gen.requests[0]!.system).toContain('checkRule');
  expect(JSON.stringify(ctx.models.gen.requests[0]!.schema)).toContain('checkRule');
  expect(ctx.models.rev.requests.at(-1)!.user).toContain('toFixed');
  expect(ctx.models.rev.requests.at(-1)!.system).toContain('检查规则');
  expect((REVIEW_SCHEMA.required as readonly string[]).includes('ruleOk')).toBe(true);
});

test('只命中新增行的规则被丢弃并写进审查意见，记忆照常进入待审核', async () => {
  const a = await setup(rule({ pattern: 'toCents\\(' }));
  const r = await ctx.capture(a.bot, { diff: PAY_DIFF });
  expect(r.body.kind).toBe('pending');
  const m = (await ctx.admin.get(`/memories/${r.body.memoryId}`)).body.memory;
  expect(m.checkRule).toBeNull();
  expect(m.review.comments).toMatch(/检查规则已丢弃/);
  // 被丢弃的规则不交给审查
  expect(ctx.models.rev.requests.at(-1)!.user).not.toContain('toCents\\\\(');
});

test('灾难性回溯写法 (a+)+$ 被拒，记忆照常', async () => {
  const a = await setup(rule({ pattern: '(a+)+$' }));
  const r = await ctx.capture(a.bot, { diff: PAY_DIFF });
  expect(r.body.kind).toBe('pending');
  const m = (await ctx.admin.get(`/memories/${r.body.memoryId}`)).body.memory;
  expect(m.checkRule).toBeNull();
  expect(m.review.comments).toMatch(/检查规则已丢弃.*(嵌套量词|回溯)/);
});

test('审查认为规则不合格（ruleOk=false）→ 去掉规则，记忆照常', async () => {
  const a = await setup(rule());
  ctx.models.setReview({ ruleOk: false, ruleComments: '规则过宽' } as any);
  const r = await ctx.capture(a.bot, { diff: PAY_DIFF });
  expect(r.body.kind).toBe('pending');
  const m = (await ctx.admin.get(`/memories/${r.body.memoryId}`)).body.memory;
  expect(m.checkRule).toBeNull();
  expect(m.review.comments).toMatch(/检查规则已丢弃.*规则过宽/);
});

test('生成 AI 给出格式错误的规则不影响生成；没有规则时一切照旧', async () => {
  const a = await setup({ kind: 'regex', pattern: 5, files: 'x' });
  const r = await ctx.capture(a.bot, { diff: PAY_DIFF });
  expect(r.body.kind).toBe('pending');
  expect((await ctx.admin.get(`/memories/${r.body.memoryId}`)).body.memory.checkRule).toBeNull();
  ctx.models.setGen(genOutput({ path: 'src/pay.ts' }));
  const r2 = await ctx.capture(a.bot, { diff: PAY_DIFF });
  const m2 = (await ctx.admin.get(`/memories/${r2.body.memoryId}`)).body.memory;
  expect(m2.checkRule).toBeNull();
  expect(m2.review.comments).not.toMatch(/检查规则/);
});

test('fake 模型脚本可以给出 checkRule（脚本格式向后兼容，无需改动）', async () => {
  const dir = resolve('temp/server-tests/fake-rule');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'gen.json'), JSON.stringify([{ match: 'toFixed', response: { ...genOutput({ path: 'src/pay.ts' }), checkRule: rule() } }, { response: { worth: false, reasonIfNot: '无' } }]));
  ctx = await pipelineServer();
  const rev = ctx.models.rev;
  ctx.s.deps.models = { has: () => true, get: (role) => (role === 'generator' ? fakeFromScript(dir, 'gen') : rev) };
  const a = await ctx.human('A', 'member');
  const r = await ctx.capture(a.bot, { diff: PAY_DIFF });
  expect(r.body.kind).toBe('pending');
  expect((await ctx.admin.get(`/memories/${r.body.memoryId}`)).body.memory.checkRule.pattern).toBe('\\.toFixed\\(2\\)');
  rmSync(dir, { recursive: true, force: true });
});

test('作者共享时可以改掉或改写规则，仍然经过校验与自检', async () => {
  const a = await setup(rule());
  const d = (await a.client.post('/drafts', { projectId: ctx.project.id, source: { kind: 'web', ref: '' }, tool: null, diff: PAY_DIFF })).body.draft;
  expect(d.candidate.checkRule).toMatchObject({ pattern: '\\.toFixed\\(2\\)' });
  const r = await a.client.post(`/drafts/${d.id}/share`, { edits: { checkRule: rule({ pattern: '(a|a)*b' }) } });
  expect(r.body.kind).toBe('pending');
  const m = (await ctx.admin.get(`/memories/${r.body.memoryId}`)).body.memory;
  expect(m.checkRule).toBeNull();
});
