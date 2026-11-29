/**
 * Windows：计划任务（Register-ScheduledTask）。本轮没有 Windows 机器实测，只对生成的 PowerShell 文本做了单元测试。
 * - 用户级：登录时触发，以当前用户交互身份运行（能用到该用户已登录的 claude / codex CLI）。
 * - 系统级（管理员）：开机触发，S4U 方式以安装用户身份运行（无需保存密码；没有网络共享凭据，访问互联网不受影响）。
 * - 关闭自启：不带触发器，只能手动 start。
 * 任务动作是隐藏窗口的 powershell.exe，内部调用服务端并把退出码传回（任务设置了失败重启）；
 * 服务端的输出由 serve --log 自己写入日志文件（计划任务不提供输出重定向）。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { runOk, type Runner, type ServiceBackend, type ServiceSpec, type ServiceStatus } from './types';

/** PowerShell 单引号字面量。 */
export const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

export function encodePsCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export function decodePsCommand(b64: string): string {
  return Buffer.from(b64, 'base64').toString('utf16le');
}

/** 以 -EncodedCommand 执行脚本，完全避开命令行引号问题。 */
export function powershell(script: string): string[] {
  return ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePsCommand(script)];
}

export function windowsTaskAction(spec: ServiceSpec): { execute: string; argument: string } {
  const [exe, ...args] = spec.program;
  const inner = `& ${psq(exe!)} ${args.map(psq).join(' ')}; exit $LASTEXITCODE`;
  return {
    execute: 'powershell.exe',
    argument: `-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand ${encodePsCommand(inner)}`,
  };
}

export function windowsRegisterScript(spec: ServiceSpec): string {
  const action = windowsTaskAction(spec);
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    '$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name',
    `$action = New-ScheduledTaskAction -Execute ${psq(action.execute)} -Argument ${psq(action.argument)} -WorkingDirectory ${psq(spec.workingDir)}`,
    '$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable ' +
      '-ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew',
    spec.scope === 'system'
      ? '$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType S4U -RunLevel Limited'
      : '$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited',
  ];
  let register = `Register-ScheduledTask -TaskName ${psq(spec.label)} -Description 'Matriarch server' -Action $action -Settings $settings -Principal $principal`;
  if (spec.autostart) {
    lines.push(spec.scope === 'system' ? '$trigger = New-ScheduledTaskTrigger -AtStartup' : '$trigger = New-ScheduledTaskTrigger -AtLogOn -User $me');
    register += ' -Trigger $trigger';
  }
  lines.push(`${register} -Force | Out-Null`, '');
  return lines.join('\r\n');
}

export function windowsBackend(ctx: { run: Runner }): ServiceBackend {
  const { run } = ctx;
  const definitionPath = (spec: ServiceSpec) => join(spec.serviceDir ?? spec.workingDir, `${spec.label}.task.ps1`);
  const register = (spec: ServiceSpec) => {
    const script = windowsRegisterScript(spec);
    const file = definitionPath(spec);
    mkdirSync(join(file, '..'), { recursive: true });
    // 留一份脚本便于排查（实际通过 -EncodedCommand 执行）
    writeFileSync(file, script);
    runOk(run, powershell(script), '注册计划任务');
    return [];
  };
  const readPid = (spec: ServiceSpec): number | undefined => {
    try {
      const n = Number(readFileSync(spec.pidFile, 'utf8').trim());
      return Number.isInteger(n) && n > 0 ? n : undefined;
    } catch {
      return undefined;
    }
  };
  /**
   * pid 文件里的进程是否确是本服务：Windows 关机、断电、崩溃时不会清理 pid 文件，重启后同一 pid 可能已被别的程序占用。
   * 只有进程存在且可执行文件路径与服务命令一致（不区分大小写）才算；拿不到路径（如无权限）也不算。
   */
  const isOurs = (spec: ServiceSpec, pid: number): boolean => {
    const r = run(
      powershell(
        `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue\r\n` +
          "if ($p) { Write-Output 'running=1'; Write-Output (\"path=\" + $p.Path) } else { Write-Output 'running=0' }",
      ),
    );
    if (r.code !== 0 || !/running=1/.test(r.stdout)) return false;
    const path = /path=(.*)/.exec(r.stdout)?.[1]?.trim();
    const norm = (s: string) => win32.normalize(s).toLowerCase();
    return !!path && !!spec.program[0] && norm(path) === norm(spec.program[0]);
  };
  const stop = (spec: ServiceSpec) => {
    run(powershell(`Stop-ScheduledTask -TaskName ${psq(spec.label)} -ErrorAction SilentlyContinue`));
    // 计划任务停止的是包装进程；服务端进程按 pid 文件结束（连同子进程）——先确认该 pid 仍属于本服务
    const pid = readPid(spec);
    if (pid) {
      if (isOurs(spec, pid)) run(['taskkill', '/PID', String(pid), '/T', '/F']);
      rmSync(spec.pidFile, { force: true });
    }
  };
  return {
    kind: '计划任务',
    definitionPath,
    register,
    unregister(spec) {
      stop(spec);
      run(powershell(`Unregister-ScheduledTask -TaskName ${psq(spec.label)} -Confirm:$false -ErrorAction SilentlyContinue`));
      rmSync(definitionPath(spec), { force: true });
    },
    start(spec) {
      runOk(run, powershell(`Start-ScheduledTask -TaskName ${psq(spec.label)}`), '启动服务');
    },
    stop,
    status(spec): ServiceStatus {
      const r = run(
        powershell(
          `$t = Get-ScheduledTask -TaskName ${psq(spec.label)} -ErrorAction SilentlyContinue\r\n` +
            "if ($t) { Write-Output (\"state=\" + $t.State); Write-Output (\"triggers=\" + @($t.Triggers).Count) } else { Write-Output 'state=NotFound' }",
        ),
      );
      const state = /state=(\w+)/.exec(r.stdout)?.[1] ?? 'NotFound';
      const triggers = Number(/triggers=(\d+)/.exec(r.stdout)?.[1] ?? 0);
      const registered = r.code === 0 && state !== 'NotFound';
      // pid 文件可能是上次异常退出留下的，只在任务处于运行状态时采信
      const running = state === 'Running';
      return {
        registered: registered || existsSync(definitionPath(spec)),
        running,
        pid: running ? readPid(spec) : undefined,
        autostart: registered ? triggers > 0 : undefined,
      };
    },
    setAutostart(spec) {
      // 重新注册（-Force 覆盖）：带或不带触发器；已在运行的实例不受影响
      return register(spec);
    },
  };
}
