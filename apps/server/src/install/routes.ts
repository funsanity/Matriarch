/**
 * 员工一键安装的分发端点（无需登录：脚本与员工端程序都不是机密，且安装前员工还没有令牌）。
 * - GET /install.sh?name=、/install.ps1?name=、/uninstall.sh、/uninstall.ps1：按请求生成的脚本
 * - GET /downloads/<文件>：只允许 clientFileName(PLATFORM_KEYS) 白名单里的员工端程序
 * - GET /api/v1/install-info：版本、服务端地址、各平台员工端是否可用、两条安装命令
 * 只读取员工端目录里白名单内的文件，不返回任何目录路径或其他信息。
 */
import { statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Context, Hono } from 'hono';
import { installCommands, isInstallName } from '@matriarch/shared/install';
import { PLATFORM_KEYS, clientFileName } from '@matriarch/shared/platforms';
import { VERSION } from '@matriarch/shared/version';
import type { AppEnv } from '../app';
import { errorPs1, errorSh, installPs1, installSh, uninstallPs1, uninstallSh } from './scripts';

/**
 * 员工端程序目录：MATRIARCH_CLIENTS_DIR；否则可执行文件旁的 clients/。
 * 从源码运行（execPath 是 bun 本身）且未设置环境变量时返回 null（视为没有员工端）。
 */
export function resolveClientsDir(env: Record<string, string | undefined>, execPath: string): string | null {
  if (env.MATRIARCH_CLIENTS_DIR) return env.MATRIARCH_CLIENTS_DIR;
  const isWin = /^[A-Za-z]:\\|\\/.test(execPath);
  const name = isWin ? execPath.split('\\').pop()! : basename(execPath);
  if (/^bun(\.exe)?$/i.test(name)) return null;
  return isWin ? `${execPath.slice(0, execPath.length - name.length)}clients` : join(dirname(execPath), 'clients');
}

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;
const HOST_RE = /^(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/** 请求的 origin；反向代理的 X-Forwarded-Proto/Host 只在值合规时采用。 */
function requestOrigin(req: Request): string | null {
  const u = new URL(req.url);
  const fwdHost = req.headers.get('x-forwarded-host')?.split(',')[0]!.trim();
  const fwdProto = req.headers.get('x-forwarded-proto')?.split(',')[0]!.trim().toLowerCase();
  const host = fwdHost && HOST_RE.test(fwdHost) ? fwdHost : u.host;
  const proto = fwdProto === 'http' || fwdProto === 'https' ? fwdProto : u.protocol.replace(/:$/, '');
  if (!HOST_RE.test(host) || (proto !== 'http' && proto !== 'https')) return null;
  return `${proto}://${host}`;
}

/**
 * 写进安装脚本与命令里的服务端地址：配置的 publicUrl；但若它是默认的本机地址（localhost / 127.x）
 * 而请求来自别的主机名，说明管理员没配员工访问地址，改用请求的 origin（员工正是用这个地址访问到的）。
 */
export function scriptServerUrl(publicUrl: string, req: Request): string {
  const configured = publicUrl.trim().replace(/\/+$/, '');
  const cfgHost = configured ? hostnameOf(configured) : null;
  if (cfgHost && !LOOPBACK.test(cfgHost)) return configured;
  const origin = requestOrigin(req);
  if (!origin) return configured;
  if (cfgHost && LOOPBACK.test(hostnameOf(origin) ?? '')) return configured;
  return origin;
}

const SCRIPT_HEADERS = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

function clientsDirOf(c: Context<AppEnv>): string | null {
  const d = c.get('deps').clientsDir;
  return d === undefined ? resolveClientsDir(process.env, process.execPath) : d;
}

const FILES = new Map(PLATFORM_KEYS.map((k) => [clientFileName(k), k]));

function fileSize(dir: string | null, file: string): number | null {
  if (!dir) return null;
  try {
    const s = statSync(join(dir, file));
    return s.isFile() ? s.size : null;
  } catch {
    return null;
  }
}

export function registerInstallRoutes(app: Hono<AppEnv>): void {
  const install = (kind: 'sh' | 'ps1') => (c: Context<AppEnv>) => {
    const raw = c.req.query('name');
    const name = raw ? raw : null;
    if (name !== null && !isInstallName(name)) {
      const msg = '账号名不合法（只允许字母、数字和 . _ @ -，最长 64 个字符）。请从管理后台成员页重新复制安装命令。';
      return c.body(kind === 'sh' ? errorSh(msg) : errorPs1(msg), 400, SCRIPT_HEADERS);
    }
    const serverUrl = scriptServerUrl(c.get('deps').publicUrl, c.req.raw);
    return c.body(kind === 'sh' ? installSh({ serverUrl, name }) : installPs1({ serverUrl, name }), 200, SCRIPT_HEADERS);
  };
  app.get('/install.sh', install('sh'));
  app.get('/install.ps1', install('ps1'));
  app.get('/uninstall.sh', (c) => c.body(uninstallSh(), 200, SCRIPT_HEADERS));
  app.get('/uninstall.ps1', (c) => c.body(uninstallPs1(), 200, SCRIPT_HEADERS));

  app.get('/downloads/:file', (c) => {
    const file = c.req.param('file');
    const dir = clientsDirOf(c);
    const size = FILES.has(file) ? fileSize(dir, file) : null;
    if (size === null || !dir) {
      const known = FILES.has(file);
      return c.json(
        { error: { code: known ? 'CLIENT_NOT_BUILT' : 'NOT_FOUND', message: known ? `服务端安装包里没有员工端程序 ${file}` : '没有这个文件' } },
        404,
      );
    }
    return new Response(Bun.file(join(dir, file)), {
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(size),
        'content-disposition': `attachment; filename="${file}"`,
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      },
    });
  });

  app.get('/api/v1/install-info', (c) => {
    const serverUrl = scriptServerUrl(c.get('deps').publicUrl, c.req.raw);
    const dir = clientsDirOf(c);
    const platforms = PLATFORM_KEYS.map((key) => {
      const file = clientFileName(key);
      const size = fileSize(dir, file);
      return { key, file, available: size !== null, size };
    });
    return c.json({ version: VERSION, serverUrl, platforms, commands: installCommands(serverUrl) });
  });
}
