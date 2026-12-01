import { randomBytes } from 'node:crypto';
import { resolveBinding, type Binding } from '../config/binding';
import { getProfile, loadProfiles, type Profile } from '../config/profiles';
import { createLocalApi } from './local-api';
import index from '../../web/index.html';

export const DEFAULT_UI_PORT = 47821;
export const WEB_PATHS = ['/', '/capture', '/project', '/mine', '/favorites', '/personal', '/search', '/reads', '/inbox', '/settings', '/rule-hits'];

export interface UiServer {
  hostname: string;
  port: number;
  token: string;
  url: string;
  stop(): void;
}

const needsHuman = (message: string) => Object.assign(new Error(message), { code: 'NEEDS_HUMAN' });
const LOGIN_HINT = '本地网页需要以人类身份登录：先运行 matriarch login --server <地址> --name <账号>（人类账号），或用 matriarch ui --profile <人类档案> 指定';

/** 本地网页以人类身份登录：指定的档案 → 仓库绑定的人类档案 → 同一服务端唯一的人类档案。 */
export function humanProfileFor(binding: Binding, name?: string): Profile {
  if (name) {
    const p = getProfile(name);
    if (p?.kind === 'human') return p;
    throw needsHuman(`档案 ${name} 不存在或不是人类档案。${LOGIN_HINT}`);
  }
  if (binding.profile.kind === 'human') return binding.profile;
  const norm = (u: string) => u.replace(/\/+$/, '');
  const humans = Object.values(loadProfiles()).filter((p) => p.kind === 'human' && norm(p.server) === norm(binding.profile.server));
  if (humans.length === 1) return humans[0]!;
  if (humans.length > 1) throw needsHuman(`有多个人类档案（${humans.map((p) => p.name).join('、')}），用 matriarch ui --profile <档案名> 指定`);
  throw needsHuman(LOGIN_HINT);
}

/** matriarch ui：只监听 127.0.0.1；端口默认 47821，被占用则递增（最多试 20 个）；port=0 用随机端口。 */
export async function startUi(opts: { cwd: string; port?: number; open?: boolean; development?: boolean; profile?: string }): Promise<UiServer> {
  const binding = resolveBinding(opts.cwd);
  if (!binding) throw Object.assign(new Error('当前目录未绑定项目，先运行 matriarch bind 或 matriarch install'), { code: 'NOT_BOUND' });
  const human = humanProfileFor(binding, opts.profile);
  const token = randomBytes(24).toString('base64url');
  let port = 0;
  // 消息中心同时显示本人与仓库所绑定 Agent（本人负责）的消息
  const handle = createLocalApi({ binding: { ...binding, profile: human }, token, port: () => port, inboxProfiles: [human.name, binding.profile.name] });
  // 生成/共享要等模型（数分钟）：对写请求关闭 Bun 默认 10 秒的空闲超时
  const local = (req: Request, server: { timeout(req: Request, seconds: number): void }) => {
    if (req.method !== 'GET') server.timeout(req, 0);
    return handle(req);
  };
  const routes: Record<string, unknown> = { '/local/*': local };
  for (const p of WEB_PATHS) {
    routes[p] = index;
    if (p !== '/') routes[`${p}/*`] = index;
  }
  const start = opts.port ?? DEFAULT_UI_PORT;
  let server: ReturnType<typeof Bun.serve> | null = null;
  let lastErr: unknown;
  for (let i = 0; i < (start === 0 ? 1 : 20); i++) {
    try {
      server = Bun.serve({
        hostname: '127.0.0.1',
        port: start === 0 ? 0 : start + i,
        routes: routes as any,
        fetch: () => Response.json({ code: 'NOT_FOUND', message: 'not found' }, { status: 404 }),
        development: opts.development ?? false,
      });
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!server) throw lastErr instanceof Error ? lastErr : new Error('没有可用端口');
  port = server.port!;
  const url = `http://127.0.0.1:${port}/#t=${token}`;
  if (opts.open) {
    const cmd = process.platform === 'darwin' ? ['open', url] : process.platform === 'win32' ? ['cmd', '/c', 'start', '', url] : ['xdg-open', url];
    try {
      Bun.spawn(cmd, { stdout: 'ignore', stderr: 'ignore' });
    } catch {
      // 没有浏览器（如远程终端）：用户按打印出的地址自己打开
    }
  }
  const s = server;
  return { hostname: '127.0.0.1', port, token, url, stop: () => s.stop(true) };
}
