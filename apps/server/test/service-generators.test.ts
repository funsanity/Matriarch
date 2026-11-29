import { describe, expect, test } from 'bun:test';
import { launchdPlist } from '../src/service/launchd';
import { defaultLabel, defaultPrefix } from '../src/service/paths';
import { systemdUnit } from '../src/service/systemd';
import { decodePsCommand, windowsRegisterScript, windowsTaskAction } from '../src/service/windows';
import type { ServiceSpec } from '../src/service/types';

const mac: ServiceSpec = {
  os: 'darwin',
  scope: 'user',
  label: 'io.matriarch.server',
  program: ['/Users/a/Library/Application Support/Matriarch/server/matriarch-server', 'serve', '--config', '/Users/a/Library/Application Support/Matriarch/server/server.json'],
  workingDir: '/Users/a/Library/Application Support/Matriarch/server',
  logPath: '/Users/a/Library/Application Support/Matriarch/server/logs/server.log',
  pidFile: '/Users/a/Library/Application Support/Matriarch/server/logs/server.pid',
  env: { PATH: '/opt/homebrew/bin:/usr/bin', A: 'x<y&z' },
  autostart: true,
};

describe('默认路径', () => {
  test('各平台默认安装目录', () => {
    expect(defaultPrefix('darwin', 'user', {}, '/Users/a')).toBe('/Users/a/Library/Application Support/Matriarch/server');
    expect(defaultPrefix('linux', 'user', {}, '/home/a')).toBe('/home/a/.local/share/matriarch');
    expect(defaultPrefix('linux', 'user', { XDG_DATA_HOME: '/x' }, '/home/a')).toBe('/x/matriarch');
    expect(defaultPrefix('linux', 'system', {}, '/home/a')).toBe('/opt/matriarch');
    expect(defaultPrefix('darwin', 'system', {}, '/Users/a')).toBe('/opt/matriarch');
    expect(defaultPrefix('win32', 'user', { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'C:\\Users\\a')).toBe('C:\\Users\\a\\AppData\\Local\\Matriarch\\server');
    expect(defaultPrefix('win32', 'system', { ProgramData: 'C:\\ProgramData' }, 'C:\\Users\\a')).toBe('C:\\ProgramData\\Matriarch');
  });
  test('默认标签', () => {
    expect(defaultLabel('darwin')).toBe('io.matriarch.server');
    expect(defaultLabel('linux')).toBe('matriarch');
    expect(defaultLabel('win32')).toBe('matriarch');
  });
});

describe('launchd plist', () => {
  test('用户级、开机自启：RunAtLoad、KeepAlive 非零退出重启、日志、环境变量（XML 转义）', () => {
    const p = launchdPlist(mac);
    expect(p).toContain('<key>Label</key>\n  <string>io.matriarch.server</string>');
    expect(p).toContain('<string>/Users/a/Library/Application Support/Matriarch/server/matriarch-server</string>\n    <string>serve</string>\n    <string>--config</string>');
    expect(p).toContain('<key>RunAtLoad</key>\n  <true/>');
    expect(p).toContain('<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>');
    expect(p).toContain('<key>StandardOutPath</key>\n  <string>/Users/a/Library/Application Support/Matriarch/server/logs/server.log</string>');
    expect(p).toContain('<key>StandardErrorPath</key>');
    expect(p).toContain('<key>PATH</key>\n    <string>/opt/homebrew/bin:/usr/bin</string>');
    expect(p).toContain('<string>x&lt;y&amp;z</string>');
    expect(p).toContain('<key>WorkingDirectory</key>');
    expect(p).not.toContain('UserName');
    expect(p.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
  });

  test('关闭自启：RunAtLoad false，且不用隐含 RunAtLoad 的 SuccessfulExit（只在崩溃时重启）', () => {
    const p = launchdPlist({ ...mac, autostart: false });
    expect(p).toContain('<key>RunAtLoad</key>\n  <false/>');
    expect(p).not.toContain('SuccessfulExit');
    expect(p).toContain('<key>Crashed</key>\n    <true/>');
  });

  test('系统级：UserName = 安装用户', () => {
    const p = launchdPlist({ ...mac, scope: 'system', runAsUser: 'alice' });
    expect(p).toContain('<key>UserName</key>\n  <string>alice</string>');
  });
});

describe('systemd 单元', () => {
  const linux: ServiceSpec = {
    ...mac,
    os: 'linux',
    label: 'matriarch',
    program: ['/home/a/.local/share/matriarch/matriarch-server', 'serve', '--config', '/home/a/.local/share/matriarch/server.json'],
    workingDir: '/home/a/.local/share/matriarch',
    logPath: '/home/a/.local/share/matriarch/logs/server.log',
    env: { PATH: '/home/a/.local/bin:/usr/bin', ODD: 'a"b\\c 100%' },
  };

  test('用户级：ExecStart 引号、Environment 转义、% 转义、Restart=on-failure、日志追加、default.target', () => {
    const u = systemdUnit(linux);
    expect(u).toContain('ExecStart="/home/a/.local/share/matriarch/matriarch-server" "serve" "--config" "/home/a/.local/share/matriarch/server.json"');
    expect(u).toContain('Environment="PATH=/home/a/.local/bin:/usr/bin"');
    expect(u).toContain('Environment="ODD=a\\"b\\\\c 100%%"');
    expect(u).toContain('Restart=on-failure');
    expect(u).toContain('WorkingDirectory=/home/a/.local/share/matriarch');
    expect(u).toContain('StandardOutput=append:/home/a/.local/share/matriarch/logs/server.log');
    expect(u).toContain('StandardError=append:/home/a/.local/share/matriarch/logs/server.log');
    expect(u).toContain('WantedBy=default.target');
    expect(u).not.toContain('User=');
  });

  test('系统级：User=安装用户、multi-user.target', () => {
    const u = systemdUnit({ ...linux, scope: 'system', runAsUser: 'alice' });
    expect(u).toContain('User=alice');
    expect(u).toContain('WantedBy=multi-user.target');
  });

  test('ExecStart 里的 $ 与 % 被转义', () => {
    const u = systemdUnit({ ...linux, program: ['/opt/m$x/50%/matriarch-server', 'serve'] });
    expect(u).toContain('ExecStart="/opt/m$$x/50%%/matriarch-server" "serve"');
  });
});

describe('Windows 计划任务', () => {
  const win: ServiceSpec = {
    os: 'win32',
    scope: 'user',
    label: 'matriarch',
    program: ["C:\\Users\\o'neil\\AppData\\Local\\Matriarch\\server\\matriarch-server.exe", 'serve', '--config', 'C:\\Users\\o\'neil\\AppData\\Local\\Matriarch\\server\\server.json', '--log', 'C:\\x\\server.log'],
    workingDir: "C:\\Users\\o'neil\\AppData\\Local\\Matriarch\\server",
    logPath: 'C:\\x\\server.log',
    pidFile: 'C:\\x\\server.pid',
    env: {},
    autostart: true,
  };

  test('动作：隐藏窗口的 PowerShell 包装，-EncodedCommand 里调用服务端并传回退出码', () => {
    const a = windowsTaskAction(win);
    expect(a.execute).toBe('powershell.exe');
    expect(a.argument).toMatch(/^-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand [A-Za-z0-9+/=]+$/);
    const inner = decodePsCommand(a.argument.split(' ').pop()!);
    expect(inner).toBe("& 'C:\\Users\\o''neil\\AppData\\Local\\Matriarch\\server\\matriarch-server.exe' 'serve' '--config' 'C:\\Users\\o''neil\\AppData\\Local\\Matriarch\\server\\server.json' '--log' 'C:\\x\\server.log'; exit $LASTEXITCODE");
  });

  test('用户级 + 自启：登录时触发、以当前用户交互身份运行、失败重启、无执行时限', () => {
    const s = windowsRegisterScript(win);
    expect(s).toContain("$ErrorActionPreference = 'Stop'");
    expect(s).toContain('New-ScheduledTaskTrigger -AtLogOn -User $me');
    expect(s).toContain('-LogonType Interactive');
    expect(s).toContain('-RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)');
    expect(s).toContain('-ExecutionTimeLimit ([TimeSpan]::Zero)');
    expect(s).toContain("Register-ScheduledTask -TaskName 'matriarch'");
    expect(s).toContain('-Trigger $trigger');
    expect(s).toContain('-Force');
    expect(s).toContain("-WorkingDirectory 'C:\\Users\\o''neil\\AppData\\Local\\Matriarch\\server'");
  });

  test('关闭自启：不带触发器', () => {
    const s = windowsRegisterScript({ ...win, autostart: false });
    expect(s).not.toContain('New-ScheduledTaskTrigger');
    expect(s).not.toContain('-Trigger');
  });

  test('系统级：开机触发、S4U（以安装用户身份，无需保存密码）', () => {
    const s = windowsRegisterScript({ ...win, scope: 'system' });
    expect(s).toContain('New-ScheduledTaskTrigger -AtStartup');
    expect(s).toContain('-LogonType S4U');
  });
});
