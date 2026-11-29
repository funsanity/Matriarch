import { afterAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PLATFORM_KEYS } from '@matriarch/shared/platforms';
import { VERSION } from '@matriarch/shared/version';
import { buildPlan, bundleReadme, cacheEnv, shouldAdhocSign, ortLibFiles, parseBuildArgs, releasePlan, sha256File, tarGz, wrapperFiles, writeZip } from '../../../scripts/build';

const root = resolve(import.meta.dir, '../../..');
const TEMP = join(root, 'temp');
mkdirSync(TEMP, { recursive: true });
const tmp = mkdtempSync(join(TEMP, 'build-release-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test('命令行：默认本机；--target windows；--release [--platforms a,b]（默认全部平台）', () => {
  expect(parseBuildArgs([])).toEqual({ mode: 'native' });
  expect(parseBuildArgs(['--target', 'windows'])).toEqual({ mode: 'windows' });
  expect(parseBuildArgs(['--release'])).toEqual({ mode: 'release', platforms: [...PLATFORM_KEYS] });
  expect(parseBuildArgs(['--release', '--platforms', 'linux-x64,darwin-arm64'])).toEqual({ mode: 'release', platforms: ['linux-x64', 'darwin-arm64'] });
  expect(parseBuildArgs(['--release', '--platforms=windows-x64'])).toEqual({ mode: 'release', platforms: ['windows-x64'] });
  expect(() => parseBuildArgs(['--release', '--platforms', 'amiga-m68k'])).toThrow(/未知平台/);
  expect(() => parseBuildArgs(['--platforms', 'linux-x64'])).toThrow(/--release/);
  expect(() => parseBuildArgs(['--release', '--target', 'windows'])).toThrow();
});

test('交叉编译缓存：未设置 BUN_INSTALL_CACHE_DIR 时用项目内 temp/bun-cache（不写 ~/.bun）', () => {
  expect(cacheEnv({ PATH: '/bin' }, '/r').BUN_INSTALL_CACHE_DIR).toBe(join('/r', 'temp', 'bun-cache'));
  expect(cacheEnv({ BUN_INSTALL_CACHE_DIR: '/c' }, '/r').BUN_INSTALL_CACHE_DIR).toBe('/c');
});

test('本机构建：额外把员工端复制到 output/clients/<clientFileName>，README 列出全部 install 工具', () => {
  const n = buildPlan('native', root, { platform: 'darwin', arch: 'arm64' });
  expect(n.clientCopy).toEqual({ from: 'matriarch', to: join('clients', 'matriarch-darwin-arm64') });
  expect(n.readme).toContain('claude|codex|gemini|cursor|vscode');
  const l = buildPlan('native', root, { platform: 'linux', arch: 'x64' });
  expect(l.clientCopy?.to).toBe(join('clients', 'matriarch-linux-x64'));
  const w = buildPlan('windows', root);
  expect(w.clientCopy).toEqual({ from: 'matriarch.exe', to: join('clients', 'matriarch-windows-x64.exe') });
  expect(buildPlan('native', root, { platform: 'freebsd', arch: 'x64' }).clientCopy).toBeUndefined();
});

test('发布计划：员工端全部平台各编译一次；每个平台一个安装包目录 + 压缩包（Windows 用 zip）', () => {
  const p = releasePlan(root, ['darwin-arm64', 'windows-x64']);
  const rel = join(root, 'output', 'release');
  expect(p.releaseDir).toBe(rel);
  expect(p.clients.map((c) => [c.key, c.target, c.outfile])).toEqual([
    ['darwin-arm64', 'bun-darwin-arm64', join(rel, 'clients', 'matriarch-darwin-arm64')],
    ['darwin-x64', 'bun-darwin-x64', join(rel, 'clients', 'matriarch-darwin-x64')],
    ['linux-x64', 'bun-linux-x64', join(rel, 'clients', 'matriarch-linux-x64')],
    ['linux-arm64', 'bun-linux-arm64', join(rel, 'clients', 'matriarch-linux-arm64')],
    ['windows-x64', 'bun-windows-x64', join(rel, 'clients', 'matriarch-windows-x64.exe')],
  ]);
  expect(p.bundles.map((b) => b.key)).toEqual(['darwin-arm64', 'windows-x64']);
  const [mac, win] = p.bundles as [any, any];
  expect(mac).toMatchObject({
    name: 'matriarch-server-darwin-arm64', dir: join(rel, 'matriarch-server-darwin-arm64'), target: 'bun-darwin-arm64',
    server: 'matriarch-server', ort: { platform: 'darwin', arch: 'arm64' }, archive: join(rel, 'matriarch-server-darwin-arm64.tar.gz'),
  });
  expect(win).toMatchObject({
    name: 'matriarch-server-windows-x64', target: 'bun-windows-x64', server: 'matriarch-server.exe',
    ort: { platform: 'win32', arch: 'x64' }, archive: join(rel, 'matriarch-server-windows-x64.zip'),
  });
  expect(p.sums).toBe(join(rel, 'SHA256SUMS.txt'));
});

