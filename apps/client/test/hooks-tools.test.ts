import { afterEach, beforeEach, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { RecallEntry } from '@matriarch/shared/types';
import { saveProfile } from '../src/config/profiles';
import { writeBinding } from '../src/config/binding';
import { homePath } from '../src/config/home';
import { handleHook } from '../src/hooks/entry';
import * as cursor from '../src/hooks/cursor';
import * as gemini from '../src/hooks/gemini';
import { loadState } from '../src/hooks/state';
import { RecallIndex } from '../src/local/recall-index';
import { tempHome } from './local-helpers';

const t = tempHome('hooks-tools');
beforeEach(() => {
  t.setup();
  saveProfile({ name: 'bot', server: 'http://127.0.0.1:9', kind: 'agent', memberId: 'agent-1', token: 'tok' });
  writeBinding(t.repo, { project: 'game', profile: 'bot' });
});
afterEach(() => t.teardown());

function entry(id: string, o: Partial<RecallEntry> = {}): RecallEntry {
  return {
    id, projectId: 'p1', version: 1, title: `标题${id}`, summary: `摘要${id}`, typeId: 't', appliesTo: [], likes: 0, quality: 0,
    triggers: { files: [], errorSignatures: [], keywords: [] }, ...o,
  };
}
function seedIndex(entries: RecallEntry[]) {
  const idx = RecallIndex.load('game');
  idx.projectId = 'p1';
  idx.apply({ upserts: entries, removed: [] });
  idx.save();
}
function queued(kind: string): any[] {
  try {
    const dir = homePath('queue');
    return readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8'))).filter((x) => x.kind === kind);
  } catch {
    return [];
  }
}
const ctxOf = (out: string) => (out ? JSON.parse(out).hookSpecificOutput?.additionalContext ?? '' : '');

// ---- Gemini CLI：输入与 Claude 同形（session_id / cwd / hook_event_name / tool_name / tool_input / tool_response） ----

const gem = (event: string, input: Record<string, unknown>) =>
  handleHook('gemini', event, { session_id: 'G1', cwd: t.repo, hook_event_name: event, timestamp: '2026-11-29T00:00:00Z', ...input });

test('gemini 事件映射：SessionStart / BeforeAgent / AfterTool(改文件|shell) / SessionEnd', () => {
  const cwd = t.repo;
  expect(gemini.toInternal('SessionStart', {}, cwd)).toEqual({ kind: 'session-start' });
  expect(gemini.toInternal('BeforeAgent', { prompt: '修顶栏' }, cwd)).toEqual({ kind: 'prompt', text: '修顶栏' });
  expect(gemini.toInternal('AfterTool', { tool_name: 'write_file', tool_input: { file_path: 'src/a.ts', content: 'x' } }, cwd)).toEqual({ kind: 'pre-edit', paths: [join(cwd, 'src/a.ts')] });
  expect(gemini.toInternal('AfterTool', { tool_name: 'replace', tool_input: { file_path: join(cwd, 'b.ts'), old_string: 'a', new_string: 'b' } }, cwd)).toEqual({ kind: 'pre-edit', paths: [join(cwd, 'b.ts')] });
  expect(gemini.toInternal('AfterTool', gemini.normalize('AfterTool', { tool_name: 'run_shell_command', tool_input: { command: 'npm test' }, tool_response: { llmContent: 'boom\nExit Code: 1' } }), cwd)).toEqual({ kind: 'post-tool', output: 'boom\nExit Code: 1' });
  expect(gemini.toInternal('AfterTool', { tool_name: 'read_file', tool_input: { file_path: 'a' } }, cwd)).toBeNull();
  expect(gemini.toInternal('SessionEnd', { reason: 'exit' }, cwd)).toEqual({ kind: 'session-end' });
  expect(gemini.toInternal('BeforeModel', {}, cwd)).toBeNull();
  expect(gemini.canInject('BeforeAgent')).toBe(true);
  expect(gemini.canInject('SessionEnd')).toBe(false);
});

test('gemini BeforeAgent：提示词命中关键词 → additionalContext（hookEventName=BeforeAgent），读取记录 tool=gemini-cli', async () => {
  seedIndex([entry('k1', { title: '安全区适配', triggers: { files: [], errorSignatures: [], keywords: ['刘海'] } })]);
  const out = await gem('BeforeAgent', { prompt: '帮我修一下刘海屏上顶栏的问题' });
  expect(JSON.parse(out).hookSpecificOutput.hookEventName).toBe('BeforeAgent');
  expect(ctxOf(out)).toContain('安全区适配');
  expect(queued('reads')[0].body.entries[0]).toMatchObject({ tool: 'gemini-cli', sessionKey: 'gemini-G1', recallKind: 'prompt' });
});

test('gemini AfterTool(write_file)：改到 triggers.files → 注入"你正在改…"，附在工具结果后', async () => {
  seedIndex([entry('m1', { title: '刘海屏顶栏被遮挡', triggers: { files: ['assets/ui/*.ts'], errorSignatures: [], keywords: [] } })]);
  const out = await gem('AfterTool', { tool_name: 'write_file', tool_input: { file_path: join(t.repo, 'assets/ui/TopBar.ts'), content: '' }, tool_response: { llmContent: 'ok' } });
  expect(JSON.parse(out).hookSpecificOutput.hookEventName).toBe('AfterTool');
  expect(ctxOf(out)).toContain('你正在改 assets/ui/TopBar.ts');
  expect(loadState('gemini-G1').files).toEqual(['assets/ui/TopBar.ts']);
});

test('gemini shell 先失败后修好：报错召回 + SessionEnd 上报 failThenFix（SessionEnd 无输出）', async () => {
  const ERR = 'Error: expected 3 calls, received 4';
  seedIndex([entry('e1', { title: '重试次数多一次', triggers: { files: [], errorSignatures: [ERR], keywords: [] } })]);
  const shell = (llmContent: string, extra: Record<string, unknown> = {}) =>
    gem('AfterTool', { tool_name: 'run_shell_command', tool_input: { command: 'npm test' }, tool_response: { llmContent, returnDisplay: llmContent, ...extra } });
  const fail = await shell(`Command: npm test\nDirectory: (root)\nOutput: FAIL x\n    ${ERR}\nError: (none)\nExit Code: 1\nSignal: (none)`);
  expect(ctxOf(fail)).toContain('这个错误团队遇到过');
  await shell('Command: npm test\nOutput: PASS\nExit Code: 0');
  const st = loadState('gemini-G1');
  expect(st.runs.map((r) => r.exitCode)).toEqual([1, 0]);
  expect(await gem('SessionEnd', { reason: 'exit' })).toBe('');
  const reports = queued('report');
  expect(reports).toHaveLength(1);
  expect(reports[0].body).toMatchObject({ tool: 'gemini-cli', sessionKey: 'gemini-G1' });
  expect(reports[0].body.verdict.failThenFix.command).toBe('npm test');
});

test('gemini tool_response 形态容错：字符串、error 对象、无 Exit Code', () => {
  const n = (r: unknown) => gemini.normalize('AfterTool', { tool_name: 'run_shell_command', tool_input: { command: 'ls' }, tool_response: r }).tool_response as any;
  expect(n('plain out')).toEqual({ output: 'plain out', exit_code: 0 });
  expect(n({ llmContent: [{ text: 'a' }, { text: 'b' }] })).toEqual({ output: 'a\nb', exit_code: 0 });
  expect(n({ llmContent: 'x', error: { message: 'failed hard' } })).toEqual({ output: 'x\nfailed hard', exit_code: 1 });
  expect(n({ llmContent: 'Exit Code: 127' })).toEqual({ output: 'Exit Code: 127', exit_code: 127 });
  // 非 shell 工具不改写
  expect(gemini.normalize('AfterTool', { tool_name: 'write_file', tool_response: 'ok' }).tool_response).toBe('ok');
});

// ---- Cursor：conversation_id / workspace_roots；三个事件都不能注入上下文 → 只记录 ----

const cur = (event: string, input: Record<string, unknown>) =>
  handleHook('cursor', event, { conversation_id: 'C1', generation_id: 'g1', hook_event_name: event, workspace_roots: [t.repo], ...input });

test('cursor 输入规范化：conversation_id → session_id，workspace_roots[0] → cwd，afterFileEdit.file_path → tool_input', () => {
  const n = cursor.normalize('afterFileEdit', { conversation_id: 'C9', workspace_roots: ['/w'], file_path: '/w/a.ts', edits: [] });
  expect(n.session_id).toBe('C9');
  expect(n.cwd).toBe('/w');
  expect(n.tool_input).toEqual({ file_path: '/w/a.ts' });
  expect(cursor.toInternal('beforeSubmitPrompt', { prompt: 'hi' }, '/w')).toEqual({ kind: 'prompt', text: 'hi' });
  expect(cursor.toInternal('afterFileEdit', n, '/w')).toEqual({ kind: 'pre-edit', paths: ['/w/a.ts'] });
  expect(cursor.toInternal('stop', { status: 'completed' }, '/w')).toEqual({ kind: 'session-end' });
  expect(cursor.toInternal('beforeShellExecution', { command: 'ls' }, '/w')).toBeNull();
  for (const ev of ['beforeSubmitPrompt', 'afterFileEdit', 'stop']) expect(cursor.canInject(ev)).toBe(false);
});

test('cursor beforeSubmitPrompt：只记录提示词，不召回不登记注入；输出 {continue:true} 放行', async () => {
  seedIndex([entry('k1', { triggers: { files: ['src/a.ts'], errorSignatures: [], keywords: ['刘海'] } })]);
  const out = await cur('beforeSubmitPrompt', { prompt: '修一下刘海屏', attachments: [] });
  expect(JSON.parse(out)).toEqual({ continue: true });
  const st = loadState('cursor-C1');
  expect(st.prompts).toEqual(['修一下刘海屏']);
  expect(st.injectedIds).toEqual([]);
  expect(queued('reads')).toEqual([]);

  expect(await cur('afterFileEdit', { file_path: join(t.repo, 'src/a.ts'), edits: [{ old_string: 'a', new_string: 'b' }] })).toBe('');
  expect(loadState('cursor-C1').files).toEqual(['src/a.ts']);
  expect(loadState('cursor-C1').injectedIds).toEqual([]);
  expect(await cur('stop', { status: 'completed', loop_count: 0 })).toBe('');
  expect(queued('reads')).toEqual([]);
});

test('cursor：不在绑定仓库、缺 conversation_id → 无输出不抛错', async () => {
  expect(await handleHook('cursor', 'afterFileEdit', { conversation_id: 'x', workspace_roots: [t.root], file_path: join(t.root, 'a.ts') })).toBe('');
  expect(await handleHook('cursor', 'stop', { workspace_roots: [t.repo] })).toBe('');
});

test('claude / codex 行为不变：PreToolUse 仍注入', async () => {
  seedIndex([entry('m1', { triggers: { files: ['src/a.ts'], errorSignatures: [], keywords: [] } })]);
  for (const tool of ['claude', 'codex'] as const) {
    const out = await handleHook(tool, 'PreToolUse', { session_id: `S-${tool}`, cwd: t.repo, tool_name: 'Edit', tool_input: { file_path: join(t.repo, 'src/a.ts') } });
    expect(JSON.parse(out).hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse' });
    expect(ctxOf(out)).toContain('标题m1');
  }
  expect(queued('reads').map((q) => q.body.entries[0].tool).sort()).toEqual(['claude-code', 'codex']);
});

test('进程级：hook gemini / hook cursor 接受；未绑定目录退出 0 无输出', async () => {
  for (const [tool, ev, input] of [
    ['gemini', 'BeforeAgent', { session_id: 'x', cwd: t.root, prompt: 'hi' }],
    ['cursor', 'beforeSubmitPrompt', { conversation_id: 'x', workspace_roots: [t.root], prompt: 'hi' }],
  ] as const) {
    const p = Bun.spawn([process.execPath, resolve('apps/client/src/cli.ts'), 'hook', tool, ev], {
      cwd: t.root, stdin: new TextEncoder().encode(JSON.stringify(input)), stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, MATRIARCH_HOME: process.env.MATRIARCH_HOME! },
    });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    expect(code).toBe(0);
    expect(out).toBe('');
  }
});
