#!/usr/bin/env bun
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { Api, ApiError, ApiUnavailable, MODEL_CALL_TIMEOUT_MS } from './api/client';
import { bindingDirFor, readBindingFile, resolveBinding, writeBinding } from './config/binding';
import { matriarchHome } from './config/home';
import { getProfile, loadProfiles, saveProfile } from './config/profiles';

export interface CliIo {
  cwd: string;
  out(line: string): void;
  err(line: string): void;
  readSecret?(prompt: string): Promise<string>;
  choose?(question: string, options: string[]): Promise<string>;
  /** 是 / 否确认；未注入时从标准输入读一行。 */
  confirm?(question: string): Promise<boolean>;
}

export type Command = (args: string[], io: CliIo) => Promise<number>;

/** 后续任务注册的子命令（capture、search、hook、mcp、web…）。 */
export const extraCommands = new Map<string, Command>();

const HELP = `用法：matriarch <命令>

  login --server <地址> --name <账号> [--profile <档案名>]   人类登录，保存档案
  profile add --name <档案名> --token <令牌> --server <地址>   保存 Agent 档案
  profile list                                                列出档案
  bind --project <项目代码> --profile <档案名>                 绑定当前仓库
  status                                                      查看绑定与连接状态
  capture --uncommitted|--commit [sha]|--range a..b [--session <id>] [--action share|personal|discard]
                                                              从改动创建记忆（预览后选择；--action 用于脚本）
  sessions                                                    列出本仓库的 Agent 会话
  import [--docs] [--git <N>] [--agent-memory <路径>] [--dry-run] [--yes]
                                                              冷启动导入：仓库文档、最近 N 个修复提交（默认 50）、
                                                              本地 Agent 记忆（只读）；都走标准流水线，先显示预计调用次数
  personal [share <文件>]                                     个人记忆（仅本机）
  inbox [save <消息ID>]                                       消息中心；退回的候选可存为个人记忆
  events [--type <类型>] [--all]                              列出本项目待处理事件（维护者）
  events resolve <事件ID> approve|reject|dismiss|recycle|note [--note <说明>]
  review start [--ids a,b] [--health-below N]                 让整理 AI 复审（先显示预计模型调用次数）
  review proposals [--all]                                    列出整理 AI 的待确认建议（维护者）
  review apply|reject <建议ID> [--note <说明>]                 确认执行或拒绝一条建议
                                                              处理事件
  sync                                                        立即同步（上传读取记录与会话报告，更新本地召回索引与消息）
  submit-diff --base <sha> --head <sha>                       CI 兜底提交（环境变量档案）
  install claude|codex|gemini|cursor|vscode [--as <档案名>] [--project <代码>]
                                                              在项目级配置中接入 Agent 工具（MCP、hook、入口规则）
  install --list                                              列出支持的工具与召回级别（hook / rules）
  uninstall claude|codex|gemini|cursor|vscode                 移除接入
  ui [--port <端口>] [--no-open] [--profile <人类档案>]        打开本地网页（仅本机 127.0.0.1，以人类身份）
  mcp                                                         启动 MCP 服务（stdio，供 Agent 工具调用）
  check [--ci] [--rules <文件>] [--budget <毫秒>] [文件…]     用检查规则检出已知的坑（--rules 离线使用导出文件；预算默认 2 秒，--ci 默认 120 秒）
                                                              --ci 退出码：0 扫完无命中，1 有命中，2 用法或规则文件错误，3 未扫完（超出预算）
  rules export [--out .matriarch/rules.json]                  导出本项目的检查规则与人类确认的误报位置，供 CI 使用
  mirror status                                               查看本项目记忆 Git 镜像状态（只读；设置在管理后台）`;

function opts(args: string[], spec: Record<string, { type: 'string' | 'boolean' }>) {
  return parseArgs({ args, options: spec, allowPositionals: true, strict: false }).values as Record<string, string | boolean | undefined>;
}

/** 终端无回显读取密码；非终端时读一行 stdin。 */
export async function readSecretTty(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
  const out = rl as unknown as { _writeToOutput?: (s: string) => void };
  if (process.stdin.isTTY) {
    process.stdout.write(prompt);
    out._writeToOutput = () => {};
  }
  return new Promise((resolve) => {
    rl.question(process.stdin.isTTY ? '' : prompt, (answer) => {
      rl.close();
      if (process.stdin.isTTY) process.stdout.write('\n');
      resolve(answer);
    });
  });
}

