import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  addPosixPath, posixRcFiles, removePosixPath, windowsAddPathCommand, windowsCleanupCommand, windowsRemovePathCommand,
} from '../src/onboard/pathenv';

const root = resolve('temp/client-tests/onboard-path');
const home = join(root, 'fake-home');
const bin = join(root, 'mhome', 'bin');
beforeEach(() => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const rel = (files: string[]) => files.map((f) => f.slice(home.length + 1));

test('按 $SHELL 选择 rc 文件：zsh / bash（macOS 另加登录文件，都不存在时为 .bash_profile）/ fish / 其他 → .profile；ZDOTDIR 生效', () => {
  expect(rel(posixRcFiles({ HOME: home, SHELL: '/bin/zsh' }, 'darwin'))).toEqual(['.zshrc']);
  expect(posixRcFiles({ HOME: home, SHELL: '/bin/zsh', ZDOTDIR: join(home, 'zd') }, 'darwin')).toEqual([join(home, 'zd', '.zshrc')]);
  expect(rel(posixRcFiles({ HOME: home, SHELL: '/bin/bash' }, 'darwin'))).toEqual(['.bashrc', '.bash_profile']);
  expect(rel(posixRcFiles({ HOME: home, SHELL: '/usr/bin/bash' }, 'linux'))).toEqual(['.bashrc']);
  expect(rel(posixRcFiles({ HOME: home, SHELL: '/usr/local/bin/fish' }, 'linux'))).toEqual(['.config/fish/conf.d/matriarch.fish']);
  expect(rel(posixRcFiles({ HOME: home, SHELL: '/bin/dash' }, 'linux'))).toEqual(['.profile']);
  expect(rel(posixRcFiles({ HOME: home }, 'linux'))).toEqual(['.profile']);
});

test('PATH 标记块：幂等追加、保留原内容、卸载逐字节恢复；新建的文件卸载后删除', () => {
  const env = { HOME: home, SHELL: '/bin/bash' };
  const orig = '# 我的 bashrc\nalias ll="ls -l"\n';
  writeFileSync(join(home, '.bashrc'), orig);
  const first = addPosixPath(bin, env, 'darwin');
  expect(first).toEqual([{ file: join(home, '.bashrc'), created: false }, { file: join(home, '.bash_profile'), created: true }]);
  addPosixPath(bin, env, 'darwin');
  const rc = readFileSync(join(home, '.bashrc'), 'utf8');
  expect(rc.startsWith(orig)).toBe(true);
  expect(rc.split('# matriarch:begin').length - 1).toBe(1);
  expect(rc).toContain(`export PATH="${bin}:$PATH"`);
  expect(rc).toContain('# matriarch:end');

  const removed = removePosixPath(first);
  expect(removed.sort()).toEqual([join(home, '.bash_profile'), join(home, '.bashrc')].sort());
  expect(readFileSync(join(home, '.bashrc'), 'utf8')).toBe(orig);
  expect(existsSync(join(home, '.bash_profile'))).toBe(false);
});

test('macOS + bash：写进 bash 登录时实际读取的第一个文件（.bash_profile → .bash_login → .profile），不新建 .bash_profile 遮住已有的 .profile', () => {
  const env = { HOME: home, SHELL: '/bin/bash' };
  const profile = '# Homebrew\neval "$(/opt/homebrew/bin/brew shellenv)"\nexport NVM_DIR="$HOME/.nvm"\n';
  writeFileSync(join(home, '.profile'), profile);
  expect(rel(posixRcFiles(env, 'darwin'))).toEqual(['.bashrc', '.profile']);
  const recs = addPosixPath(bin, env, 'darwin');
  expect(recs).toEqual([{ file: join(home, '.bashrc'), created: true }, { file: join(home, '.profile'), created: false }]);
  expect(existsSync(join(home, '.bash_profile'))).toBe(false);
  expect(readFileSync(join(home, '.profile'), 'utf8')).toContain(`export PATH="${bin}:$PATH"`);
  removePosixPath(recs);
  expect(readFileSync(join(home, '.profile'), 'utf8')).toBe(profile);
  expect(existsSync(join(home, '.bashrc'))).toBe(false);

  writeFileSync(join(home, '.bash_login'), 'export A=1\n');
  expect(rel(posixRcFiles(env, 'darwin'))).toEqual(['.bashrc', '.bash_login']);
  writeFileSync(join(home, '.bash_profile'), 'export B=1\n');
  expect(rel(posixRcFiles(env, 'darwin'))).toEqual(['.bashrc', '.bash_profile']);
  // Linux 的 bash 照旧只写 .bashrc
  expect(rel(posixRcFiles(env, 'linux'))).toEqual(['.bashrc']);
});

test('removePosixPath 没有安装记录时也清理 .bash_login 中的标记块', () => {
  writeFileSync(join(home, '.bash_login'), 'export A=1\n');
  addPosixPath(bin, { HOME: home, SHELL: '/bin/bash' }, 'darwin');
  expect(readFileSync(join(home, '.bash_login'), 'utf8')).toContain('# matriarch:begin');
  expect(removePosixPath(undefined, { HOME: home })).toContain(join(home, '.bash_login'));
  expect(readFileSync(join(home, '.bash_login'), 'utf8')).toBe('export A=1\n');
});

test('fish：conf.d 独立文件用 fish_add_path；路径中的特殊字符被转义', () => {
  const env = { HOME: home, SHELL: '/opt/homebrew/bin/fish' };
  const weird = join(root, 'a "b" $c', 'bin');
  addPosixPath(weird, env, 'darwin');
  const f = readFileSync(join(home, '.config/fish/conf.d/matriarch.fish'), 'utf8');
  expect(f).toContain('fish_add_path');
  expect(f).toContain('a \\"b\\" \\$c');
  addPosixPath(bin, { HOME: home, SHELL: '/bin/zsh' }, 'darwin');
  expect(readFileSync(join(home, '.zshrc'), 'utf8')).toContain(`export PATH="${bin}:$PATH"`);
});

test('removePosixPath 未给记录时清理所有候选 rc 文件中的标记块', () => {
  writeFileSync(join(home, '.zshrc'), 'x=1\n');
  addPosixPath(bin, { HOME: home, SHELL: '/bin/zsh' }, 'darwin');
  addPosixPath(bin, { HOME: home, SHELL: '/bin/sh' }, 'linux');
  const removed = removePosixPath(undefined, { HOME: home });
  expect(removed.sort()).toEqual([join(home, '.profile'), join(home, '.zshrc')].sort());
  expect(readFileSync(join(home, '.zshrc'), 'utf8')).toBe('x=1\n');
  // 没有安装记录时不知道 .profile 是否我们新建，只删块、保留文件
  expect(readFileSync(join(home, '.profile'), 'utf8')).toBe('');
});

test('Windows：用户 PATH 增删通过 powershell SetEnvironmentVariable，单引号转义', () => {
  const b = "C:\\Users\\o'neil\\AppData\\Roaming\\Matriarch\\bin";
  const add = windowsAddPathCommand(b);
  expect(add.slice(0, 3)).toEqual(['powershell', '-NoProfile', '-Command']);
  expect(add[3]).toContain("$b='C:\\Users\\o''neil\\AppData\\Roaming\\Matriarch\\bin'");
  expect(add[3]).toContain("[Environment]::GetEnvironmentVariable('Path','User')");
  expect(add[3]).toContain("[Environment]::SetEnvironmentVariable('Path'");
  expect(add[3]).toContain("'User')");
  expect(add[3]).toContain('-notcontains $b');
  const rm = windowsRemovePathCommand(b);
  expect(rm[3]).toContain('Where-Object');
  expect(rm[3]).toContain('-ne $b');
});

test('Windows：运行中的 exe 无法删除 → 分离的 cmd 延迟删除该 exe，再用不递归的 rmdir 删空目录', () => {
  const cmd = windowsCleanupCommand('C:\\Users\\a b\\AppData\\Roaming\\Matriarch\\bin\\matriarch.exe', ['C:\\Users\\a b\\AppData\\Roaming\\Matriarch\\bin', 'C:\\Users\\a b\\AppData\\Roaming\\Matriarch']);
  expect(cmd.slice(0, 4)).toEqual(['cmd', '/d', '/s', '/c']);
  expect(cmd[4]).toBe('"ping -n 3 127.0.0.1 >nul & del /f /q "C:\\Users\\a b\\AppData\\Roaming\\Matriarch\\bin\\matriarch.exe" & rmdir "C:\\Users\\a b\\AppData\\Roaming\\Matriarch\\bin" & rmdir "C:\\Users\\a b\\AppData\\Roaming\\Matriarch""');
});
