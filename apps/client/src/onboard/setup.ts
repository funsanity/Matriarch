import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, posix, win32 } from 'node:path';
import type { Member } from '@matriarch/shared/types';
import { VERSION } from '@matriarch/shared/version';
import { Api, ApiError, ApiUnavailable } from '../api/client';
import type { CliIo } from '../cli';
import { matriarchHome } from '../config/home';
import { loadProfiles, saveProfile, type Profile } from '../config/profiles';
import { askLine, describeError, noPasswordHint, normServer, opts, readSecretTty, sameServer } from './io';
import { isPaused, pausedSince, readPathState } from './state';
import { isCompiledBinary, resolveSys, type Sys } from './sys';

export const AGENT_PROFILE = 'agent';
export const HUMAN_PROFILE = 'me';
export const NEXT_STEP = '下一步：cd 你的仓库 && matriarch install';

export interface MeResponse {
  member: Member;
  roles: { projectId: string; code: string; name: string; role: string | null }[];
  ownedAgents: Member[];
}

export const binDir = () => join(matriarchHome(), 'bin');
export const installedBinaryPath = (sys: Pick<Sys, 'platform'>) => join(binDir(), sys.platform === 'win32' ? 'matriarch.exe' : 'matriarch');

export function reinstallCommand(server: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? `irm "${normServer(server)}/install.ps1" | iex` : `curl -fsSL "${normServer(server)}/install.sh" | sh`;
}

/** 人类登录并保存档案；失败时输出中文说明并返回 null。 */
export async function loginProfile(server: string, name: string, profileName: string, io: CliIo): Promise<Profile | null> {
  let password: string | null | undefined = process.env.MATRIARCH_PASSWORD;
  if (password === undefined) {
    // 没有终端（install.sh 的 </dev/null 兜底、Claude Code 的 Bash 工具、ssh、CI）：立即说明，不能卡在“密码：”上
    if (!io.readSecret && !process.stdin.isTTY) {
      io.err(noPasswordHint(server, resolveSys(io.sys).platform));
      return null;
    }
    password = await (io.readSecret ?? readSecretTty)('密码：');
    if (password === null) {
      io.err('未输入密码（输入已结束），已取消登录。');
      return null;
    }
  }
  try {
    const res = await new Api({ server, token: '' }).post<{ token: string; member: { id: string; kind: 'human' | 'agent' } }>('/auth/login', { name, password });
    const p: Profile = { name: profileName, server, kind: res.member.kind, memberId: res.member.id, token: res.token };
    saveProfile(p);
    io.out(`已登录，档案「${profileName}」已保存到 ${matriarchHome()}`);
    return p;
  } catch (err) {
    io.err(`登录失败：${describeError(err)}`);
    return null;
  }
}

/** 列出 Agent 的令牌 id（用于找出刚签发的那一个）；失败返回 null。 */
async function tokenIds(api: Api, agentId: string): Promise<string[] | null> {
  try {
    return (await api.get<{ tokens: { id: string; kind: string }[] }>(`/members/${encodeURIComponent(agentId)}/tokens`)).tokens.filter((t) => t.kind === 'agent').map((t) => t.id);
  } catch {
    return null;
  }
}

export async function setupCommand(args: string[], io: CliIo): Promise<number> {
  const o = opts(args, { server: { type: 'string' }, name: { type: 'string' } });
  return runSetup({ server: typeof o.server === 'string' ? o.server : undefined, name: typeof o.name === 'string' ? o.name : undefined }, io);
}

