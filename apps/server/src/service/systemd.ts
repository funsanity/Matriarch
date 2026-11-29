/** Linux systemd：用户级 ~/.config/systemd/user（systemctl --user），系统级 /etc/systemd/system（User=安装用户）。 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runOk, type Runner, type ServiceBackend, type ServiceSpec, type ServiceStatus } from './types';

/** 单元文件里 % 是说明符前缀，要写成 %%。 */
const pct = (s: string) => s.replace(/%/g, '%%');
const cquote = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
/** ExecStart 的参数：双引号 + C 转义；$ 会被当成环境变量展开，写成 $$。 */
const execArg = (s: string) => cquote(pct(s).replace(/\$/g, '$$$$'));

export function systemdUnit(spec: ServiceSpec): string {
  const lines = [
    '[Unit]',
    'Description=Matriarch 团队记忆服务端',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${spec.program.map(execArg).join(' ')}`,
    `WorkingDirectory=${pct(spec.workingDir)}`,
    ...Object.entries(spec.env).map(([k, v]) => `Environment=${cquote(pct(`${k}=${v}`))}`),
  ];
  if (spec.scope === 'system' && spec.runAsUser) lines.push(`User=${spec.runAsUser}`);
  lines.push(
    'Restart=on-failure',
    'RestartSec=5',
    'TimeoutStopSec=20',
    `StandardOutput=append:${pct(spec.logPath)}`,
    `StandardError=append:${pct(spec.logPath)}`,
    '',
    '[Install]',
    `WantedBy=${spec.scope === 'system' ? 'multi-user.target' : 'default.target'}`,
    '',
  );
  return lines.join('\n');
}

export interface SystemdContext {
  run: Runner;
  home: string;
  env: Record<string, string | undefined>;
  /** 当前登录用户名（用户级 enable-linger 用）。 */
  user: string;
}

export function systemdBackend(ctx: SystemdContext): ServiceBackend {
  const { run } = ctx;
  const ctl = (spec: ServiceSpec, ...args: string[]) => (spec.scope === 'user' ? ['systemctl', '--user', ...args] : ['systemctl', ...args]);
  const unit = (spec: ServiceSpec) => `${spec.label}.service`;
  const definitionPath = (spec: ServiceSpec) =>
    join(
      spec.serviceDir ?? (spec.scope === 'system' ? '/etc/systemd/system' : join(ctx.env.XDG_CONFIG_HOME || join(ctx.home, '.config'), 'systemd', 'user')),
      unit(spec),
    );
  const write = (spec: ServiceSpec) => {
    const file = definitionPath(spec);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, systemdUnit(spec));
    // 自定义目录不在 systemd 搜索路径里，需要 link
    if (spec.serviceDir) runOk(run, ctl(spec, 'link', file), '登记服务');
    runOk(run, ctl(spec, 'daemon-reload'), '重新加载 systemd');
  };
  const applyAutostart = (spec: ServiceSpec): string[] => {
    if (spec.autostart) runOk(run, ctl(spec, 'enable', unit(spec)), '开启开机自启');
    else run(ctl(spec, 'disable', unit(spec)));
    if (spec.scope !== 'user') return [];
    // 用户级服务默认只在该用户登录期间运行：没有 linger，退出登录（含断开 SSH）后服务随之停止。
    // linger 管的是"退出登录后继续运行"（自启管的是"开机时启动"），所以不论是否自启都要开启
    const r = run(['loginctl', 'enable-linger', ctx.user]);
    if (r.code === 0) return [];
    const why = `未能开启 linger（loginctl enable-linger ${ctx.user}：${(r.stderr || r.stdout).trim() || `退出码 ${r.code}`}）。`;
    const effect = spec.autostart
      ? '服务只会在你登录后启动，且在你退出登录（包括断开 SSH）后停止'
      : '你退出登录（包括断开 SSH）后服务会随之停止';
    return [`${why}${effect}。请让有 sudo 权限的管理员执行：sudo loginctl enable-linger ${ctx.user}`];
  };
  return {
    kind: 'systemd',
    definitionPath,
    register(spec) {
      write(spec);
      return applyAutostart(spec);
    },
    unregister(spec) {
      run(ctl(spec, 'stop', unit(spec)));
      run(ctl(spec, 'disable', unit(spec)));
      rmSync(definitionPath(spec), { force: true });
      run(ctl(spec, 'daemon-reload'));
      run(ctl(spec, 'reset-failed', unit(spec)));
    },
    start(spec) {
      runOk(run, ctl(spec, 'start', unit(spec)), '启动服务');
    },
    stop(spec) {
      runOk(run, ctl(spec, 'stop', unit(spec)), '停止服务');
    },
    status(spec): ServiceStatus {
      const r = run(ctl(spec, 'show', unit(spec), '--property=LoadState,ActiveState,MainPID,UnitFileState'));
      const props = Object.fromEntries(
        r.stdout
          .split('\n')
          .map((l) => l.trim().split('='))
          .filter((kv) => kv.length >= 2)
          .map(([k, ...v]) => [k!, v.join('=')]),
      );
      const registered = r.code === 0 && props.LoadState === 'loaded' ? true : existsSync(definitionPath(spec));
      const pid = Number(props.MainPID ?? 0);
      const running = props.ActiveState === 'active' || props.ActiveState === 'activating' || props.ActiveState === 'reloading';
      const ufs = props.UnitFileState;
      return {
        registered,
        running,
        pid: pid > 0 ? pid : undefined,
        autostart: ufs ? ufs === 'enabled' || ufs === 'enabled-runtime' : undefined,
      };
    },
    setAutostart(spec) {
      write(spec);
      return applyAutostart(spec);
    },
  };
}
