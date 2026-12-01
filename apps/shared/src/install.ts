/**
 * 成员一键安装命令（服务端 /api/v1/install-info 与管理后台成员页共用）。
 * 账号名只允许 [A-Za-z0-9._@-]{1,64}：这些字符放进 URL 查询串与双引号 shell 字符串都无需转义；
 * 不合规的账号名（如中文名）生成不带 ?name= 的通用命令，成员安装时自己输入账号。
 */
export const INSTALL_NAME_RE = /^[A-Za-z0-9._@-]{1,64}$/;

export function isInstallName(name: string): boolean {
  return INSTALL_NAME_RE.test(name);
}

export interface InstallCommands {
  /** macOS / Linux 终端 */
  unix: string;
  /** Windows PowerShell */
  windows: string;
}

const trimSlash = (url: string) => url.replace(/\/+$/, '');

function commands(serverUrl: string, sh: string, ps1: string, name?: string | null): InstallCommands {
  const base = trimSlash(serverUrl);
  const q = name && isInstallName(name) ? `?name=${name}` : '';
  return { unix: `curl -fsSL "${base}/${sh}${q}" | sh`, windows: `irm "${base}/${ps1}${q}" | iex` };
}

export function installCommands(serverUrl: string, name?: string | null): InstallCommands {
  return commands(serverUrl, 'install.sh', 'install.ps1', name);
}

export function uninstallCommands(serverUrl: string): InstallCommands {
  return commands(serverUrl, 'uninstall.sh', 'uninstall.ps1');
}
