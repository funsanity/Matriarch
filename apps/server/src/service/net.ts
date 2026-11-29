import { createServer } from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';

/** 虚拟网卡（容器、VPN、虚拟机）的名字前缀：员工访问地址不该用它们。 */
const VIRTUAL = /^(docker|br-|veth|virbr|vboxnet|vmnet|utun|tun|tap|zt|tailscale|wg|llw|awdl|bridge|cni|flannel|podman|lxc|lxd|ham)/i;

function rank(addr: string): number {
  if (addr.startsWith('192.168.')) return 0;
  if (addr.startsWith('10.')) return 1;
  const m = /^172\.(\d+)\./.exec(addr);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return 2;
  return 3;
}

/** 本机的主要局域网 IPv4（默认的员工访问地址）；找不到时返回 null。 */
export function primaryLanIPv4(ifaces: NodeJS.Dict<Pick<NetworkInterfaceInfo, 'address' | 'family' | 'internal'>[]>): string | null {
  const cands: string[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (VIRTUAL.test(name)) continue;
    for (const i of list ?? []) {
      const v4 = i.family === 'IPv4' || (i.family as unknown) === 4;
      if (!v4 || i.internal || i.address.startsWith('169.254.') || i.address.startsWith('127.')) continue;
      cands.push(i.address);
    }
  }
  cands.sort((a, b) => rank(a) - rank(b));
  return cands[0] ?? null;
}

/** 端口能否在所有网卡上监听。 */
export function isPortFree(port: number, host = '0.0.0.0'): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ port, host, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

/** 从 start（含）往后找第一个空闲端口。 */
export async function findFreePort(start: number, isFree: (p: number) => Promise<boolean> = isPortFree, tries = 100): Promise<number | null> {
  for (let p = Math.max(1, start); p < Math.min(65536, start + tries); p++) if (await isFree(p)) return p;
  return null;
}

/** 本机该端口上是否有 HTTP 服务应答（任何状态码都算）。 */
export async function httpAlive(port: number, timeoutMs = 2000): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    return true;
  } catch {
    return false;
  }
}

/** 该端口上是否是 Matriarch（未登录访问 /api/v1/me 返回 401 JSON）。 */
export async function matriarchAlive(port: number, timeoutMs = 2000): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/v1/me`, { signal: AbortSignal.timeout(timeoutMs) });
    return r.status === 401 || r.status === 200;
  } catch {
    return false;
  }
}

export async function waitFor(check: () => Promise<boolean>, timeoutMs: number, intervalMs = 300): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= end) return false;
    await Bun.sleep(intervalMs);
  }
}