function describeError(err: unknown): string {
  if (err instanceof ApiUnavailable) return `服务端不可达：${err.message}`;
  if (err instanceof ApiError) return `${err.code}：${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

const commands: Record<string, Command> = {
  async login(args, io) {
    const o = opts(args, { server: { type: 'string' }, name: { type: 'string' }, profile: { type: 'string' } });
    if (typeof o.server !== 'string' || typeof o.name !== 'string') {
      io.err('需要 --server 与 --name');
      return 2;
    }
    const password = process.env.MATRIARCH_PASSWORD ?? (await (io.readSecret ?? readSecretTty)('密码：'));
    try {
      const res = await new Api({ server: o.server, token: '' }).post<{ token: string; member: { id: string; kind: 'human' | 'agent' } }>('/auth/login', { name: o.name, password });
      const name = typeof o.profile === 'string' ? o.profile : 'me';
      saveProfile({ name, server: o.server, kind: res.member.kind, memberId: res.member.id, token: res.token });
      io.out(`已登录，档案「${name}」已保存到 ${matriarchHome()}`);
      return 0;
    } catch (err) {
      io.err(`登录失败：${describeError(err)}`);
      return 1;
    }
  },

  async profile(args, io) {
    const [sub, ...rest] = args;
    if (sub === 'list') {
      const ps = Object.values(loadProfiles());
      if (ps.length === 0) io.out('还没有档案。用 matriarch login 或 matriarch profile add 添加。');
      for (const p of ps) io.out(`${p.name}\t${p.kind === 'agent' ? 'Agent' : '人类'}\t${p.server}`);
      return 0;
    }
    if (sub === 'add') {
      const o = opts(rest, { name: { type: 'string' }, token: { type: 'string' }, server: { type: 'string' } });
      if (typeof o.name !== 'string' || typeof o.token !== 'string' || typeof o.server !== 'string') {
        io.err('需要 --name、--token 与 --server');
        return 2;
      }
      try {
        const me = await new Api({ server: o.server, token: o.token }).get<{ member: { id: string; kind: 'human' | 'agent'; name: string } }>('/me');
        saveProfile({ name: o.name, server: o.server, kind: me.member.kind, memberId: me.member.id, token: o.token });
        io.out(`档案「${o.name}」已保存（${me.member.name}）`);
        return 0;
      } catch (err) {
        io.err(`保存失败：${describeError(err)}`);
        return 1;
      }
    }
    io.err(HELP);
    return 2;
  },

  async bind(args, io) {
    const o = opts(args, { project: { type: 'string' }, profile: { type: 'string' } });
    if (typeof o.project !== 'string' || typeof o.profile !== 'string') {
      io.err('需要 --project 与 --profile');
      return 2;
    }
    if (!getProfile(o.profile)) {
      io.err(`档案「${o.profile}」不存在，先用 matriarch profile list 查看`);
      return 1;
    }
    const file = writeBinding(bindingDirFor(io.cwd), { project: o.project, profile: o.profile });
    io.out(`已绑定：${file}`);
    return 0;
  },

  async capture(args, io) {
    return (await import('./capture/capture-cmd')).captureCommand(args, io);
  },

  async import(args, io) {
    return (await import('./import/import-cmd')).importCommand(args, io);
  },

  async check(args, io) {
    return (await import('./check/rules-cmd')).checkCommand(args, io);
  },

  async rules(args, io) {
    return (await import('./check/rules-cmd')).rulesCommand(args, io);
  },

  async 'submit-diff'(args, io) {
    return (await import('./capture/submit-diff-cmd')).submitDiffCommand(args, io);
  },

  async sessions(_args, io) {
    const b = resolveBinding(io.cwd);
    if (!b) {
      io.err('当前目录未绑定项目');
      return 1;
    }
    const { listSessions } = await import('./capture/sessions');
    const list = listSessions(b.repoRoot);
    if (list.length === 0) io.out('没有找到本仓库的会话记录。');
    for (const x of list.slice(0, 20)) io.out(`${x.id}\t${x.tool}\t${x.at.slice(0, 16)}\t${x.turns} 轮\t${x.title}`);
    return 0;
  },

  async personal(args, io) {
    const b = resolveBinding(io.cwd);
    if (!b) {
      io.err('当前目录未绑定项目');
      return 1;
    }
    const { PersonalStore } = await import('./personal/store');
    if (args[0] === 'share' && args[1]) {
      const { RecallIndex } = await import('./local/recall-index');
      const { resolveProjectId } = await import('./local/sync');
      try {
        const api = new Api(b.profile, { timeoutMs: MODEL_CALL_TIMEOUT_MS });
        const projectId = await resolveProjectId(api, RecallIndex.load(b.project));
        const r = await PersonalStore.share(b.project, args[1], { repoRoot: b.repoRoot, api, projectId });
        io.out(JSON.stringify(r));
        return 0;
      } catch (err) {
        io.err(`共享失败：${describeError(err)}`);
        return 1;
      }
    }
    for (const m of PersonalStore.list(b.project)) io.out(`${m.file}\t${m.title}`);
    return 0;
  },

  async inbox(args, io) {
    const b = resolveBinding(io.cwd);
    const { loadInbox } = await import('./local/sync');
    const items = loadInbox().filter((n) => !b || (n.profile === b.profile.name && n.project === b.project));
    if (args[0] === 'save' && args[1]) {
      const n = items.find((x) => x.id === args[1]);
      if (!n || !b) {
        io.err('找不到这条消息');
        return 1;
      }
      try {
        const { saveReturnedAsPersonal } = await import('./personal/store');
        io.out(`已存为个人记忆：${saveReturnedAsPersonal(b.project, n).file}`);
        return 0;
      } catch (err) {
        io.err(describeError(err));
        return 1;
      }
    }
    if (items.length === 0) io.out('没有消息。');
    for (const n of items.slice(-30).reverse()) io.out(`${n.id}\t${n.createdAt.slice(0, 16)}\t${n.kind}\t${n.payload?.title ?? n.payload?.candidate?.title ?? n.payload?.command ?? ''}`);
    return 0;
  },

  async install(args, io) {
    const { AGENT_TOOLS, agentTool } = await import('./install/tools');
    if (args[0] === '--list') {
      for (const x of AGENT_TOOLS) io.out(`${x.name}\t${x.level}\t${x.label}：${x.detail}`);
      return 0;
    }
    const tool = args[0];
    const spec = agentTool(tool);
    if (!spec) {
      io.err(`用法：matriarch install ${AGENT_TOOLS.map((x) => x.name).join('|')} [--as <档案名>] [--project <代码>]；matriarch install --list`);
      return 2;
    }
    const o = opts(args.slice(1), { as: { type: 'string' }, project: { type: 'string' } });
    const repoRoot = bindingDirFor(io.cwd);
    const existing = readBindingFile(repoRoot);
    const project = typeof o.project === 'string' ? o.project : existing?.project;
    const profile = typeof o.as === 'string' ? o.as : existing?.profile;
    if (!project || !profile) {
      io.err('需要 --project 与 --as（或先用 matriarch bind 绑定）');
      return 2;
    }
    try {
      writeBinding(repoRoot, { project, profile });
      const files = spec.install(repoRoot);
      io.out(`已接入 ${tool}（项目 ${project}，身份 ${profile}，召回级别 ${spec.level}）：.matriarch.json、${files.join('、')}`);
      if (!getProfile(profile)) io.out(`注意：档案「${profile}」尚未保存，用 matriarch profile add 保存后生效。`);
      if (spec.notice) io.out(spec.notice);
      return 0;
    } catch (err) {
      io.err(`接入失败：${describeError(err)}`);
      return 1;
    }
  },

  async uninstall(args, io) {
    const { AGENT_TOOLS, agentTool } = await import('./install/tools');
    const tool = args[0];
    const spec = agentTool(tool);
    if (!spec) {
      io.err(`用法：matriarch uninstall ${AGENT_TOOLS.map((x) => x.name).join('|')}`);
      return 2;
    }
    const repoRoot = bindingDirFor(io.cwd);
    try {
      spec.uninstall(repoRoot);
      io.out(`已移除 ${tool} 接入（.matriarch.json 保留）`);
      return 0;
    } catch (err) {
      io.err(`移除失败：${describeError(err)}`);
      return 1;
    }
  },

  async hook(args) {
    const { runHookProcess } = await import('./hooks/entry');
    return runHookProcess(args[0] ?? '', args[1] ?? '');
  },

  async mcp(_args, io) {
    const { runMcp } = await import('./mcp/server');
    await runMcp(io.cwd);
    return await new Promise<number>(() => {}); // stdio 服务常驻，直到进程被关闭
  },

  async ui(args, io) {
    const o = opts(args, { port: { type: 'string' }, 'no-open': { type: 'boolean' }, profile: { type: 'string' } });
    const { startUi } = await import('./ui/server');
    try {
      const ui = await startUi({ cwd: io.cwd, port: o.port === undefined ? undefined : Number(o.port), open: !o['no-open'], profile: o.profile as string | undefined });
      io.out(`本地网页：${ui.url}\n（只监听 127.0.0.1；按 Ctrl+C 关闭）`);
      return await new Promise<number>((resolve) => process.once('SIGINT', () => { ui.stop(); resolve(0); }));
    } catch (err) {
      io.err(describeError(err));
      return 1;
    }
  },

  async events(args, io) {
    const b = resolveBinding(io.cwd);
    if (!b) {
      io.err('当前目录未绑定项目');
      return 1;
    }
    const o = opts(args, { type: { type: 'string' }, all: { type: 'boolean' }, note: { type: 'string' } });
    const pos = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && ['--type', '--note'].includes(args[i - 1]!)));
    const api = new Api(b.profile, { timeoutMs: 10_000 });
    try {
      if (pos[0] === 'resolve') {
        const [, id, action] = pos;
        const ACTIONS = ['approve', 'reject', 'dismiss', 'recycle', 'note'];
        if (!id || !action || !ACTIONS.includes(action)) {
          io.err(`用法：matriarch events resolve <事件ID> ${ACTIONS.join('|')} [--note <说明>]`);
          return 2;
        }
        await api.post(`/events/${encodeURIComponent(id)}/resolve`, { action, ...(typeof o.note === 'string' ? { note: o.note } : {}) });
        io.out(`已处理事件 ${id}（${action}）`);
        return 0;
      }
      const { RecallIndex } = await import('./local/recall-index');
      const { resolveProjectId } = await import('./local/sync');
      const index = RecallIndex.load(b.project);
      const projectId = await resolveProjectId(api, index);
      index.save();
      const query: Record<string, string> = { project: projectId, ...(o.all ? { open: 'all' } : {}), ...(typeof o.type === 'string' ? { type: o.type } : {}) };
      const { events } = await api.get<{ events: { id: string; type: string; status: string; memoryTitle: string | null; createdAt: string; payload: unknown }[] }>('/events', query);
      if (events.length === 0) {
        io.out(o.all ? '没有事件。' : '没有待处理事件。');
        return 0;
      }
      for (const e of events) {
        const detail = JSON.stringify(e.payload ?? {}).slice(0, 160);
        io.out(`${e.id}  ${e.type}${e.status === 'open' ? '' : `（${e.status}）`}  ${e.createdAt.slice(0, 16).replace('T', ' ')}  ${e.memoryTitle ? `《${e.memoryTitle}》` : ''}\n    ${detail}`);
      }
      return 0;
    } catch (err) {
      io.err(`操作失败：${describeError(err)}`);
      return 1;
    }
  },

  async review(args, io) {
    const b = resolveBinding(io.cwd);
    if (!b) {
      io.err('当前目录未绑定项目');
      return 1;
    }
    const o = opts(args, { all: { type: 'boolean' }, note: { type: 'string' }, ids: { type: 'string' }, 'health-below': { type: 'string' } });
    const pos = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && ['--note', '--ids', '--health-below'].includes(args[i - 1]!)));
    const api = new Api(b.profile, { timeoutMs: 30_000 });
    const usage = () => {
      io.err('用法：matriarch review start [--ids a,b] [--health-below N] | review proposals [--all] | review apply|reject <建议ID> [--note <说明>]');
      return 2;
    };
    try {
      const [sub, id] = pos;
      if (sub === 'start') {
        const { RecallIndex } = await import('./local/recall-index');
        const { resolveProjectId } = await import('./local/sync');
        const { runReview, describeRun } = await import('./api/reviews');
        const index = RecallIndex.load(b.project);
        const projectId = await resolveProjectId(api, index);
        index.save();
        const ids = typeof o.ids === 'string' ? o.ids.split(',').map((x) => x.trim()).filter(Boolean) : undefined;
        const hb = typeof o['health-below'] === 'string' ? Number(o['health-below']) : undefined;
        if (hb !== undefined && !Number.isFinite(hb)) return usage();
        const { run } = await runReview(api, { projectId, ids, healthBelow: hb }, (e) => {
          io.out(`共 ${e.count} 条，预计模型调用 ${e.modelCalls} 次。`);
          return true;
        });
        io.out(describeRun(run));
        return run?.status === 'failed' ? 1 : 0;
      }
      if (sub === 'apply' || sub === 'reject') {
        if (!id) return usage();
        await api.post(`/proposals/${encodeURIComponent(id)}/${sub}`, sub === 'reject' && typeof o.note === 'string' ? { note: o.note } : {});
        io.out(sub === 'apply' ? `已执行建议 ${id}（可在后台撤销）` : `已拒绝建议 ${id}`);
        return 0;
      }
      if (sub !== 'proposals') return usage();
      const { RecallIndex } = await import('./local/recall-index');
      const { resolveProjectId } = await import('./local/sync');
      const index = RecallIndex.load(b.project);
      const projectId = await resolveProjectId(api, index);
      index.save();
      const { proposals } = await api.get<{ proposals: { id: string; kind: string; status: string; reason: string; mustReason: string | null; memories: { title: string }[] }[] }>(
        '/proposals', { project: projectId, ...(o.all ? {} : { status: 'proposed' }) },
      );
      if (proposals.length === 0) {
        io.out('没有待确认的建议。');
        return 0;
      }
      for (const p of proposals) {
        io.out(`${p.id}  ${p.kind}${p.status === 'proposed' ? '' : `（${p.status}）`}  ${p.memories.map((m) => `《${m.title}》`).join(' ← ')}\n    理由：${p.reason}${p.mustReason ? `\n    必须确认：${p.mustReason}` : ''}`);
      }
      return 0;
    } catch (err) {
      io.err(`操作失败：${describeError(err)}`);
      return 1;
    }
  },

  async sync(_args, io) {
    const b = resolveBinding(io.cwd);
    if (!b) {
      io.err('当前目录未绑定项目');
      return 1;
    }
    try {
      const { syncOnce } = await import('./local/sync');
      const r = await syncOnce(b, { timeoutMs: 10_000 });
      io.out(`已同步：${r.changed} 条索引变化，${r.notifications} 条新消息`);
      return 0;
    } catch (err) {
      io.err(`同步失败：${describeError(err)}`);
      return 1;
    }
  },

  async status(_args, io) {
    const b = resolveBinding(io.cwd);
    if (!b) {
      io.out('当前目录未绑定项目。用 matriarch bind --project <代码> --profile <档案名> 绑定。');
      return 0;
    }
    io.out(`项目：${b.project}\n档案：${b.profile.name}（${b.profile.kind === 'agent' ? 'Agent' : '人类'}）\n服务端：${b.profile.server}\n仓库：${b.repoRoot}`);
    try {
      const me = await new Api(b.profile, { timeoutMs: 2000 }).get<{ member: { name: string } }>('/me');
      io.out(`连接：正常（${me.member.name}）`);
    } catch (err) {
      io.out(err instanceof ApiUnavailable ? '连接：服务端不可达（离线模式）' : `连接：${describeError(err)}`);
    }
    return 0;
  },

  async mirror(args, io) {
    return (await import('./mirror-cmd')).mirrorCommand(args, io);
  },
};

export async function main(argv: string[], io: CliIo): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    io.out(HELP);
    return 0;
  }
  const fn = commands[cmd] ?? extraCommands.get(cmd);
  if (!fn) {
    io.err(`未知命令：${cmd}\n\n${HELP}`);
    return 2;
  }
  return fn(rest, io);
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2), {
    cwd: process.cwd(),
    out: (s) => console.log(s),
    err: (s) => console.error(s),
  });
  process.exit(code);
}
