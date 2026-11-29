import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { formatChecks, runChecks, type DoctorInput, type DoctorProbes } from '../src/service/doctor';
import { downloadModel, MODEL_FILES, modelEndpoints, modelPresent } from '../src/service/model';
import { findFreePort, isPortFree, primaryLanIPv4 } from '../src/service/net';

const tmpRoot = resolve(import.meta.dir, '../../../temp/test-service-doctor');
mkdirSync(tmpRoot, { recursive: true });
const MODEL = 'Xenova/bge-small-zh-v1.5';

function putModel(modelDir: string) {
  for (const f of MODEL_FILES) {
    const p = join(modelDir, MODEL, f);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, 'x');
  }
}

describe('网络工具', () => {
  test('primaryLanIPv4：跳过回环、链路本地与虚拟网卡，优先 192.168 / 10 / 172.16-31', () => {
    const ifaces = {
      lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
      utun3: [{ address: '100.64.0.2', family: 'IPv4', internal: false }],
      en7: [{ address: '169.254.10.2', family: 'IPv4', internal: false }],
      en0: [
        { address: 'fe80::1', family: 'IPv6', internal: false },
        { address: '192.168.1.23', family: 'IPv4', internal: false },
      ],
    };
    expect(primaryLanIPv4(ifaces as never)).toBe('192.168.1.23');
    expect(primaryLanIPv4({ lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }] } as never)).toBeNull();
    expect(primaryLanIPv4({ eth0: [{ address: '8.8.4.4', family: 'IPv4', internal: false }] } as never)).toBe('8.8.4.4');
  });

  test('isPortFree / findFreePort', async () => {
    const srv = createServer();
    await new Promise<void>((r) => srv.listen(0, '0.0.0.0', () => r()));
    const port = (srv.address() as { port: number }).port;
    try {
      expect(await isPortFree(port)).toBe(false);
      const next = await findFreePort(port);
      expect(next).not.toBe(port);
      expect(await isPortFree(next!)).toBe(true);
    } finally {
      srv.close();
    }
  });
});

describe('环境检查', () => {
  const probes = (over: Partial<DoctorProbes> = {}): DoctorProbes => ({
    which: (cmd) => (cmd === 'git' ? '/usr/bin/git' : cmd === 'claude' ? '/home/a/.local/bin/claude' : null),
    portFree: async () => true,
    matriarchOnPort: async () => false,
    ...over,
  });
  const input = (over: Partial<DoctorInput> = {}): DoctorInput => {
    const base = mkdtempSync(join(tmpRoot, 'chk-'));
    const binDir = join(base, 'bin');
    mkdirSync(join(binDir, 'onnxruntime'), { recursive: true });
    writeFileSync(join(binDir, 'onnxruntime', 'libonnxruntime.1.21.0.dylib'), '');
    putModel(join(base, 'data', 'models'));
    return { os: 'darwin', port: 8741, dataDir: join(base, 'data'), modelDir: join(base, 'data', 'models'), pathEnv: '/usr/bin', binDir, devMode: false, ...over };
  };

  test('全部通过', async () => {
    const res = await runChecks(input(), probes());
    expect(res.map((r) => [r.id, r.level])).toEqual([
      ['port', 'ok'],
      ['data', 'ok'],
      ['git', 'ok'],
      ['model-cli', 'ok'],
      ['onnxruntime', 'ok'],
      ['model', 'ok'],
    ]);
    const text = formatChecks(res);
    expect(text).toContain('✓ 端口 8741');
    expect(text).toContain('claude');
  });

  test('缺 git / 模型 CLI / onnxruntime / 向量模型 → 警告并给出中文修复建议', async () => {
    const i = input();
    const res = await runChecks({ ...i, binDir: join(i.binDir, 'nope'), modelDir: join(i.dataDir, 'empty') }, probes({ which: () => null }));
    const by = Object.fromEntries(res.map((r) => [r.id, r]));
    expect(by.git!.level).toBe('warn');
    expect(by.git!.detail).toContain('Git 镜像');
    expect(by['model-cli']!.level).toBe('warn');
    expect(by['model-cli']!.fix).toContain('模型');
    expect(by.onnxruntime!.level).toBe('warn');
    expect(by.model!.level).toBe('warn');
    expect(by.model!.fixable).toBe(true);
    expect(formatChecks(res)).toContain('⚠');
    expect(formatChecks(res)).toContain('doctor --fix');
  });

  test('--no-model：模型项为警告（检索用关键词），不可修复', async () => {
    const i = input();
    const res = await runChecks({ ...i, modelDir: join(i.dataDir, 'empty'), skipModel: true }, probes());
    const m = res.find((r) => r.id === 'model')!;
    expect(m.level).toBe('warn');
    expect(m.fixable).toBeFalsy();
    expect(m.detail).toContain('关键词');
  });

  test('端口被其他程序占用 → ✗；被 Matriarch 自己占用 → ✓', async () => {
    const busy = await runChecks(input(), probes({ portFree: async () => false }));
    expect(busy.find((r) => r.id === 'port')!.level).toBe('fail');
    expect(formatChecks(busy)).toContain('✗');
    const ours = await runChecks(input(), probes({ portFree: async () => false, matriarchOnPort: async () => true }));
    expect(ours.find((r) => r.id === 'port')!.level).toBe('ok');
    const skip = await runChecks(input({ port: undefined }), probes({ portFree: async () => false }));
    expect(skip.find((r) => r.id === 'port')).toBeUndefined();
  });

  test('数据目录不可写 → ✗', async () => {
    const i = input();
    const ro = join(tmpRoot, `ro-${Date.now()}`);
    mkdirSync(ro);
    chmodSync(ro, 0o500);
    try {
      const res = await runChecks({ ...i, dataDir: join(ro, 'data') }, probes());
      // root 运行测试时权限不起作用，只在非 root 时断言
      if (process.getuid?.() !== 0) expect(res.find((r) => r.id === 'data')!.level).toBe('fail');
    } finally {
      chmodSync(ro, 0o700);
    }
  });

  test('开发模式：onnxruntime 来自 node_modules，不检查可执行文件旁的目录', async () => {
    const i = input();
    const res = await runChecks({ ...i, binDir: join(i.binDir, 'nope'), devMode: true }, probes());
    expect(res.find((r) => r.id === 'onnxruntime')!.level).toBe('ok');
  });

  test('Windows / Linux 的 onnxruntime 库名', async () => {
    const i = input();
    writeFileSync(join(i.binDir, 'onnxruntime', 'onnxruntime.dll'), '');
    expect((await runChecks({ ...i, os: 'win32' }, probes())).find((r) => r.id === 'onnxruntime')!.level).toBe('ok');
    expect((await runChecks({ ...i, os: 'linux' }, probes())).find((r) => r.id === 'onnxruntime')!.level).toBe('warn');
  });
});

