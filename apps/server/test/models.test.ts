import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { ClaudeCliAdapter } from '../src/models/claude-cli';
import { CodexCliAdapter } from '../src/models/codex-cli';
import { FakeAdapter, fakeFromScript } from '../src/models/fake';
import { callJson, parseModelJson } from '../src/models/json';
import { ModelOutputError, type RunResult } from '../src/models/types';
import { api, startTestServer, type TestServer } from './helpers';

const Schema = z.object({ score: z.number(), ok: z.boolean() });
const req = { system: 'sys', user: 'user text', schema: { type: 'object' } };

test('parseModelJson 解析 ```json 围栏与前后说明文字', () => {
  expect(parseModelJson('```json\n{"score": 90, "ok": true}\n```', Schema)).toEqual({ score: 90, ok: true });
  expect(parseModelJson('好的，结果如下：\n{"score": 1, "ok": false}\n以上。', Schema)).toEqual({ score: 1, ok: false });
  expect(parseModelJson('{"score": 2, "ok": true, "note": "含 } 花括号的字符串"}', Schema)).toEqual({ score: 2, ok: true });
});

test('parseModelJson 字段缺失或非 JSON 抛 ModelOutputError', () => {
  expect(() => parseModelJson('{"score": 90}', Schema)).toThrow(ModelOutputError);
  expect(() => parseModelJson('I cannot do that', Schema)).toThrow(ModelOutputError);
  expect(() => parseModelJson('', Schema)).toThrow(ModelOutputError);
});

test('callJson 前两次垃圾、第三次正确时成功；三次都垃圾时抛错', async () => {
  const ok = new FakeAdapter(['garbage', '{"score":1}', '{"score": 88, "ok": true}']);
  expect(await callJson(ok, req, Schema)).toEqual({ score: 88, ok: true });
  expect(ok.requests).toHaveLength(3);
  const bad = new FakeAdapter(['x', 'y', 'z']);
  await expect(callJson(bad, req, Schema)).rejects.toBeInstanceOf(ModelOutputError);
});

test('callJson 适配器抛错也会重试', async () => {
  let n = 0;
  const flaky = new FakeAdapter([() => { n += 1; if (n < 2) throw new Error('spawn failed'); return '{"score":5,"ok":true}'; }]);
  expect(await callJson(flaky, req, Schema)).toEqual({ score: 5, ok: true });
});

test('fake 脚本按 match 选择响应', () => {
  const dir = resolve('temp/fake-models-test');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'gen.json'), JSON.stringify([
    { match: 'TopBar', response: { worth: true } },
    { response: { worth: false } },
  ]));
  const a = fakeFromScript(dir, 'gen');
  return Promise.all([a.complete({ ...req, user: 'fix TopBar.ts' }), a.complete(req)]).then(([x, y]) => {
    expect(JSON.parse(x)).toEqual({ worth: true });
    expect(JSON.parse(y)).toEqual({ worth: false });
  });
});

test('fake 脚本：响应里的 {{id:标题}} 换成提示中该标题记忆的 id（### 记忆 / ### 相似 块）；找不到时原样保留', async () => {
  const dir = resolve('temp/fake-models-test');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'cur.json'), JSON.stringify([
    { match: '甲', response: { suggestions: [{ kind: 'merge', ids: ['{{id:标题甲}}', '{{id:标题乙}}', '{{id:不存在}}'], reason: '合并 {{id:标题甲}}' }] } },
  ]));
  const block = (label: string, id: string, title: string) => `### ${label} ${id}\n${JSON.stringify({ type: 'x', title, body: { problem: 'p' } }, null, 2)}`;
  const user = ['## 本批记忆（1 条）', block('记忆', 'id-a1', '标题甲'), '## 相似记忆', block('相似', 'id-b2', '标题乙')].join('\n\n');
  const out = JSON.parse(await fakeFromScript(dir, 'cur').complete({ ...req, user }));
  expect(out.suggestions[0].ids).toEqual(['id-a1', 'id-b2', '{{id:不存在}}']);
  expect(out.suggestions[0].reason).toBe('合并 id-a1');
});