/** 登录（需要时）→ 确保 agent 档案可用（沿用或签发令牌）→ 体检 → 提示下一步。返回 0 / 1 / 2（用法）。 */
export async function runSetup(o: { server?: string; name?: string }, io: CliIo): Promise<number> {
  const sys = resolveSys(io.sys);
  const profiles = loadProfiles();
  const raw = o.server ?? profiles[HUMAN_PROFILE]?.server ?? profiles[AGENT_PROFILE]?.server;
  if (!raw) {
    io.err('需要 --server <服务端地址>（管理员提供，例如 http://192.168.1.10:8741）');
    return 2;
  }
  const server = normServer(raw);

  // 1. 人类登录
  let me: Profile | null = null;
  let info: MeResponse | null = null;
  const saved = profiles[HUMAN_PROFILE];
  if (saved && saved.kind === 'human' && sameServer(saved.server, server)) {
    try {
      info = await new Api(saved).get<MeResponse>('/me');
      me = saved;
      io.out(`✓ 已登录：${info.member.name}（档案「${HUMAN_PROFILE}」）`);
    } catch (err) {
      if (err instanceof ApiUnavailable) {
        io.err(`服务端不可达（${server}）：请确认地址正确、服务端已启动、网络可达。`);
        return 1;
      }
      io.out('登录已过期，需要重新登录。');
    }
  }
  if (!me) {
    let name = o.name?.trim();
    if (!name) {
      const answer = await askLine(io, '账号：');
      if (answer === null) {
        io.err('需要 --name <账号>（或在终端中运行以便输入账号）');
        return 2;
      }
      name = answer.trim();
      if (!name) {
        io.err('账号不能为空');
        return 2;
      }
    }
    me = await loginProfile(server, name, HUMAN_PROFILE, io);
    if (!me) return 1;
    try {
      info = await new Api(me).get<MeResponse>('/me');
    } catch (err) {
      io.err(`读取账号信息失败：${describeError(err)}`);
      return 1;
    }
  }
  if (!info) return 1;

  // 2. Agent 档案
  const agents = (info.ownedAgents ?? []).filter((a) => !a.disabled);
  const agent = agents.find((a) => a.isDefaultAgent) ?? (agents.length === 1 ? agents[0]! : null);
  if (!agent) {
    io.err(agents.length === 0
      ? '你名下还没有可用的 Agent 成员。请联系管理员在管理后台「成员」页为你创建（或启用）一个 Agent，然后重新运行 matriarch setup。'
      : `你名下有多个 Agent（${agents.map((a) => a.name).join('、')}），但没有默认 Agent。请管理员在后台设置默认 Agent，或用 matriarch profile add --name agent --token <令牌> --server ${server} 手动保存。`);
    return 1;
  }
  const prev = profiles[AGENT_PROFILE];
  let kept = false;
  if (prev && prev.kind === 'agent' && sameServer(prev.server, server) && prev.memberId === agent.id) {
    try {
      kept = (await new Api(prev).get<MeResponse>('/me')).member.id === agent.id;
    } catch {
      kept = false;
    }
  }
  if (kept) io.out(`✓ 沿用已保存的 Agent 档案「${AGENT_PROFILE}」（${agent.name}）`);
  else {
    const label = `matriarch@${sys.hostname}`.slice(0, 64);
    const api = new Api(me);
    try {
      const before = await tokenIds(api, agent.id);
      const { token } = await api.post<{ token: string }>(`/members/${encodeURIComponent(agent.id)}/tokens`, { label });
      const after = before ? await tokenIds(api, agent.id) : null;
      const fresh = after?.filter((id) => !before!.includes(id)) ?? [];
      saveProfile({ name: AGENT_PROFILE, server, kind: 'agent', memberId: agent.id, token, ...(fresh.length === 1 ? { tokenId: fresh[0] } : {}), tokenLabel: label });
      io.out(`✓ 已为 Agent「${agent.name}」签发令牌（标签 ${label}），档案「${AGENT_PROFILE}」已保存`);
    } catch (err) {
      io.err(`签发 Agent 令牌失败：${describeError(err)}`);
      return 1;
    }
  }

  // 3. 体检（只提示，不影响结果）
  io.out('\n体检：');
  const code = await runDoctor(io, { server });
  if (code !== 0) io.out('体检发现需要处理的问题，请按上面的提示修复后运行 matriarch doctor 复查。');
  io.out(`\n${NEXT_STEP}`);
  return 0;
}

// ---------------- doctor ----------------

type Level = 'ok' | 'warn' | 'fail';
interface Check { level: Level; title: string; detail: string; fix?: string }
const SYMBOL: Record<Level, string> = { ok: '✓', warn: '⚠', fail: '✗' };

/** 自动检测的 Agent 工具：PATH 中的命令，或已安装的桌面应用（VS Code 只在显式指定时接入）。顺序即接入顺序。 */
export const DETECTABLE_TOOLS: { tool: string; commands: string[]; apps?: string[] }[] = [
  { tool: 'claude', commands: ['claude'] },
  { tool: 'codex', commands: ['codex'] },
  { tool: 'gemini', commands: ['gemini'] },
  { tool: 'qoder', commands: ['qodercli', 'qoder'], apps: ['Qoder'] },
  { tool: 'dsh', commands: ['dsh'] },
  { tool: 'trae', commands: ['trae', 'trae-cn'], apps: ['Trae', 'Trae CN'] },
  { tool: 'workbuddy', commands: ['workbuddy'], apps: ['WorkBuddy'] },
  { tool: 'pi', commands: ['pi'] },
  { tool: 'cursor', commands: ['cursor'], apps: ['Cursor'] },
];

