import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { SearchTier } from '@matriarch/shared/types';
import { resolveBinding, type Binding } from '../config/binding';
import { startBackgroundSync } from '../local/realtime';
import { syncOnce } from '../local/sync';
import { McpSession, ok, type SessionOptions } from './session';
import { registerMemberTools } from './tools-member';
import { registerAdminTools, registerMaintainerTools } from './tools-maintainer';

export const MCP_VERSION = '0.1.0';

interface MeResponse {
  member: { isAdmin: boolean };
  roles: { projectId: string; code: string; role: string | null }[];
}

/** 按 /me 的项目角色注册工具；离线时只注册成员工具。启动时尽力同步一次。 */
export async function createMcpServer(binding: Binding, opts: SessionOptions = {}): Promise<McpServer> {
  if (binding.profile.kind !== 'agent') {
    return setupServer(`MCP 始终以 Agent 成员身份连接，而当前仓库绑定的是人类档案「${binding.profile.name}」。请在终端运行：matriarch install --as <Agent 档案名>（或 matriarch bind --project ${binding.project} --profile <Agent 档案名>）；本地网页会自动用你的人类档案。`);
  }
  try {
    await syncOnce(binding, { timeoutMs: opts.timeoutMs });
  } catch {
    // 离线启动：使用本地索引
  }
  const session = new McpSession(binding, opts);
  const server = new McpServer({ name: 'matriarch', version: MCP_VERSION });
  let tier: SearchTier = opts.tier ?? 'off';
  if (!opts.tier) {
    try {
      tier = session.index().tier;
    } catch {
      // 没有索引：低档
    }
  }
  registerMemberTools(server, session, { tier });
  try {
    const me = await session.api.get<MeResponse>('/me');
    const role = me.roles.find((r) => r.code === binding.project)?.role ?? null;
    if (me.member.isAdmin || role === 'maintainer') registerMaintainerTools(server, session);
    if (me.member.isAdmin) registerAdminTools(server, session);
  } catch {
    // 离线：只有成员工具
  }
  return server;
}

function setupServer(message: string): McpServer {
  const server = new McpServer({ name: 'matriarch', version: MCP_VERSION });
  server.registerTool('matriarch_setup', { description: '团队记忆尚未在此仓库正确启用时的说明。', inputSchema: {} }, async () => ok(message));
  return server;
}

const unboundServer = (cwd: string) => setupServer(`当前目录（${cwd}）没有绑定团队记忆项目。请在终端运行：matriarch bind --project <项目代码> --profile <Agent 档案名>`);

/** stdio 入口：后台按 pollSeconds 同步（上传队列、更新索引）；服务端开启 WebSocket 时收到提示立即同步、断开回到轮询。 */
export async function runMcp(cwd: string): Promise<void> {
  const binding = resolveBinding(cwd);
  const server = binding ? await createMcpServer(binding) : unboundServer(cwd);
  if (binding && binding.profile.kind === 'agent') {
    const { RecallIndex } = await import('../local/recall-index');
    const pollSeconds = () => {
      try {
        return Math.max(5, RecallIndex.load(binding.project).pollSeconds);
      } catch {
        return 30;
      }
    };
    const bg = startBackgroundSync(binding, { pollSeconds });
    // WebSocket 连接会让进程常驻：Agent 关闭 stdin 时一并停止
    const stop = () => bg.stop();
    process.stdin.once('end', stop);
    process.stdin.once('close', stop);
  }
  await server.connect(new StdioServerTransport());
}
