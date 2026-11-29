import { expect, test } from 'bun:test';
import { installCommands, isInstallName, uninstallCommands } from '../src/install';

test('员工安装命令：unix 用 curl | sh，Windows 用 irm | iex；去掉地址末尾的 /', () => {
  expect(installCommands('http://srv:8741/')).toEqual({
    unix: 'curl -fsSL "http://srv:8741/install.sh" | sh',
    windows: 'irm "http://srv:8741/install.ps1" | iex',
  });
  expect(installCommands('http://srv:8741', 'alice')).toEqual({
    unix: 'curl -fsSL "http://srv:8741/install.sh?name=alice" | sh',
    windows: 'irm "http://srv:8741/install.ps1?name=alice" | iex',
  });
});

test('账号名不合规（中文、空格、引号）时命令里不带 ?name=', () => {
  expect(installCommands('http://srv', '张三').unix).toBe('curl -fsSL "http://srv/install.sh" | sh');
  expect(installCommands('http://srv', 'a"b').windows).toBe('irm "http://srv/install.ps1" | iex');
});

test('账号名白名单：[A-Za-z0-9._@-]{1,64}', () => {
  for (const ok of ['alice', 'a.b-c_d', 'bob@corp.com', 'x'.repeat(64)]) expect(isInstallName(ok)).toBe(true);
  for (const bad of ['', 'x'.repeat(65), '张三', 'a b', "a'b", 'a;b', 'a$b', 'a\nb', '`id`']) expect(isInstallName(bad)).toBe(false);
});

test('卸载命令', () => {
  expect(uninstallCommands('http://srv:8741')).toEqual({
    unix: 'curl -fsSL "http://srv:8741/uninstall.sh" | sh',
    windows: 'irm "http://srv:8741/uninstall.ps1" | iex',
  });
});
