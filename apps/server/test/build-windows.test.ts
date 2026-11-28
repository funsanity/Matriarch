import { expect, test } from 'bun:test';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildPlan, parseTarget } from '../../../scripts/build';

const root = resolve(import.meta.dir, '../../..');

test('构建计划：--target windows → bun-windows-x64、output/windows/*.exe、onnxruntime win32-x64', () => {
  expect(parseTarget([])).toBe('native');
  expect(parseTarget(['--target', 'windows'])).toBe('windows');
  expect(parseTarget(['--target=windows'])).toBe('windows');
  expect(() => parseTarget(['--target', 'amiga'])).toThrow();
  const w = buildPlan('windows', root);
  expect(w.compileTarget).toBe('bun-windows-x64');
  expect(w.outDir).toBe(join(root, 'output', 'windows'));
  expect(w.executables.map((e) => e.outfile)).toEqual(['matriarch-server.exe', 'matriarch.exe']);
  expect(w.ort).toEqual({ platform: 'win32', arch: 'x64' });
  expect(w.readme).toContain('%APPDATA%\\Matriarch');
  const n = buildPlan('native', root, { platform: 'darwin', arch: 'arm64' });
  expect(n.compileTarget).toBeUndefined();
  expect(n.executables.map((e) => e.outfile)).toEqual(['matriarch-server', 'matriarch']);
  expect(n.ort).toEqual({ platform: 'darwin', arch: 'arm64' });
});

test('onnxruntime-node 自带 win32-x64 预编译库（交叉编译时复制）', () => {
  const transformersDir = join(Bun.resolveSync('@huggingface/transformers/package.json', join(root, 'apps/server')), '..');
  const ortDir = join(Bun.resolveSync('onnxruntime-node/package.json', transformersDir), '..', 'bin', 'napi-v3', 'win32', 'x64');
  expect(existsSync(join(ortDir, 'onnxruntime.dll'))).toBe(true);
  expect(existsSync(join(ortDir, 'onnxruntime_binding.node'))).toBe(true);
});

/** 真正交叉编译（慢，首次需下载 Bun 的 Windows 运行时）：只在 MATRIARCH_BUILD_WINDOWS=1 时跑。 */
test.skipIf(process.env.MATRIARCH_BUILD_WINDOWS !== '1')('交叉编译产物存在：matriarch-server.exe、matriarch.exe（PE 格式）与 onnxruntime.dll', async () => {
  const p = Bun.spawnSync([process.execPath, join(root, 'scripts/build.ts'), '--target', 'windows'], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  const out = join(root, 'output', 'windows');
  for (const f of ['matriarch-server.exe', 'matriarch.exe']) {
    const file = join(out, f);
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).size).toBeGreaterThan(10_000_000);
    expect(readFileSync(file).subarray(0, 2).toString('latin1')).toBe('MZ'); // Windows PE 可执行文件头
  }
  expect(existsSync(join(out, 'onnxruntime', 'onnxruntime.dll'))).toBe(true);
  expect(existsSync(join(out, 'onnxruntime', 'onnxruntime_binding.node'))).toBe(false);
}, 600_000);
