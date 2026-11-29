import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { launchdBackend } from '../src/service/launchd';
import { systemdBackend } from '../src/service/systemd';
import type { RunResult, ServiceSpec } from '../src/service/types';
import { decodePsCommand, windowsBackend } from '../src/service/windows';

const tmpRoot = resolve(import.meta.dir, '../../../temp/test-service-backends');
mkdirSync(tmpRoot, { recursive: true });

/** 记录命令的假 Runner；respond 按命令决定返回值。 */
function fakeRunner(respond: (cmd: string[]) => Partial<RunResult> | undefined = () => undefined) {
  const calls: string[][] = [];
  const run = (cmd: string[]): RunResult => {
    calls.push(cmd);
    return { code: 0, stdout: '', stderr: '', ...respond(cmd) };
  };
  return { run, calls, text: () => calls.map((c) => c.join(' ')) };
}

function spec(over: Partial<ServiceSpec> = {}): ServiceSpec {
  const dir = mkdtempSync(join(tmpRoot, 'svc-'));
  return {
    os: 'darwin',
    scope: 'user',
    label: 'io.matriarch.test',
    program: ['/p/matriarch-server', 'serve', '--config', '/p/server.json'],
    workingDir: '/p',
    logPath: '/p/logs/server.log',
    pidFile: join(dir, 'server.pid'),
    env: { PATH: '/usr/bin' },
    autostart: true,
    serviceDir: dir,
    ...over,
  };
}

