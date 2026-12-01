/**
 * 成员一键安装 / 卸载脚本（服务端按请求生成，地址与账号写死在脚本里）。
 * - install.sh / uninstall.sh：POSIX sh（macOS、Linux），`curl -fsSL … | sh`。
 * - install.ps1 / uninstall.ps1：Windows PowerShell 5.1 起可用，`irm … | iex`。
 * 注入脚本的值一律经过 shQuote / psQuote；账号名另外按白名单校验（调用方负责，见 isInstallName）。
 */
import { isInstallName } from '@matriarch/shared/install';
import { PLATFORM_KEYS, clientFileName, isWindowsKey } from '@matriarch/shared/platforms';

/** sh 单引号字符串：内部的 ' 写成 '\''。 */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** PowerShell 单引号字符串：' 与弯单引号（PowerShell 也当作引号）都成对写。 */
export function psQuote(s: string): string {
  return `'${s.replace(/['\u2018\u2019\u201A\u201B]/g, (q) => q + q)}'`;
}

export interface ScriptInput {
  serverUrl: string;
  /** 成员账号；null 表示不预填（self-install 会询问）。 */
  name: string | null;
}

function checkName(name: string | null): string {
  if (name !== null && !isInstallName(name)) throw new Error(`账号名不合法：${name}`);
  return name ?? '';
}

/** uname 输出（转小写后）→ 平台键的组成部分；语义与 @matriarch/shared/platforms 的 platformKeyFromUname 一致（有测试对照）。 */
const SH_OS: [pattern: string, os: string][] = [
  ['darwin', 'darwin'],
  ['linux', 'linux'],
];
const SH_ARCH: [pattern: string, arch: string][] = [
  ['x86_64|amd64', 'x64'],
  ['arm64|aarch64', 'arm64'],
];
const UNIX_KEYS = PLATFORM_KEYS.filter((k) => !isWindowsKey(k));

/** 有可用终端时 stdin 接终端（curl | sh 时 stdin 是管道，客户端需要终端才能输入密码）。MATRIARCH_INSTALL_TTY 仅供测试替换。 */
const SH_RUN_WITH_TTY = (cmd: string) => `  tty=\${MATRIARCH_INSTALL_TTY:-/dev/tty}
  if (exec <"$tty") 2>/dev/null; then
    ${cmd} <"$tty"
  else
    [ -n "\${MATRIARCH_PASSWORD:-}" ] || say "提示：当前没有可用的终端，无法交互输入；可先设置环境变量 MATRIARCH_PASSWORD 再运行。"
    ${cmd} </dev/null
  fi`;

export function installSh({ serverUrl, name }: ScriptInput): string {
  const n = checkName(name);
  return `#!/bin/sh
# Matriarch 客户端一键安装（由团队服务端生成）
# 流程：识别系统与架构 → 从本团队服务端下载客户端 → 运行 self-install（装到用户目录、加入 PATH、登录）→ 删除临时文件
# 额外参数会传给 self-install，例如：curl -fsSL "<地址>/install.sh" | sh -s -- --yes
MATRIARCH_SERVER=${shQuote(serverUrl)}
MATRIARCH_NAME=${shQuote(n)}

say() { printf '%s\\n' "$*" >&2; }
fail() { printf '安装失败：%s\\n' "$*" >&2; exit 1; }

# detect_platform：uname -s / uname -m → 平台键（与 platformKeyFromUname 一致）
detect_platform() {
  _os=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  _arch=$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')
  case "$_os" in
${SH_OS.map(([p, v]) => `    ${p}) _os=${v} ;;`).join('\n')}
    *) return 1 ;;
  esac
  case "$_arch" in
${SH_ARCH.map(([p, v]) => `    ${p}) _arch=${v} ;;`).join('\n')}
    *) return 1 ;;
  esac
  case "$_os-$_arch" in
    ${UNIX_KEYS.join('|')}) printf '%s' "$_os-$_arch" ;;
    *) return 1 ;;
  esac
}
# detect_platform end

main() {
  sysname=$(uname -s 2>/dev/null)
  machine=$(uname -m 2>/dev/null)
  key=$(detect_platform "$sysname" "$machine") || fail "不支持的系统或架构：$sysname \${machine}（支持 macOS、Linux 的 x64 / arm64；Windows 请在 PowerShell 里运行 irm \\"$MATRIARCH_SERVER/install.ps1\\" | iex）"
  file="matriarch-$key"
  url="$MATRIARCH_SERVER/downloads/$file"

  tmpdir=$(mktemp -d "\${TMPDIR:-/tmp}/matriarch-install.XXXXXX") || fail "无法创建临时目录"
  trap 'rm -rf "$tmpdir"' EXIT
  trap 'rm -rf "$tmpdir"; exit 130' INT TERM HUP
  tmp="$tmpdir/$file"

  say "正在从 $MATRIARCH_SERVER 下载客户端（\${key}）…"
  if command -v curl >/dev/null 2>&1; then
    status=$(curl -sSL -o "$tmp" -w '%{http_code}' "$url") || fail "无法连接服务端 \${MATRIARCH_SERVER}，请检查网络或联系管理员"
  elif command -v wget >/dev/null 2>&1; then
    if wget -q -O "$tmp" "$url"; then status=200; else status=wget; fi
  else
    fail "需要 curl 或 wget 才能下载客户端，请先安装其中之一"
  fi
  case "$status" in
    200) ;;
    404) fail "服务端安装包里没有 $key 平台的客户端程序，请联系管理员（\${url}）" ;;
    wget) fail "下载客户端失败：服务端可能没有 $key 平台的客户端程序，或无法连接（\${url}）" ;;
    *) fail "下载客户端失败（HTTP \${status}）：$url" ;;
  esac
  [ -s "$tmp" ] || fail "下载到的客户端是空文件：$url"
  chmod +x "$tmp" || fail "无法设置执行权限：$tmp"

  if [ -n "$MATRIARCH_NAME" ]; then set -- --name "$MATRIARCH_NAME" "$@"; fi
  set -- self-install --server "$MATRIARCH_SERVER" "$@"
${SH_RUN_WITH_TTY('"$tmp" "$@"')}
  rc=$?
  [ "$rc" -eq 0 ] || say "客户端安装没有完成（退出码 \${rc}）。"
  exit "$rc"
}

main "$@"
`;
}

