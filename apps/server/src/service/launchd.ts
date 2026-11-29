/** macOS launchd：用户级 ~/Library/LaunchAgents（gui/<uid> 域），系统级 /Library/LaunchDaemons（system 域）。 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runOk, ServiceError, type Runner, type ServiceBackend, type ServiceSpec, type ServiceStatus } from './types';

function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function launchdPlist(spec: ServiceSpec): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xml(spec.label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...spec.program.map((a) => `    <string>${xml(a)}</string>`),
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xml(spec.workingDir)}</string>`,
  ];
  const env = Object.entries(spec.env);
  if (env.length > 0) {
    lines.push('  <key>EnvironmentVariables</key>', '  <dict>');
    for (const [k, v] of env) lines.push(`    <key>${xml(k)}</key>`, `    <string>${xml(v)}</string>`);
    lines.push('  </dict>');
  }
  lines.push('  <key>RunAtLoad</key>', spec.autostart ? '  <true/>' : '  <false/>');
  // SuccessfulExit 隐含 RunAtLoad=true（见 man launchd.plist），所以关闭自启时只在崩溃时重启
  if (spec.autostart) lines.push('  <key>KeepAlive</key>', '  <dict>', '    <key>SuccessfulExit</key>', '    <false/>', '  </dict>');
  else lines.push('  <key>KeepAlive</key>', '  <dict>', '    <key>Crashed</key>', '    <true/>', '  </dict>');
  lines.push(
    '  <key>ThrottleInterval</key>',
    '  <integer>10</integer>',
    '  <key>ExitTimeOut</key>',
    '  <integer>20</integer>',
    '  <key>StandardOutPath</key>',
    `  <string>${xml(spec.logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xml(spec.logPath)}</string>`,
  );
  if (spec.scope === 'system' && spec.runAsUser) lines.push('  <key>UserName</key>', `  <string>${xml(spec.runAsUser)}</string>`);
  lines.push('</dict>', '</plist>', '');
  return lines.join('\n');
}

export interface LaunchdContext {
  run: Runner;
  home: string;
  uid: number;
}

export function launchdBackend(ctx: LaunchdContext): ServiceBackend {
  const { run } = ctx;
  /** 用户级优先 gui/<uid>（有图形登录会话时）；SSH 等无图形会话时退到 user/<uid>。 */
  const domains = (spec: ServiceSpec) => (spec.scope === 'system' ? ['system'] : [`gui/${ctx.uid}`, `user/${ctx.uid}`]);
  const loadedDomain = (spec: ServiceSpec) => domains(spec).find((d) => run(['launchctl', 'print', `${d}/${spec.label}`]).code === 0) ?? null;
  const definitionPath = (spec: ServiceSpec) =>
    join(spec.serviceDir ?? (spec.scope === 'system' ? '/Library/LaunchDaemons' : join(ctx.home, 'Library', 'LaunchAgents')), `${spec.label}.plist`);
  const write = (spec: ServiceSpec) => {
    const file = definitionPath(spec);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, launchdPlist(spec));
  };
  const stop = (spec: ServiceSpec) => {
    for (let failures = 0; ; ) {
      const d = loadedDomain(spec);
      if (!d) return;
      const cmd = ['launchctl', 'bootout', `${d}/${spec.label}`];
      if (run(cmd).code === 0) continue;
      // 真实 launchd：作业在 bootout 期间退出时会返回 3（No such process），但作业其实已卸下——以复查结果为准
      if (run(['launchctl', 'print', `${d}/${spec.label}`]).code !== 0) continue;
      if (++failures >= 3) runOk(run, cmd, '停止服务');
    }
  };
  return {
    kind: 'launchd',
    definitionPath,
    register(spec) {
      write(spec);
      // 已加载的旧定义要卸下，新定义在下次 start 时生效
      stop(spec);
      return [];
    },
    unregister(spec) {
      stop(spec);
      rmSync(definitionPath(spec), { force: true });
    },
    start(spec) {
      const file = definitionPath(spec);
      if (!existsSync(file)) throw new ServiceError(`服务定义不存在：${file}（请重新运行 install）`);
      let d = loadedDomain(spec);
      if (!d) {
        const errors: string[] = [];
        for (const cand of domains(spec)) {
          const r = run(['launchctl', 'bootstrap', cand, file]);
          if (r.code === 0) {
            d = cand;
            break;
          }
          errors.push(`${cand}：${(r.stderr || r.stdout).trim() || `退出码 ${r.code}`}`);
        }
        if (!d) throw new ServiceError(`启动服务失败（launchctl bootstrap）：${errors.join('；')}`);
      }
      runOk(run, ['launchctl', 'kickstart', `${d}/${spec.label}`], '启动服务');
    },
    stop,
    status(spec): ServiceStatus {
      const registered = existsSync(definitionPath(spec));
      for (const d of domains(spec)) {
        const r = run(['launchctl', 'print', `${d}/${spec.label}`]);
        if (r.code !== 0) continue;
        const pid = /^\s*pid = (\d+)/m.exec(r.stdout)?.[1];
        const running = /^\s*state = running/m.test(r.stdout) || !!pid;
        return { registered: true, running, pid: pid ? Number(pid) : undefined, autostart: spec.autostart };
      }
      return { registered, running: false, autostart: registered ? spec.autostart : undefined };
    },
    setAutostart(spec) {
      // 已加载的作业继续运行；新的 RunAtLoad 在下次加载（登录 / 开机 / start）时生效
      write(spec);
      return [];
    },
  };
}