describe('向量模型下载', () => {
  const servers: { stop(force?: boolean): void }[] = [];
  afterAll(() => {
    for (const s of servers) s.stop(true);
  });
  const mirror = (fail = false) => {
    const hits: string[] = [];
    const s = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const path = new URL(req.url).pathname;
        hits.push(path);
        if (fail) return new Response('boom', { status: 503 });
        const m = /^\/(.+)\/resolve\/main\/(.+)$/.exec(path);
        if (!m || m[1] !== MODEL || !MODEL_FILES.includes(m[2]!)) return new Response('nf', { status: 404 });
        return new Response(`content of ${m[2]}`);
      },
    });
    servers.push(s);
    return { url: `http://127.0.0.1:${s.port}`, hits };
  };

  test('modelEndpoints：默认 huggingface.co → hf-mirror.com；HF_ENDPOINT 优先；--hf-mirror 强制唯一', () => {
    expect(modelEndpoints({ env: {} })).toEqual(['https://huggingface.co', 'https://hf-mirror.com']);
    expect(modelEndpoints({ env: { HF_ENDPOINT: 'https://x.example/' } })).toEqual(['https://x.example', 'https://huggingface.co', 'https://hf-mirror.com']);
    expect(modelEndpoints({ env: { HF_ENDPOINT: 'https://x.example' }, mirror: 'https://m.example' })).toEqual(['https://m.example']);
  });

  test('第一个地址失败时回退到镜像，文件落到 <modelDir>/<model>/', async () => {
    const bad = mirror(true);
    const good = mirror();
    const dir = mkdtempSync(join(tmpRoot, 'dl-'));
    const logs: string[] = [];
    const r = await downloadModel({ modelDir: dir, endpoints: [bad.url, good.url], log: (l) => logs.push(l) });
    expect(r.ok).toBe(true);
    expect(r.endpoint).toBe(good.url);
    expect(modelPresent(dir)).toBe(true);
    expect(readFileSync(join(dir, MODEL, 'onnx', 'model_quantized.onnx'), 'utf8')).toBe('content of onnx/model_quantized.onnx');
    expect(logs.join('\n')).toContain('改用');
    expect(existsSync(join(dir, MODEL, 'config.json.part'))).toBe(false);
  });

  test('已存在的文件不重复下载；全部失败返回中文错误', async () => {
    const good = mirror();
    const dir = mkdtempSync(join(tmpRoot, 'dl-'));
    mkdirSync(join(dir, MODEL), { recursive: true });
    writeFileSync(join(dir, MODEL, 'config.json'), 'local');
    await downloadModel({ modelDir: dir, endpoints: [good.url], log: () => {} });
    expect(good.hits.some((h) => h.endsWith('/config.json'))).toBe(false);
    expect(readFileSync(join(dir, MODEL, 'config.json'), 'utf8')).toBe('local');

    const dir2 = mkdtempSync(join(tmpRoot, 'dl-'));
    const r = await downloadModel({ modelDir: dir2, endpoints: [mirror(true).url, 'http://127.0.0.1:1'], log: () => {} });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('下载失败');
    expect(modelPresent(dir2)).toBe(false);
  });
});