describe('launchd 后端', () => {
  test('register 写 plist 到 MATRIARCH_SERVICE_DIR；未加载时不调用 bootout', () => {
    const r = fakeRunner((c) => (c[1] === 'print' ? { code: 113 } : undefined));
    const b = launchdBackend({ run: r.run, home: '/Users/a', uid: 501 });
    const s = spec();
    expect(b.register(s)).toEqual([]);
    expect(b.definitionPath(s)).toBe(join(s.serviceDir!, 'io.matriarch.test.plist'));
    expect(readFileSync(b.definitionPath(s), 'utf8')).toContain('<string>io.matriarch.test</string>');
    expect(r.text().some((t) => t.includes('bootout'))).toBe(false);
  });

  test('默认路径：用户级 ~/Library/LaunchAgents，系统级 /Library/LaunchDaemons', () => {
    const b = launchdBackend({ run: fakeRunner().run, home: '/Users/a', uid: 501 });
    expect(b.definitionPath(spec({ serviceDir: undefined }))).toBe('/Users/a/Library/LaunchAgents/io.matriarch.test.plist');
    expect(b.definitionPath(spec({ serviceDir: undefined, scope: 'system' }))).toBe('/Library/LaunchDaemons/io.matriarch.test.plist');
  });

  test('start：未加载 → bootstrap gui/<uid> <plist> + kickstart', () => {
    const r = fakeRunner((c) => (c[1] === 'print' ? { code: 113 } : undefined));
    const b = launchdBackend({ run: r.run, home: '/Users/a', uid: 501 });
    const s = spec();
    b.register(s);
    r.calls.length = 0;
    b.start(s);
    const t = r.text();
    expect(t).toContain(`launchctl bootstrap gui/501 ${b.definitionPath(s)}`);
    expect(t).toContain('launchctl kickstart gui/501/io.matriarch.test');
  });

  test('start：gui 域不可用（无图形会话）时退到 user/<uid>', () => {
    const r = fakeRunner((c) => (c[1] === 'print' ? { code: 113 } : c[1] === 'bootstrap' && c[2] === 'gui/501' ? { code: 125, stderr: 'Domain does not support specified action' } : undefined));
    const b = launchdBackend({ run: r.run, home: '/Users/a', uid: 501 });
    const s = spec();
    b.register(s);
    b.start(s);
    expect(r.text()).toContain('launchctl kickstart user/501/io.matriarch.test');
  });

  test('start：已加载 → 只 kickstart；stop → bootout', () => {
    let loaded = true;
    const r = fakeRunner((c) => {
      if (c[1] === 'print') return c[2] === 'gui/501/io.matriarch.test' && loaded ? { code: 0, stdout: 'state = running\n\tpid = 4242\n' } : { code: 113 };
      if (c[1] === 'bootout') loaded = false;
      return undefined;
    });
    const b = launchdBackend({ run: r.run, home: '/Users/a', uid: 501 });
    const s = spec();
    b.register(s); // 已加载：register 会先卸下
    expect(r.text()).toContain('launchctl bootout gui/501/io.matriarch.test');
    loaded = true;
    r.calls.length = 0;
    b.start(s);
    expect(r.text().some((t) => t.includes('bootstrap'))).toBe(false);
    expect(r.text()).toContain('launchctl kickstart gui/501/io.matriarch.test');
    expect(b.status(s)).toEqual({ registered: true, running: true, pid: 4242, autostart: true });
    b.stop(s);
    expect(r.text()).toContain('launchctl bootout gui/501/io.matriarch.test');
    expect(b.status(s).running).toBe(false);
  });

  test('stop：真实 launchd 的 bootout 已卸下作业却返回 3（No such process）→ 视为成功；作业仍在 → 报错', () => {
    let loaded = true;
    const r = fakeRunner((c) => {
      if (c[1] === 'print') return c[2] === 'gui/501/io.matriarch.test' && loaded ? { code: 0, stdout: 'state = running\n' } : { code: 113 };
      if (c[1] === 'bootout') {
        loaded = false;
        return { code: 3, stderr: 'Boot-out failed: 3: No such process' };
      }
      return undefined;
    });
    const b = launchdBackend({ run: r.run, home: '/Users/a', uid: 501 });
    const s = spec();
    expect(() => b.stop(s)).not.toThrow();
    expect(b.status(s).running).toBe(false);

    const stuck = fakeRunner((c) => {
      if (c[1] === 'print') return c[2] === 'gui/501/io.matriarch.test' ? { code: 0, stdout: 'state = running\n' } : { code: 113 };
      if (c[1] === 'bootout') return { code: 5, stderr: 'Boot-out failed: 5: Input/output error' };
      return undefined;
    });
    expect(() => launchdBackend({ run: stuck.run, home: '/Users/a', uid: 501 }).stop(spec())).toThrow(/停止服务/);
  });

  test('系统级用 system 域', () => {
    const r = fakeRunner((c) => (c[1] === 'print' ? { code: 113 } : undefined));
    const b = launchdBackend({ run: r.run, home: '/Users/a', uid: 0 });
    const s = spec({ scope: 'system', runAsUser: 'alice' });
    b.register(s);
    b.start(s);
    expect(r.text()).toContain(`launchctl bootstrap system ${b.definitionPath(s)}`);
    expect(r.text()).toContain('launchctl kickstart system/io.matriarch.test');
  });

  test('setAutostart 只改写 plist，不停服务；unregister 停止并删除 plist', () => {
    const r = fakeRunner((c) => (c[1] === 'print' ? { code: 113 } : undefined));
    const b = launchdBackend({ run: r.run, home: '/Users/a', uid: 501 });
    const s = spec();
    b.register(s);
    r.calls.length = 0;
    b.setAutostart({ ...s, autostart: false });
    expect(readFileSync(b.definitionPath(s), 'utf8')).toContain('<key>RunAtLoad</key>\n  <false/>');
    expect(r.text().some((t) => t.includes('bootout') || t.includes('bootstrap'))).toBe(false);
    b.unregister(s);
    expect(existsSync(b.definitionPath(s))).toBe(false);
  });

  test('bootstrap 失败给出中文错误', () => {
    const r = fakeRunner((c) => (c[1] === 'print' ? { code: 113 } : c[1] === 'bootstrap' ? { code: 5, stderr: 'Input/output error' } : undefined));
    const b = launchdBackend({ run: r.run, home: '/Users/a', uid: 501 });
    const s = spec();
    b.register(s);
    expect(() => b.start(s)).toThrow(/启动服务失败.*Input\/output error/);
  });
});

