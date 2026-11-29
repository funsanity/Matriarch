/**
 * 发布平台：服务端安装包与员工端可执行文件按 `<os>-<arch>` 命名。
 * 员工端文件名：matriarch-<key>（Windows 加 .exe），服务端从安装目录的 clients/ 提供下载。
 */
export const PLATFORM_KEYS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'windows-x64'] as const;
export type PlatformKey = (typeof PLATFORM_KEYS)[number];

/** Bun 交叉编译目标。 */
export const BUN_TARGETS: Record<PlatformKey, string> = {
  'darwin-arm64': 'bun-darwin-arm64',
  'darwin-x64': 'bun-darwin-x64',
  'linux-x64': 'bun-linux-x64',
  'linux-arm64': 'bun-linux-arm64',
  'windows-x64': 'bun-windows-x64',
};

export function isWindowsKey(key: PlatformKey): boolean {
  return key.startsWith('windows-');
}

export function clientFileName(key: PlatformKey): string {
  return `matriarch-${key}${isWindowsKey(key) ? '.exe' : ''}`;
}

export function serverFileName(key: PlatformKey): string {
  return `matriarch-server${isWindowsKey(key) ? '.exe' : ''}`;
}

/** Node 的 platform/arch → 平台键；不支持的组合返回 null。 */
export function platformKey(platform: string, arch: string): PlatformKey | null {
  const os = platform === 'win32' ? 'windows' : platform;
  const key = `${os}-${arch}`;
  return (PLATFORM_KEYS as readonly string[]).includes(key) ? (key as PlatformKey) : null;
}

/** `uname -s` / `uname -m` 的输出 → 平台键（安装脚本与测试共用的映射）。 */
export function platformKeyFromUname(sysname: string, machine: string): PlatformKey | null {
  const os = /^darwin$/i.test(sysname) ? 'darwin' : /^linux$/i.test(sysname) ? 'linux' : null;
  const arch = /^(x86_64|amd64)$/i.test(machine) ? 'x64' : /^(arm64|aarch64)$/i.test(machine) ? 'arm64' : null;
  return os && arch ? platformKey(os, arch) : null;
}