export function uninstallSh(): string {
  return `#!/bin/sh
# Matriarch 客户端卸载（由团队服务端生成）：调用已安装的 matriarch self-uninstall
# 额外参数会传给 self-uninstall，例如：curl -fsSL "<地址>/uninstall.sh" | sh -s -- --purge
say() { printf '%s\\n' "$*" >&2; }

main() {
  bin=$(command -v matriarch 2>/dev/null)
  if [ -z "$bin" ]; then
    candidate="\${MATRIARCH_HOME:-$HOME/.matriarch}/bin/matriarch"
    if [ -x "$candidate" ]; then bin=$candidate; fi
  fi
  if [ -z "$bin" ]; then
    say "没有找到已安装的 matriarch（PATH 与 \${MATRIARCH_HOME:-$HOME/.matriarch}/bin 里都没有），无需卸载。"
    exit 1
  fi
${SH_RUN_WITH_TTY('"$bin" self-uninstall "$@"')}
}

main "$@"
`;
}

/** Windows 只有 x64 客户端：ARM64 的 Windows 11 能仿真运行 x64 程序。 */
const WINDOWS_FILE = clientFileName('windows-x64');

export function installPs1({ serverUrl, name }: ScriptInput): string {
  const n = checkName(name);
  return `# Matriarch 客户端一键安装（由团队服务端生成；Windows PowerShell 5.1 及以上）
# 流程：识别架构 → 从本团队服务端下载客户端到 TEMP → 运行 self-install（装到用户目录、加入 PATH、登录）→ 删除临时文件
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $server = ${psQuote(serverUrl)}
  $name = ${psQuote(n)}
  $arch = $env:PROCESSOR_ARCHITECTURE
  if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 }
  if ($arch -eq 'AMD64') {
    $key = 'windows-x64'
  } elseif ($arch -eq 'ARM64') {
    $key = 'windows-x64'
    Write-Host '检测到 ARM64 处理器：使用 x64 版客户端（Windows on ARM 会通过仿真运行）。'
  } else {
    Write-Host "安装失败：不支持的处理器架构 $($arch)（仅支持 64 位 Windows）。" -ForegroundColor Red
    return
  }
  $file = ${psQuote(WINDOWS_FILE)}
  $url = "$($server)/downloads/$($file)"
  $tmp = Join-Path $env:TEMP ('matriarch-install-' + [guid]::NewGuid().ToString('N') + '.exe')
  try {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
    Write-Host "正在从 $($server) 下载客户端（$($key)）..."
    try {
      Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $tmp
    } catch {
      $status = 0
      if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
      if ($status -eq 404) {
        Write-Host "安装失败：服务端安装包里没有 $($key) 平台的客户端程序，请联系管理员（$($url)）。" -ForegroundColor Red
      } else {
        Write-Host "安装失败：无法下载客户端（$($url)）：$($_.Exception.Message)" -ForegroundColor Red
      }
      return
    }
    $cliArgs = @('self-install', '--server', $server)
    if ($name) { $cliArgs += @('--name', $name) }
    $ErrorActionPreference = 'Continue'
    & $tmp @cliArgs
    if ($LASTEXITCODE -ne 0) { Write-Host "客户端安装没有完成（退出码 $($LASTEXITCODE)）。" -ForegroundColor Yellow }
  } finally {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  }
}
`;
}

export function uninstallPs1(): string {
  return `# Matriarch 客户端卸载（由团队服务端生成；Windows PowerShell 5.1 及以上）：调用已安装的 matriarch self-uninstall
& {
  $bin = $null
  $cmd = Get-Command matriarch -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd) { $bin = $cmd.Path }
  if (-not $bin) {
    $base = $env:MATRIARCH_HOME
    if (-not $base) { $base = Join-Path $env:APPDATA 'Matriarch' }
    $candidate = Join-Path $base 'bin\\matriarch.exe'
    if (Test-Path -LiteralPath $candidate) { $bin = $candidate }
  }
  if (-not $bin) {
    Write-Host '没有找到已安装的 matriarch（PATH 与 %APPDATA%\\Matriarch\\bin 里都没有），无需卸载。' -ForegroundColor Yellow
    return
  }
  & $bin self-uninstall
}
`;
}

/** 参数错误时返回的脚本：直接 | sh / | iex 时打印中文原因并失败（curl -f / irm 会先报 HTTP 错误）。 */
export function errorSh(message: string): string {
  return `#!/bin/sh\nprintf '%s\\n' ${shQuote(`Matriarch：${message}`)} >&2\nexit 1\n`;
}

export function errorPs1(message: string): string {
  return `Write-Host ${psQuote(`Matriarch：${message}`)} -ForegroundColor Red\n`;
}