describe('systemd 后端', () => {
  const ctx = (run: (c: string[]) => RunResult) => ({ run, home: '/home/a', env: {}, user: 'alice' });

  test('默认路径：用户级 ~/.config/systemd/user，系统级 /etc/systemd/system', () => {
    const b = systemdBackend(ctx(fakeRunner().run));
    expect(b.definitionPath(spec({ serviceDir: undefined, label: 'matriarch' }))).toBe('/home/a/.config/systemd/user/matriarch.service');
    expect(b.definitionPath(spec({ serviceDir: undefined, label: 'matriarch', scope: 'system' }))).toBe('/etc/systemd/system/matriarch.service');
  });

  test('用户级 register + 自启：link（自定义目录）、daemon-reload、enable、enable-linger', () => {
    const r = fakeRunner();
    const b = systemdBackend(ctx(r.run));
    const s = spec({ os: 'linux', label: 'matriarch' });
    expect(b.register(s)).toEqual([]);
    const file = b.definitionPath(s);
    expect(readFileSync(file, 'utf8')).toContain('ExecStart="/p/matriarch-server"');
    expect(r.text()).toEqual([`systemctl --user link ${file}`, 'systemctl --user daemon-reload', 'systemctl --user enable matriarch.service', 'loginctl enable-linger alice']);
  });

  test('enable-linger 失败只警告', () => {
    const r = fakeRunner((c) => (c[0] === 'loginctl' ? { code: 1, stderr: 'Access denied' } : undefined));
    const b = systemdBackend(ctx(r.run));
    const w = b.register(spec({ os: 'linux', label: 'matriarch' }));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('sudo loginctl enable-linger alice');
  });

  test('用户级关闭自启：仍开启 linger（否则退出登录 / 断开 SSH 后服务随之停止）', () => {
    const r = fakeRunner();
    const b = systemdBackend(ctx(r.run));
    const s = spec({ os: 'linux', label: 'matriarch', autostart: false });
    expect(b.register(s)).toEqual([]);
    expect(r.text()).toEqual([`systemctl --user link ${b.definitionPath(s)}`, 'systemctl --user daemon-reload', 'systemctl --user disable matriarch.service', 'loginctl enable-linger alice']);
    // autostart off 也一样
    r.calls.length = 0;
    expect(b.setAutostart(s)).toEqual([]);
    expect(r.text()).toContain('loginctl enable-linger alice');
  });

  test('用户级关闭自启且 linger 失败 → 警告：退出登录后服务会停止，并给出管理员命令', () => {
    const r = fakeRunner((c) => (c[0] === 'loginctl' ? { code: 1, stderr: 'Access denied' } : undefined));
    const b = systemdBackend(ctx(r.run));
    const w = b.register(spec({ os: 'linux', label: 'matriarch', autostart: false }));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('Access denied');
    expect(w[0]).toContain('退出登录');
    expect(w[0]).toContain('sudo loginctl enable-linger alice');
  });

  test('系统级关闭自启：disable，不调用 linger，不带 --user', () => {
    const r = fakeRunner();
    const b = systemdBackend(ctx(r.run));
    // 单元文件写到临时的 MATRIARCH_SERVICE_DIR（不碰 /etc/systemd/system）
    const s = spec({ os: 'linux', label: 'matriarch', scope: 'system', runAsUser: 'alice', autostart: false });
    b.register(s);
    expect(r.text()).toEqual([`systemctl link ${b.definitionPath(s)}`, 'systemctl daemon-reload', 'systemctl disable matriarch.service']);
    expect(readFileSync(b.definitionPath(s), 'utf8')).toContain('User=alice');
    expect(r.text().some((t) => t.includes('loginctl'))).toBe(false);
  });

  test('start / stop / status / unregister', () => {
    const r = fakeRunner((c) =>
      c.includes('show') ? { stdout: 'LoadState=loaded\nActiveState=active\nMainPID=777\nUnitFileState=enabled\n' } : undefined,
    );
    const b = systemdBackend(ctx(r.run));
    const s = spec({ os: 'linux', label: 'matriarch' });
    b.register(s);
    r.calls.length = 0;
    b.start(s);
    b.stop(s);
    expect(r.text()).toEqual(['systemctl --user start matriarch.service', 'systemctl --user stop matriarch.service']);
    expect(b.status(s)).toEqual({ registered: true, running: true, pid: 777, autostart: true });
    b.unregister(s);
    expect(existsSync(b.definitionPath(s))).toBe(false);
    expect(r.text()).toContain('systemctl --user disable matriarch.service');
  });

  test('status：未登记', () => {
    const r = fakeRunner((c) => (c.includes('show') ? { stdout: 'LoadState=not-found\nActiveState=inactive\nMainPID=0\nUnitFileState=\n' } : undefined));
    const b = systemdBackend(ctx(r.run));
    expect(b.status(spec({ os: 'linux', label: 'matriarch' }))).toEqual({ registered: false, running: false, pid: undefined, autostart: undefined });
  });
});

