import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { dropServer, jsonText, parseJsonConfig, putServer, readJsonConfig } from './json';
import { installRules, matriarchCommand, restoreManaged, rulesOwnedBy, sameJson, uninstallRules, writeManaged } from './rules';

/**
 * Pi（earendil-works/pi，命令 `pi`）项目级接入：.pi/mcp.json、.pi/extensions/matriarch.ts、上下文文件里的规则块。
 *
 * 依据（pi 文档：extensions、mcp、context files）：
 * - MCP（内置）：.pi/mcp.json 的 mcpServers.<名> 为 { command, args, exposure, description }；exposure: "direct" 让工具直接出现在工具列表。
 * - hook：pi 没有命令式 hook 配置，用 TypeScript 扩展（export default (pi) => pi.on(事件, 处理函数)）。
 *   before_agent_start 可返回一条消息注入上下文；tool_result 可改写工具结果（把召回附在后面）；
 *   tool_call 只能拦截 / 改参数，所以改文件召回放在工具完成后；agent_before_settle 可追加提醒并再跑一轮（对应 Stop）。
 * - 上下文文件：每个目录只取 AGENTS.override.md / AGENTS.md / CLAUDE.md 中第一个存在的，
 *   所以规则写进已有的 AGENTS.md，否则已有的 CLAUDE.md，都没有才新建 AGENTS.md（新建会让 CLAUDE.md 失效）。
 * - .pi/ 下的项目配置与扩展需在 pi 中信任该目录后才加载。
 */
const MCP = '.pi/mcp.json';
const EXTENSION = '.pi/extensions/matriarch.ts';

function contextFile(repoRoot: string): string {
  const owned = rulesOwnedBy(repoRoot, 'pi')[0];
  if (owned) return owned;
  if (existsSync(join(repoRoot, 'AGENTS.md'))) return 'AGENTS.md';
  if (existsSync(join(repoRoot, 'CLAUDE.md'))) return 'CLAUDE.md';
  return 'AGENTS.md';
}

export function piExtension(argv: string[]): string {
  return `// 由 matriarch install pi 生成，matriarch uninstall pi 时删除。把 pi 的事件转给 \`matriarch hook pi <事件>\`。
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const MATRIARCH: string[] = ${JSON.stringify(argv)};
const EDIT_TOOLS = new Set(['edit', 'write']);
const SHELL_TOOLS = new Set(['bash']);
const TIMEOUT_MS = 5000;

function hook(event: string, payload: Record<string, unknown>): Promise<any> {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (v: any) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(v);
    };
    let child: any;
    try {
      child = spawn(MATRIARCH[0]!, [...MATRIARCH.slice(1), 'hook', 'pi', event], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      return resolve(null);
    }
    timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, TIMEOUT_MS);
    child.stdout.on('data', (d: unknown) => (out += String(d)));
    child.on('error', () => finish(null));
    child.on('close', () => {
      try {
        finish(out.trim() ? JSON.parse(out) : null);
      } catch {
        finish(null);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ ...payload, hook_event_name: event }));
  });
}

const contextOf = (r: any): string => (typeof r?.hookSpecificOutput?.additionalContext === 'string' ? r.hookSpecificOutput.additionalContext : '');
const textOf = (content: any): string =>
  Array.isArray(content) ? content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\\n') : '';

// pi 的 bash：structuredContent.exit_code；非零时 isError，文本末尾 "Command exited with code N"
function exitCodeOf(e: any, output: string): number {
  const v = e?.structuredContent?.exit_code;
  if (typeof v === 'number') return v;
  const m = /exited with code (-?\\d+)/i.exec(output);
  if (m) return Number(m[1]);
  return e?.isError ? 1 : 0;
}

export default function matriarch(pi: any) {
  let sessionId: string = randomUUID();
  let pending = '';
  const base = (ctx: any) => ({ session_id: sessionId, cwd: typeof ctx?.cwd === 'string' ? ctx.cwd : process.cwd() });

  pi.on('session_start', async (_e: any, ctx: any) => {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (typeof id === 'string' && id) sessionId = id;
    pending = contextOf(await hook('SessionStart', base(ctx)));
  });

  pi.on('before_agent_start', async (e: any, ctx: any) => {
    // 只有用户提示词启动的轮次才按提示词召回（自定义消息启动的轮次没有 prompt）
    const prompt = e?.messageType !== 'custom' && typeof e?.prompt === 'string' ? e.prompt : '';
    const parts = [pending, prompt ? contextOf(await hook('UserPromptSubmit', { ...base(ctx), prompt })) : ''].filter(Boolean);
    pending = '';
    if (!parts.length) return undefined;
    return { message: { customType: 'matriarch', content: parts.join('\\n\\n'), display: false } };
  });

  pi.on('tool_result', async (e: any, ctx: any) => {
    const tool = String(e?.toolName ?? '');
    if (!EDIT_TOOLS.has(tool) && !SHELL_TOOLS.has(tool)) return undefined;
    const payload: Record<string, unknown> = { ...base(ctx), tool_name: tool, tool_input: e?.input ?? {} };
    if (SHELL_TOOLS.has(tool)) {
      const output = textOf(e?.content);
      payload.tool_response = { output, exit_code: exitCodeOf(e, output) };
    }
    const text = contextOf(await hook('PostToolUse', payload));
    if (!text) return undefined;
    // 改写 content 时要带回 structuredContent，否则 pi 会丢掉它
    return { content: [...(Array.isArray(e?.content) ? e.content : []), { type: 'text', text }], ...(e?.structuredContent !== undefined ? { structuredContent: e.structuredContent } : {}) };
  });

  // agent_before_settle：一次运行真正收尾前的最后时机（agent_end 之后还可能重试 / 续跑），可追加消息并再跑一轮
  pi.on('agent_before_settle', async (e: any, ctx: any) => {
    const r = await hook('Stop', { ...base(ctx), stop_hook_active: false });
    if (r?.decision !== 'block' || typeof r.reason !== 'string' || !r.reason) return undefined;
    const entries = Array.isArray(e?.entries) ? e.entries : [];
    return { entries: [...entries, { type: 'custom_message', customType: 'matriarch', content: r.reason, display: true }], continue: true };
  });
}
`;
}

export function installPi(repoRoot: string): string[] {
  const argv = matriarchCommand();
  const m = readJsonConfig(repoRoot, MCP);
  const [command, ...prefix] = argv;
  putServer(m, 'mcpServers', { command, args: [...prefix, 'mcp', '--root', repoRoot], exposure: 'direct', description: 'Matriarch 团队记忆' });
  writeManaged(repoRoot, MCP, jsonText(m));
  writeManaged(repoRoot, EXTENSION, piExtension(argv));
  const rules = contextFile(repoRoot);
  installRules(repoRoot, rules, 'pi');
  return [MCP, EXTENSION, rules];
}

export function uninstallPi(repoRoot: string): void {
  restoreManaged(repoRoot, EXTENSION, () => null, (a, b) => a === b);
  restoreManaged(repoRoot, MCP, (cur) => {
    const o = parseJsonConfig(cur, MCP);
    dropServer(o, 'mcpServers');
    return Object.keys(o).length ? jsonText(o) : null;
  }, sameJson);
  for (const rel of rulesOwnedBy(repoRoot, 'pi')) uninstallRules(repoRoot, rel, 'pi');
}