/** 桌面应用的常见安装位置。 */
function appPaths(sys: Pick<Sys, 'platform' | 'env'>, name: string): string[] {
  if (sys.platform === 'darwin') return ['/Applications', ...(sys.env.HOME ? [posix.join(sys.env.HOME, 'Applications')] : [])].map((d) => posix.join(d, `${name}.app`));
  if (sys.platform === 'win32') return sys.env.LOCALAPPDATA ? [win32.join(sys.env.LOCALAPPDATA, 'Programs', name), win32.join(sys.env.LOCALAPPDATA, 'Programs', name.toLowerCase())] : [];
  return [];
}

/** 本机检测到的 Agent 工具。 */
export function detectAgentTools(sys: Pick<Sys, 'which' | 'exists' | 'platform' | 'env'>): string[] {
  return DETECTABLE_TOOLS.filter((d) => d.commands.some((c) => !!sys.which(c)) || (d.apps ?? []).some((a) => appPaths(sys, a).some((p) => sys.exists(p)))).map((d) => d.tool);
}

/** 检测不到时的提示里列出的工具名。 */
export const DETECTABLE_LABEL = DETECTABLE_TOOLS.map((d) => d.tool).join(' / ');

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

export async function doctorCommand(args: string[], io: CliIo): Promise<number> {
  const o = opts(args, { server: { type: 'string' } });
  return runDoctor(io, { server: typeof o.server === 'string' ? o.server : undefined });
}