test('claude-cli 参数：无会话持久化、无工具、不加载用户设置与 MCP，空目录运行', async () => {
  let seen: { cmd: string[]; cwd: string; env: Record<string, string | undefined> } | null = null;
  const run = async (cmd: string[], opts: { cwd: string; env: Record<string, string | undefined>; stdin?: string }): Promise<RunResult> => {
    seen = { cmd, cwd: opts.cwd, env: opts.env };
    return { code: 0, stdout: JSON.stringify({ result: '{"score":1,"ok":true}' }), stderr: '' };
  };
  const a = new ClaudeCliAdapter({ kind: 'claude-cli', model: 'opus' }, resolve('temp/model-tmp'), run);
  expect(await a.complete(req)).toBe('{"score":1,"ok":true}');
  const cmd = seen!.cmd;
  expect(cmd).toContain('--no-session-persistence');
  expect(cmd[cmd.indexOf('--tools') + 1]).toBe('');
  expect(cmd[cmd.indexOf('--setting-sources') + 1]).toBe('');
  expect(cmd).toContain('--strict-mcp-config');
  expect(cmd).toContain('-p');
  expect(cmd[cmd.indexOf('--model') + 1]).toBe('opus');
  expect(seen!.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
  expect(seen!.cwd).toContain('model-tmp');
});

test('codex-cli 参数：ephemeral、只读沙箱、输出到文件', async () => {
  let seen: string[] = [];
  const run = async (cmd: string[], opts: { cwd: string; stdin?: string }): Promise<RunResult> => {
    seen = cmd;
    const out = cmd[cmd.indexOf('-o') + 1]!;
    writeFileSync(out, '{"score":2,"ok":true}');
    expect(opts.stdin).toContain('user text');
    return { code: 0, stdout: '', stderr: '' };
  };
  const a = new CodexCliAdapter({ kind: 'codex-cli', binary: '/bin/codex' }, resolve('temp/model-tmp'), run);
  expect(await a.complete(req)).toBe('{"score":2,"ok":true}');
  expect(seen[0]).toBe('/bin/codex');
  expect(seen).toContain('--ephemeral');
  expect(seen).toContain('--skip-git-repo-check');
  expect(seen[seen.indexOf('-s') + 1]).toBe('read-only');
  expect(seen).toContain('--output-schema');
  expect(a.label).toContain('上下文可能不干净');
});

test('命令行退出码非 0 时抛错', async () => {
  const run = async (): Promise<RunResult> => ({ code: 1, stdout: '', stderr: 'not logged in' });
  const a = new ClaudeCliAdapter({ kind: 'claude-cli' }, resolve('temp/model-tmp'), run);
  await expect(a.complete(req)).rejects.toThrow('not logged in');
});

let s: TestServer;
afterEach(() => s?.stop());

test('GET /models 不回显密钥；PUT 需要 admin.models', async () => {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const put = await admin.put('/models', { generator: { kind: 'anthropic-api', model: 'claude-opus-5-5', apiKey: 'sk-secret-123', baseUrl: 'https://relay.example' } });
  expect(put.status).toBe(200);
  const got = await admin.get('/models');
  expect(got.body.models.generator.apiKey).toBe('••••');
  expect(JSON.stringify(got.body)).not.toContain('sk-secret-123');
  // 不带新密钥再保存时保留原密钥
  await admin.put('/models', { generator: { kind: 'anthropic-api', model: 'claude-opus-5-5', apiKey: '••••', baseUrl: 'https://relay.example' } });
  const row = s.db.query("select config from model_configs where role = 'generator'").get() as any;
  expect(JSON.parse(row.config).apiKey).toBe('sk-secret-123');
  await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' });
  expect((await api(s, await s.login('A', 'pass-a')).put('/models', {})).status).toBe(403);
});

test('POST /models/test：调用一次小请求，返回是否成功、耗时与回复；未配置返回 ok=false', async () => {
  const fake = new FakeAdapter(['OK']);
  s = await startTestServer({ models: { has: (r: string) => r === 'reviewer', get: () => fake } as any });
  const admin = api(s, await s.login('admin', '7410'));
  const ok = await admin.post('/models/test', { role: 'reviewer' });
  expect(ok.status).toBe(200);
  expect(ok.body).toMatchObject({ ok: true, reply: 'OK', label: fake.label });
  expect(typeof ok.body.ms).toBe('number');
  expect(fake.requests[0]!.user).toContain('OK');
  const missing = await admin.post('/models/test', { role: 'generator' });
  expect(missing.body.ok).toBe(false);
  expect(missing.body.message).toBeTruthy();
});

test('改了 baseUrl 必须重新填写密钥（防止把原密钥发到新地址）', async () => {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  await admin.put('/models', { generator: { kind: 'anthropic-api', apiKey: 'sk-secret-123', baseUrl: '' } });
  const r = await admin.put('/models', { generator: { kind: 'anthropic-api', apiKey: '••••', baseUrl: 'https://evil.example' } });
  expect(r.status).toBe(422);
  const row = s.db.query("select config from model_configs where role = 'generator'").get() as any;
  expect(JSON.parse(row.config).baseUrl ?? '').toBe('');
});