test('onnxruntime：每个平台只带服务端预加载需要的动态库（linux 是 libonnxruntime.so.1），且 onnxruntime-node 里都有', () => {
  const transformersDir = join(Bun.resolveSync('@huggingface/transformers/package.json', join(root, 'apps/server')), '..');
  const napi = join(Bun.resolveSync('onnxruntime-node/package.json', transformersDir), '..', 'bin', 'napi-v3');
  const expected: Record<string, RegExp[]> = {
    'darwin-arm64': [/^libonnxruntime\.\d[\d.]*\.dylib$/],
    'darwin-x64': [/^libonnxruntime\.\d[\d.]*\.dylib$/],
    'linux-x64': [/^libonnxruntime\.so\.1$/],
    'linux-arm64': [/^libonnxruntime\.so\.1$/],
    'windows-x64': [/^DirectML\.dll$/, /^onnxruntime\.dll$/],
  };
  for (const b of releasePlan(root, [...PLATFORM_KEYS]).bundles) {
    const files = ortLibFiles(b.ort.platform, readdirSync(join(napi, b.ort.platform, b.ort.arch)));
    expect(files.length).toBe(expected[b.key]!.length);
    files.sort().forEach((f, i) => expect(f).toMatch(expected[b.key]![i]!));
  }
});

test('安装包里的一键安装入口：install.sh（POSIX sh）；Windows 为 install.ps1 与 install.cmd（CRLF）', () => {
  const unix = wrapperFiles('linux-x64');
  expect(Object.keys(unix)).toEqual(['install.sh']);
  const sh = unix['install.sh']!;
  expect(sh.startsWith('#!/bin/sh\n')).toBe(true);
  expect(sh).toContain('cd "$(dirname "$0")"');
  expect(sh).toContain('exec ./matriarch-server install "$@"');
  writeFileSync(join(tmp, 'install.sh'), sh);
  expect(Bun.spawnSync(['/bin/sh', '-n', join(tmp, 'install.sh')]).exitCode).toBe(0);
  const win = wrapperFiles('windows-x64');
  expect(Object.keys(win).sort()).toEqual(['install.cmd', 'install.ps1']);
  expect(win['install.cmd']).toContain('"%~dp0matriarch-server.exe" install %*');
  expect(win['install.cmd']!.split('\n').slice(0, -1).every((l) => l.endsWith('\r'))).toBe(true);
  expect(/^[\x00-\x7f]*$/.test(win['install.cmd']!)).toBe(true); // cmd.exe 按本地代码页读批处理：只用 ASCII
  expect(win['install.ps1']).toContain("Join-Path $PSScriptRoot 'matriarch-server.exe'");
  expect(win['install.ps1']).toContain('install @args');
  expect(win['install.ps1']!.startsWith('﻿')).toBe(true); // PowerShell 5.1 读无 BOM 的脚本按本地代码页解码
});

test('安装包 README（中文）：一键安装、停止/启动/状态/自启/卸载、员工安装、环境要求、离线向量模型', () => {
  for (const key of ['darwin-arm64', 'windows-x64'] as const) {
    const r = bundleReadme(key);
    expect(r).toContain(VERSION);
    for (const s of ['一键安装', 'matriarch-server stop', 'matriarch-server start', 'matriarch-server status', 'matriarch-server autostart on|off', 'matriarch-server uninstall', '--purge',
      'install.sh?name=', 'install.ps1?name=', 'matriarch install', 'matriarch pause', 'matriarch self-uninstall', 'git', 'claude', 'codex', '--model-dir', '--hf-mirror', 'bge-small-zh-v1.5', 'model_quantized.onnx', 'doctor', 'config get|set', 'logs'])
      expect([key, s, r.includes(s)]).toEqual([key, s, true]);
  }
  expect(bundleReadme('linux-x64')).toContain('./install.sh');
  expect(bundleReadme('windows-x64')).toContain('install.cmd');
  expect(bundleReadme('windows-x64')).toContain('\r\n');
});