export async function runDoctor(io: CliIo, o: { server?: string } = {}): Promise<number> {
  const sys = resolveSys(io.sys);
  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);
  const profiles = loadProfiles();
  const target = installedBinaryPath(sys);
  const self = sys.platform === 'win32' ? `"${target}"` : target;

  // 安装位置与 PATH
  const installed = existsSync(target);
  if (installed) add({ level: 'ok', title: '安装位置', detail: target });
  else add({
    level: 'warn', title: '安装位置', detail: `未安装到 ${target}${isCompiledBinary(sys.execPath) ? '' : '（当前从源码运行）'}`,
    fix: '运行管理员提供的一键安装命令（管理后台「成员」页可复制）',
  });
  const onPath = sys.which('matriarch');
  if (onPath && installed && real(onPath) === real(target)) add({ level: 'ok', title: 'PATH', detail: `matriarch 可直接使用（${dirname(target)}）` });
  else if (onPath && installed) add({ level: 'warn', title: 'PATH', detail: `PATH 中的 matriarch 是 ${onPath}，不是 ${target}`, fix: `删除或移走旧的 ${onPath}，或调整 PATH 顺序` });
  else if (onPath) add({ level: 'ok', title: 'PATH', detail: `matriarch：${onPath}` });
  else if (installed && readPathState()?.bin === dirname(target)) {
    // self-install 已写入 shell 配置 / 用户 PATH，只是当前终端还没重新加载
    add({ level: 'ok', title: 'PATH', detail: `已加入（新开一个终端后可直接用 matriarch；现在可用 ${self}）` });
  } else if (installed) add({ level: 'warn', title: 'PATH', detail: `${dirname(target)} 还不在当前终端的 PATH 中`, fix: `新开一个终端即可；现在可以直接用 ${self}` });

  // 服务端
  const agentProfile = profiles[AGENT_PROFILE] ?? Object.values(profiles).find((p) => p.kind === 'agent') ?? null;
  const human = profiles[HUMAN_PROFILE]?.kind === 'human' ? profiles[HUMAN_PROFILE]! : null;
  const server = o.server ? normServer(o.server) : agentProfile?.server ?? human?.server ?? null;
  let reachable = false;
  if (!server) add({ level: 'fail', title: '服务端', detail: '还没有配置服务端', fix: 'matriarch setup --server <服务端地址> --name <账号>' });
  else {
    try {
      const infoRes = await new Api({ server, token: '' }, { timeoutMs: 4000 }).get<{ version?: unknown }>('/install-info');
      reachable = true;
      add({ level: 'ok', title: '服务端', detail: `${server} 可连接` });
      const v = typeof infoRes?.version === 'string' ? infoRes.version : null;
      if (!v) add({ level: 'warn', title: '服务端版本', detail: '未知（服务端未返回版本）', fix: '请管理员升级服务端' });
      else if (v === VERSION) add({ level: 'ok', title: '服务端版本', detail: `${v}（与员工端一致）` });
      else add({ level: 'warn', title: '服务端版本', detail: `服务端 ${v}，员工端 ${VERSION}，版本不一致`, fix: `重新运行一键安装：${reinstallCommand(server, sys.platform)}` });
    } catch (err) {
      if (err instanceof ApiUnavailable) add({ level: 'fail', title: '服务端', detail: `${server} 不可达`, fix: '确认地址正确、服务端已启动、网络可达（如需公司 VPN 请先连接）' });
      else {
        reachable = true;
        add({ level: 'ok', title: '服务端', detail: `${server} 可连接` });
        add({ level: 'warn', title: '服务端版本', detail: `未知（服务端较旧，没有 /install-info：${err instanceof ApiError ? err.status : '?'}）`, fix: '请管理员升级服务端' });
      }
    }
  }

  // 人类登录（自动选择项目、本地网页需要；不影响 Agent 使用）
  const loginFix = `matriarch login --server ${server ?? '<服务端地址>'} --name <账号>`;
  if (!human) add({ level: 'warn', title: '人类登录', detail: `未登录（档案「${HUMAN_PROFILE}」不存在；自动选择项目与本地网页需要）`, fix: server ? loginFix : 'matriarch setup --server <服务端地址> --name <账号>' });
  else if (reachable) {
    try {
      const r = await new Api(human, { timeoutMs: 4000 }).get<MeResponse>('/me');
      add({ level: 'ok', title: '人类登录', detail: `${r.member.name}（档案「${HUMAN_PROFILE}」）` });
    } catch (err) {
      add(err instanceof ApiError && err.status === 401
        ? { level: 'warn', title: '人类登录', detail: '登录已过期（不影响 Agent 使用）', fix: loginFix }
        : { level: 'warn', title: '人类登录', detail: `无法验证：${describeError(err)}` });
    }
  }

  // Agent 档案（MCP 与 hook 用）
  const setupFix = `matriarch setup${server ? ` --server ${server}` : ' --server <服务端地址>'}`;
  if (!agentProfile) add({ level: 'fail', title: 'Agent 档案', detail: `档案「${AGENT_PROFILE}」未保存`, fix: setupFix });
  else if (reachable) {
    try {
      const r = await new Api(agentProfile, { timeoutMs: 4000 }).get<MeResponse>('/me');
      add({ level: 'ok', title: 'Agent 档案', detail: `「${agentProfile.name}」有效（${r.member.name}）` });
    } catch (err) {
      add(err instanceof ApiError && err.status === 401
        ? { level: 'fail', title: 'Agent 档案', detail: `「${agentProfile.name}」的令牌无效或已被吊销`, fix: `${setupFix}（会重新签发令牌）` }
        : { level: 'warn', title: 'Agent 档案', detail: `无法验证：${describeError(err)}` });
    }
  }

  // 本机环境
  const git = sys.which('git');
  add(git ? { level: 'ok', title: 'git', detail: git } : {
    level: 'warn', title: 'git', detail: '未找到 git',
    fix: sys.platform === 'darwin' ? '运行 xcode-select --install 安装' : sys.platform === 'win32' ? '从 https://git-scm.com 安装 Git for Windows' : '用系统包管理器安装 git（如 sudo apt install git）',
  });
  const tools = detectAgentTools(sys);
  const code = sys.which('code');
  if (tools.length) add({ level: 'ok', title: 'Agent 工具', detail: `检测到 ${tools.join('、')}${code ? '；VS Code（code，需显式 matriarch install vscode）' : ''}` });
  else add({
    level: 'warn', title: 'Agent 工具', detail: `没有检测到 ${DETECTABLE_LABEL}${code ? '（有 VS Code：可用 matriarch install vscode）' : ''}`,
    fix: '安装 Agent 工具后再运行 matriarch install；也可显式指定，例如 matriarch install trae（matriarch install --list 查看全部）',
  });

  // 暂停状态
  if (isPaused()) add({ level: 'warn', title: '运行状态', detail: `已暂停${pausedSince() ? `（${pausedSince()!.slice(0, 16).replace('T', ' ')} 起）` : ''}`, fix: 'matriarch resume' });
  else add({ level: 'ok', title: '运行状态', detail: '运行中' });

  for (const c of checks) io.out(`${SYMBOL[c.level]} ${c.title}：${c.detail}${c.fix ? `\n    修复：${c.fix}` : ''}`);
  const n = (l: Level) => checks.filter((c) => c.level === l).length;
  io.out(`体检完成：${n('ok')} 项正常，${n('warn')} 项提醒，${n('fail')} 项失败`);
  return n('fail') > 0 ? 1 : 0;
}