describe('Windows 计划任务后端', () => {
  const decode = (cmd: string[]) => (cmd[0] === 'powershell.exe' ? decodePsCommand(cmd[cmd.length - 1]!) : cmd.join(' '));

  test('register 通过 -EncodedCommand 执行注册脚本，并留存脚本文件', () => {
    const r = fakeRunner();
    const b = windowsBackend({ run: r.run });
    const s = spec({ os: 'win32', label: 'matriarch' });
    b.register(s);
    expect(r.calls[0]!.slice(0, 6)).toEqual(['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
    expect(decode(r.calls[0]!)).toContain("Register-ScheduledTask -TaskName 'matriarch'");
    expect(readFileSync(b.definitionPath(s), 'utf8')).toContain('Register-ScheduledTask');
  });

  const WIN_EXE = 'C:\\Program Files\\Matriarch\\matriarch-server.exe';
  /** 假 Runner：Get-Process 查询返回 procPath（undefined = 该 pid 没有进程）。 */
  const winRunner = (procPath: string | undefined) =>
    fakeRunner((c) => {
      if (c[0] !== 'powershell.exe' || !decode(c).includes('Get-Process')) return undefined;
      return procPath === undefined ? { stdout: 'running=0\r\n' } : { stdout: `running=1\r\npath=${procPath}\r\n` };
    });

  test('start / stop（pid 文件里的进程确是本服务 → 结束它）/ unregister', () => {
    // 路径比较不区分大小写
    const r = winRunner('c:\\program files\\matriarch\\MATRIARCH-SERVER.EXE');
    const b = windowsBackend({ run: r.run });
    const s = spec({ os: 'win32', label: 'matriarch', program: [WIN_EXE, 'serve'] });
    writeFileSync(s.pidFile, '9876\n');
    b.start(s);
    b.stop(s);
    b.unregister(s);
    const t = r.calls.map(decode);
    expect(t[0]).toBe("Start-ScheduledTask -TaskName 'matriarch'");
    expect(t[1]).toBe("Stop-ScheduledTask -TaskName 'matriarch' -ErrorAction SilentlyContinue");
    expect(t[2]).toContain('Get-Process -Id 9876');
    expect(t[3]).toBe('taskkill /PID 9876 /T /F');
    expect(t).toContain("Unregister-ScheduledTask -TaskName 'matriarch' -Confirm:$false -ErrorAction SilentlyContinue");
    expect(existsSync(s.pidFile)).toBe(false);
  });

  test('stop：pid 文件过期（进程已不在，或 pid 被别的程序复用）→ 不 taskkill，只删除 pid 文件', () => {
    for (const procPath of [undefined, 'C:\\Windows\\System32\\svchost.exe', '']) {
      const r = winRunner(procPath);
      const b = windowsBackend({ run: r.run });
      const s = spec({ os: 'win32', label: 'matriarch', program: [WIN_EXE, 'serve'] });
      writeFileSync(s.pidFile, '4242\n');
      b.stop(s);
      const t = r.calls.map(decode);
      expect(t.some((x) => x.includes('Get-Process -Id 4242'))).toBe(true);
      expect(t.some((x) => x.includes('taskkill') || x.includes('Stop-Process'))).toBe(false);
      expect(existsSync(s.pidFile)).toBe(false);
    }
  });

  test('status 解析任务状态与触发器数量', () => {
    const r = fakeRunner(() => ({ stdout: 'state=Running\r\ntriggers=1\r\n' }));
    const b = windowsBackend({ run: r.run });
    const s = spec({ os: 'win32', label: 'matriarch' });
    writeFileSync(s.pidFile, '55');
    expect(b.status(s)).toEqual({ registered: true, running: true, pid: 55, autostart: true });
    const r2 = fakeRunner(() => ({ stdout: 'state=NotFound\r\n' }));
    expect(windowsBackend({ run: r2.run }).status(spec({ os: 'win32' }))).toEqual({ registered: false, running: false, pid: undefined, autostart: undefined });
  });
});