test('macOS 安装包未公证：install.sh 先去掉解压继承的 com.apple.quarantine（仅 Darwin），README 说明手动办法；Linux 包不带', () => {
  const XATTR = 'xattr -dr com.apple.quarantine "$(dirname "$0")" 2>/dev/null || true';
  for (const key of ['darwin-arm64', 'darwin-x64'] as const) {
    const sh = wrapperFiles(key)['install.sh']!;
    expect(sh).toContain(XATTR);
    expect(sh).toContain('[ "$(uname -s)" = Darwin ]');
    expect(sh.indexOf(XATTR)).toBeLessThan(sh.indexOf('exec ./matriarch-server install'));
    const f = join(tmp, `install-${key}.sh`);
    writeFileSync(f, sh);
    expect(Bun.spawnSync(['/bin/sh', '-n', f]).exitCode).toBe(0);
    // 实跑：假的 matriarch-server 原样回显参数；从别的目录调用也能找到；xattr 失败也不影响（|| true）
    const dir = join(tmp, `run-${key}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'install.sh'), sh);
    writeFileSync(join(dir, 'matriarch-server'), '#!/bin/sh\necho "ran $*"\n');
    chmodSync(join(dir, 'install.sh'), 0o755);
    chmodSync(join(dir, 'matriarch-server'), 0o755);
    const r = Bun.spawnSync(['/bin/sh', join(dir, 'install.sh'), '--yes'], { cwd: tmp });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString().trim()).toBe('ran install --yes');
    const readme = bundleReadme(key);
    for (const s of ['com.apple.quarantine', 'xattr -dr com.apple.quarantine', '右键', '打开', '无法验证开发者'])
      expect([key, s, readme.includes(s)]).toEqual([key, s, true]);
  }
  for (const key of ['linux-x64', 'linux-arm64'] as const) {
    expect(wrapperFiles(key)['install.sh']).not.toContain('xattr');
    expect(bundleReadme(key)).not.toContain('com.apple.quarantine');
  }
});

test('交叉编译的 macOS 程序签名会失效：只在 macOS 构建机上对 darwin 目标重新做 ad-hoc 签名', () => {
  expect(shouldAdhocSign('darwin-x64', 'darwin')).toBe(true);
  expect(shouldAdhocSign('darwin-arm64', 'darwin')).toBe(true);
  expect(shouldAdhocSign('linux-x64', 'darwin')).toBe(false);
  expect(shouldAdhocSign('windows-x64', 'darwin')).toBe(false);
  expect(shouldAdhocSign('darwin-x64', 'linux')).toBe(false);
});

test('tar.gz 保留可执行位；zip（纯 TS）可被 unzip 校验与解出', async () => {
  const src = join(tmp, 'pkg');
  mkdirSync(join(src, 'sub'), { recursive: true });
  writeFileSync(join(src, 'run'), '#!/bin/sh\necho hi\n');
  chmodSync(join(src, 'run'), 0o755);
  writeFileSync(join(src, 'sub', 'data.txt'), '中文内容\n'.repeat(1000));
  writeFileSync(join(src, 'empty'), '');

  const tgz = join(tmp, 'pkg.tar.gz');
  tarGz(tmp, 'pkg', tgz);
  const out = join(tmp, 'x-tar');
  mkdirSync(out);
  expect(Bun.spawnSync(['tar', '-xzf', tgz, '-C', out]).exitCode).toBe(0);
  expect(statSync(join(out, 'pkg', 'run')).mode & 0o111).toBe(0o111);
  expect(readFileSync(join(out, 'pkg', 'sub', 'data.txt'), 'utf8')).toBe('中文内容\n'.repeat(1000));
  const listing = Bun.spawnSync(['tar', '-tzf', tgz]).stdout.toString();
  expect(listing).not.toContain('._'); // 没有 macOS 的 AppleDouble 文件

  const zip = join(tmp, 'pkg.zip');
  await writeZip(tmp, 'pkg', zip);
  const unzip = Bun.spawnSync(['unzip', '-v'], { stdout: 'ignore', stderr: 'ignore' });
  if (unzip.exitCode === 0) {
    const t = Bun.spawnSync(['unzip', '-t', zip]);
    expect(t.stdout.toString()).toContain('No errors detected');
    const zout = join(tmp, 'x-zip');
    expect(Bun.spawnSync(['unzip', '-q', zip, '-d', zout]).exitCode).toBe(0);
    expect(readFileSync(join(zout, 'pkg', 'sub', 'data.txt'), 'utf8')).toBe('中文内容\n'.repeat(1000));
    expect(readFileSync(join(zout, 'pkg', 'empty'), 'utf8')).toBe('');
    expect(statSync(join(zout, 'pkg', 'run')).mode & 0o111).toBe(0o111);
  }
  expect(existsSync(zip)).toBe(true);

  const sum = await sha256File(join(src, 'run'));
  expect(sum).toBe(new Bun.CryptoHasher('sha256').update('#!/bin/sh\necho hi\n').digest('hex'));
});
