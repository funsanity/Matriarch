/** 服务管理的公共类型。所有系统命令都经由可注入的 Runner 执行，测试中绝不注册真实系统服务。 */

export type Os = 'darwin' | 'linux' | 'win32';
export type Scope = 'user' | 'system';

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Runner = (cmd: string[]) => RunResult;

/** 生成服务定义（plist / systemd 单元 / 计划任务）所需的全部信息。 */
export interface ServiceSpec {
  os: Os;
  scope: Scope;
  /** launchd 标签 / systemd 单元名（不含 .service）/ 计划任务名。 */
  label: string;
  /** 完整命令行：可执行文件 + 参数。 */
  program: string[];
  workingDir: string;
  logPath: string;
  pidFile: string;
  env: Record<string, string>;
  autostart: boolean;
  /** 系统级服务以哪个用户身份运行（sudo 安装时为 SUDO_USER；模型 CLI 的登录信息在该用户主目录）。 */
  runAsUser?: string;
  /** MATRIARCH_SERVICE_DIR：服务定义文件写到这里（测试与端到端用）。 */
  serviceDir?: string;
}

export interface ServiceStatus {
  /** 系统里是否存在该服务定义。 */
  registered: boolean;
  running: boolean;
  pid?: number;
  /** 服务管理器报告的自启状态（拿不到时为 undefined）。 */
  autostart?: boolean;
}

export interface ServiceBackend {
  /** 给人看的名字：launchd / systemd / 计划任务。 */
  kind: string;
  definitionPath(spec: ServiceSpec): string;
  /** 写入服务定义并按 autostart 登记；不保证启动。返回给用户的警告。 */
  register(spec: ServiceSpec): string[];
  unregister(spec: ServiceSpec): void;
  start(spec: ServiceSpec): void;
  stop(spec: ServiceSpec): void;
  status(spec: ServiceSpec): ServiceStatus;
  /** 按 spec.autostart 改写服务定义 / 启用状态；不改变当前运行状态。返回警告。 */
  setAutostart(spec: ServiceSpec): string[];
}

/** 服务管理器命令失败；message 为中文，可直接给用户看。 */
export class ServiceError extends Error {}

export function runOk(run: Runner, cmd: string[], what: string): RunResult {
  const r = run(cmd);
  // -EncodedCommand 后面是一长串 base64，错误信息里不展示
  const shown = cmd.includes('-EncodedCommand') ? 'powershell' : cmd.join(' ');
  if (r.code !== 0) throw new ServiceError(`${what}失败（${shown}）：${(r.stderr || r.stdout).trim() || `退出码 ${r.code}`}`);
  return r;
}
