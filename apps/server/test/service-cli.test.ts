import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { VERSION } from '@matriarch/shared/version';
import { readServerJson, writeServerJson } from '../src/config';
import { runServiceCli, USAGE } from '../src/service/cli';
import type { CliDeps } from '../src/service/common';
import { MODEL_FILES } from '../src/service/model';
import { ServiceError, type RunResult, type ServiceBackend, type ServiceSpec } from '../src/service/types';

const tmpRoot = resolve(import.meta.dir, '../../../temp/test-service-cli');
mkdirSync(tmpRoot, { recursive: true });
const MODEL = 'Xenova/bge-small-zh-v1.5';

/** 内存里的假服务管理器：记录调用，不碰系统。 */
function fakeBackend() {
  const state = { registered: false, running: false, autostart: undefined as boolean | undefined, spec: null as ServiceSpec | null };
  const calls: string[] = [];
  const b: ServiceBackend = {
    kind: 'fake',
    definitionPath: (s) => join(s.serviceDir ?? '/nowhere', `${s.label}.def`),
    register(s) {
      calls.push('register');
      state.registered = true;
      state.autostart = s.autostart;
      state.spec = s;
      return [];
    },
    unregister() {
      calls.push('unregister');
      state.registered = false;
      state.running = false;
    },
    start(s) {
      calls.push('start');
      state.running = true;
      state.spec = s;
    },
    stop() {
      calls.push('stop');
      state.running = false;
    },
    status: () => ({ registered: state.registered, running: state.running, pid: state.running ? 4321 : undefined, autostart: state.autostart }),
    setAutostart(s) {
      calls.push(`autostart:${s.autostart}`);
      state.autostart = s.autostart;
      state.spec = s;
      return [];
    },
  };
  return { b, state, calls };
}

interface Harness {
  deps: CliDeps;
  out: string[];
  answers: string[];
  prompts: string[];
  busy: Set<number>;
  downloads: string[][];
  runs: string[][];
  svc: ReturnType<typeof fakeBackend>;
  root: string;
  pkg: string;
  prefix: string;
  text(): string;
  cli(...argv: string[]): Promise<number>;
}

function harness(over: Partial<CliDeps> = {}, opts: { realBackend?: boolean } = {}): Harness {
  const root = mkdtempSync(join(tmpRoot, 'h-'));
  const pkg = join(root, 'pkg');
  mkdirSync(join(pkg, 'onnxruntime'), { recursive: true });
  mkdirSync(join(pkg, 'clients'), { recursive: true });
  writeFileSync(join(pkg, 'matriarch-server'), '#!/bin/sh\necho fake\n');
  writeFileSync(join(pkg, 'onnxruntime', 'libonnxruntime.1.21.0.dylib'), 'lib');
  writeFileSync(join(pkg, 'clients', 'matriarch-darwin-arm64'), 'client');
  const out: string[] = [];
  const answers: string[] = [];
  const prompts: string[] = [];
  const busy = new Set<number>();
  const downloads: string[][] = [];
  const runs: string[][] = [];
  const svc = fakeBackend();
  const deps: CliDeps = {
    os: 'darwin',
    env: { PATH: '/opt/homebrew/bin:/usr/bin', MATRIARCH_SERVICE_DIR: join(root, 'svc') },
    home: join(root, 'home'),
    uid: 501,
    isRoot: false,
    user: 'alice',
    execPath: join(pkg, 'matriarch-server'),
    devEntry: null,
    isTTY: true,
    out: (l) => out.push(l),
    err: (l) => out.push(l),
    prompt: async (q) => {
      prompts.push(q);
      out.push(q);
      return answers.shift() ?? '';
    },
    run: (cmd): RunResult => {
      runs.push(cmd);
      return cmd[1] === 'print' ? { code: 113, stdout: '', stderr: '' } : { code: 0, stdout: '', stderr: '' };
    },
    backend: opts.realBackend ? undefined : svc.b,
    probes: {
      which: (c) => (c === 'git' ? '/usr/bin/git' : c === 'claude' ? '/opt/homebrew/bin/claude' : null),
      portFree: async (p) => !busy.has(p),
      matriarchOnPort: async () => false,
    },
    lanIp: () => '192.168.1.10',
    download: async (o) => {
      downloads.push(o.endpoints);
      for (const f of MODEL_FILES) {
        const p = join(o.modelDir, MODEL, f);
        mkdirSync(join(p, '..'), { recursive: true });
        writeFileSync(p, 'x');
      }
      return { ok: true, endpoint: o.endpoints[0] };
    },
    waitHealthy: async () => true,
    alive: async () => svc.state.running,
    resolveUserHome: () => '/Users/alice',
    ...over,
  };
  const prefix = join(root, 'inst');
  return {
    deps,
    out,
    answers,
    prompts,
    busy,
    downloads,
    runs,
    svc,
    root,
    pkg,
    prefix,
    text: () => out.join('\n'),
    cli: (...argv) => runServiceCli(argv, deps),
  };
}

async function installed(over: Partial<CliDeps> = {}, ...extra: string[]): Promise<Harness> {
  const h = harness(over);
  expect(await h.cli('install', '--prefix', h.prefix, '--yes', ...extra)).toBe(0);
  h.out.length = 0;
  h.svc.calls.length = 0;
  return h;
}

describe('install', () => {
  test('--yes：默认值、复制程序文件、写 server.json、下载模型、注册并启动、打印摘要', async () => {
    const h = harness();
    expect(await h.cli('install', '--prefix', h.prefix, '--yes')).toBe(0);
    expect(h.prompts).toEqual([]);
    const cfg = readServerJson(join(h.prefix, 'server.json'));
    expect(cfg).toEqual({
      port: 8741,
      publicUrl: 'http://192.168.1.10:8741',
      dataDir: join(h.prefix, 'data'),
      autostart: true,
      label: 'io.matriarch.server',
      scope: 'user',
      env: { PATH: '/opt/homebrew/bin:/usr/bin' },
    });
    expect(readFileSync(join(h.prefix, 'matriarch-server'), 'utf8')).toContain('fake');
    expect(existsSync(join(h.prefix, 'onnxruntime', 'libonnxruntime.1.21.0.dylib'))).toBe(true);
    expect(existsSync(join(h.prefix, 'clients', 'matriarch-darwin-arm64'))).toBe(true);
    expect(existsSync(join(h.prefix, 'logs'))).toBe(true);
    expect(h.downloads).toEqual([['https://huggingface.co', 'https://hf-mirror.com']]);
    expect(existsSync(join(h.prefix, 'data', 'models', MODEL, 'onnx', 'model_quantized.onnx'))).toBe(true);
    expect(h.svc.calls).toEqual(['register', 'start']);
    const spec = h.svc.state.spec!;
    expect(spec.program).toEqual([join(h.prefix, 'matriarch-server'), 'serve', '--config', join(h.prefix, 'server.json')]);
    expect(spec.autostart).toBe(true);
    expect(spec.serviceDir).toBe(join(h.root, 'svc'));
    expect(spec.logPath).toBe(join(h.prefix, 'logs', 'server.log'));
    const t = h.text();
    expect(t).toContain('环境检查');
    expect(t).toContain('✓ 端口 8741');
    expect(t).toContain('后台地址：http://192.168.1.10:8741');
    expect(t).toContain('admin / 7410（首次登录后修改密码）');
    expect(t).toContain('curl -fsSL "http://192.168.1.10:8741/install.sh" | sh');
    expect(t).toContain('irm "http://192.168.1.10:8741/install.ps1" | iex');
    expect(t).toContain(`${join(h.prefix, 'matriarch-server')} stop`);
    expect(t).toContain(`${join(h.prefix, 'matriarch-server')} uninstall`);
    expect(t).toContain('autostart off');
  });

  test('问答：端口被占用时建议下一个空闲端口；回车接受默认；自启回答 n', async () => {
    const h = harness();
    h.busy.add(8741);
    h.answers.push('', '', 'n');
    expect(await h.cli('install', '--prefix', h.prefix)).toBe(0);
    expect(h.prompts[0]).toContain('[8742]');
    expect(h.prompts[1]).toContain('[http://192.168.1.10:8742]');
    expect(h.prompts[2]).toContain('开机自动启动？[Y/n]');
    expect(h.text()).toContain('端口 8741 已被占用');
    const cfg = readServerJson(join(h.prefix, 'server.json'));
    expect(cfg.port).toBe(8742);
    expect(cfg.autostart).toBe(false);
    expect(h.svc.state.spec!.autostart).toBe(false);
    // 不自启也要现在启动
    expect(h.svc.calls).toEqual(['register', 'start']);
    expect(h.text()).toContain('autostart on');
  });

  test('问答：无效输入重新提问；自定义地址去掉末尾斜杠', async () => {
    const h = harness();
    h.busy.add(9001);
    h.answers.push('abc', '9001', '9000', 'ftp://x', 'http://mem.example.com:9000/', 'Y');
    expect(await h.cli('install', '--prefix', h.prefix)).toBe(0);
    const t = h.text();
    expect(t).toContain('1–65535');
    expect(t).toContain('端口 9001 已被占用');
    expect(t).toContain('http:// 或 https://');
    const cfg = readServerJson(join(h.prefix, 'server.json'));
    expect(cfg.port).toBe(9000);
    expect(cfg.publicUrl).toBe('http://mem.example.com:9000');
    expect(cfg.autostart).toBe(true);
  });

  test('非终端输入（如管道）不提问，全部默认', async () => {
    const h = harness({ isTTY: false });
    expect(await h.cli('install', '--prefix', h.prefix)).toBe(0);
    expect(h.prompts).toEqual([]);
  });

  test('命令行参数跳过对应问题', async () => {
    const h = harness();
    h.answers.push('');
    expect(await h.cli('install', '--prefix', h.prefix, '--port', '9100', '--public-url', 'https://m.example.com', '--no-autostart', '--data', join(h.root, 'd'))).toBe(0);
    expect(h.prompts).toEqual([]);
    const cfg = readServerJson(join(h.prefix, 'server.json'));
    expect(cfg).toMatchObject({ port: 9100, publicUrl: 'https://m.example.com', autostart: false, dataDir: join(h.root, 'd') });
  });

  test('--port 指定的端口被占用 → 失败并建议空闲端口，不注册服务', async () => {
    const h = harness();
    h.busy.add(9100);
    expect(await h.cli('install', '--prefix', h.prefix, '--yes', '--port', '9100')).toBe(1);
    expect(h.text()).toContain('--port 9101');
    expect(h.svc.calls).toEqual([]);
  });

  test('--no-model 不下载；--hf-mirror 只用指定地址；--model-dir 写入 env', async () => {
    const h = harness();
    expect(await h.cli('install', '--prefix', h.prefix, '--yes', '--no-model')).toBe(0);
    expect(h.downloads).toEqual([]);
    expect(h.text()).toContain('--no-model');
    const h2 = harness();
    const md = join(h2.root, 'models');
    expect(await h2.cli('install', '--prefix', h2.prefix, '--yes', '--hf-mirror', 'https://hf-mirror.com', '--model-dir', md)).toBe(0);
    expect(h2.downloads).toEqual([['https://hf-mirror.com']]);
    expect(readServerJson(join(h2.prefix, 'server.json')).env!.MATRIARCH_EMBED_MODEL_DIR).toBe(md);
    expect(existsSync(join(md, MODEL, 'config.json'))).toBe(true);
  });

  test('模型下载失败不阻止安装（检索退回关键词），给出修复命令', async () => {
    const h = harness({ download: async () => ({ ok: false, error: '向量模型下载失败（x）' }) });
    expect(await h.cli('install', '--prefix', h.prefix, '--yes')).toBe(0);
    expect(h.text()).toContain('向量模型下载失败');
    expect(h.text()).toContain('doctor --fix');
    expect(h.svc.calls).toEqual(['register', 'start']);
  });

  test('数据目录不可写 → 不注册服务，退出码 1', async () => {
    if (process.getuid?.() === 0) return;
    const h = harness();
    const ro = join(h.root, 'ro');
    mkdirSync(ro);
    chmodSync(ro, 0o500);
    try {
      expect(await h.cli('install', '--prefix', h.prefix, '--yes', '--data', join(ro, 'data'))).toBe(1);
      expect(h.text()).toContain('✗ 数据目录');
      expect(h.svc.calls).toEqual([]);
    } finally {
      chmodSync(ro, 0o700);
    }
  });

  test('用 sudo 但没加 --system → 拒绝（避免装到 root 的主目录）', async () => {
    const h = harness({ isRoot: true, uid: 0 });
    expect(await h.cli('install', '--prefix', h.prefix, '--yes')).toBe(1);
    expect(h.text()).toContain('--system');
    expect(h.svc.calls).toEqual([]);
  });

  test('--label 校验；改名时注销旧服务', async () => {
    const h = harness();
    expect(await h.cli('install', '--prefix', h.prefix, '--yes', '--label', 'bad name;rm')).toBe(1);
    expect(h.text()).toContain('服务名');
    expect(await h.cli('install', '--prefix', h.prefix, '--yes', '--label', 'io.matriarch.a')).toBe(0);
    h.svc.calls.length = 0;
    expect(await h.cli('install', '--prefix', h.prefix, '--yes', '--label', 'io.matriarch.b')).toBe(0);
    expect(h.svc.calls).toEqual(['stop', 'unregister', 'register', 'start']);
    expect(readServerJson(join(h.prefix, 'server.json')).label).toBe('io.matriarch.b');
  });

  test('注册服务失败（如没有 systemd）→ 提示可前台运行', async () => {
    const h = harness();
    h.svc.b.register = () => {
      throw new ServiceError('重新加载 systemd失败（systemctl --user daemon-reload）：Failed to connect to bus');
    };
    expect(await h.cli('install', '--prefix', h.prefix, '--yes')).toBe(1);
    expect(h.text()).toContain('Failed to connect to bus');
    expect(h.text()).toContain(`serve --config ${join(h.prefix, 'server.json')}`);
  });

  test('--system 需要 root', async () => {
    const h = harness();
    expect(await h.cli('install', '--prefix', h.prefix, '--yes', '--system')).toBe(1);
    expect(h.text()).toContain('sudo');
  });

  test('--system（root）：以 SUDO_USER 身份运行，env 带该用户 HOME，数据与日志目录交给该用户', async () => {
    const h = harness({ isRoot: true, uid: 0, env: { PATH: '/usr/bin', SUDO_USER: 'alice', MATRIARCH_SERVICE_DIR: join(tmpRoot, 'svc-sys') } });
    expect(await h.cli('install', '--prefix', h.prefix, '--yes', '--system')).toBe(0);
    const cfg = readServerJson(join(h.prefix, 'server.json'));
    expect(cfg.scope).toBe('system');
    expect(cfg.env!.HOME).toBe('/Users/alice');
    expect(h.svc.state.spec!.runAsUser).toBe('alice');
    expect(h.runs).toContainEqual(['chown', '-R', 'alice', join(h.prefix, 'data'), join(h.prefix, 'logs')]);
  });

  test('重新安装：沿用原配置为默认值，先停止正在运行的旧服务', async () => {
    const h = harness();
    expect(await h.cli('install', '--prefix', h.prefix, '--yes', '--port', '9200', '--no-autostart')).toBe(0);
    h.svc.calls.length = 0;
    h.busy.add(9200); // 旧服务占着端口；停止后释放
    const origStop = h.svc.b.stop;
    h.svc.b.stop = (s) => {
      origStop(s);
      h.busy.delete(9200);
    };
    expect(await h.cli('install', '--prefix', h.prefix, '--yes')).toBe(0);
    expect(h.svc.calls).toEqual(['stop', 'register', 'start']);
    const cfg = readServerJson(join(h.prefix, 'server.json'));
    expect(cfg.port).toBe(9200);
    expect(cfg.autostart).toBe(false);
    expect(h.text()).toContain('已有安装');
  });

  test('重新安装：问答中途取消（无效输入 / Ctrl-C）不会停止正在运行的旧服务', async () => {
    const h = await installed();
    h.busy.add(8741); // 旧服务占着端口
    h.answers.push('abc', 'abc', 'abc', 'abc', 'abc');
    expect(await h.cli('install', '--prefix', h.prefix)).toBe(1);
    expect(h.text()).toContain('安装已取消');
    expect(h.svc.calls).toEqual([]);
    expect(h.svc.state.running).toBe(true);
    // Ctrl-C：prompt 被中断
    h.deps.prompt = async () => {
      throw new Error('SIGINT');
    };
    expect(await h.cli('install', '--prefix', h.prefix)).toBe(1);
    expect(h.text()).toContain('SIGINT');
    expect(h.svc.calls).toEqual([]);
    expect(h.svc.state.running).toBe(true);
  });

  test('重新安装：环境检查失败时不停止旧服务', async () => {
    if (process.getuid?.() === 0) return;
    const h = await installed();
    h.busy.add(8741);
    const ro = join(h.root, 'ro');
    mkdirSync(ro);
    chmodSync(ro, 0o500);
    try {
      expect(await h.cli('install', '--prefix', h.prefix, '--yes', '--data', join(ro, 'data'))).toBe(1);
      expect(h.text()).toContain('✗ 数据目录');
      expect(h.svc.calls).toEqual([]);
      expect(h.svc.state.running).toBe(true);
    } finally {
      chmodSync(ro, 0o700);
    }
  });

  test('重新安装：停止旧服务之后失败（注册失败 / 新服务无响应）→ 恢复原配置并重新启动原服务', async () => {
    for (const fail of ['register', 'unhealthy'] as const) {
      const h = await installed({}, '--port', '9200');
      h.busy.add(9200);
      const origStop = h.svc.b.stop;
      h.svc.b.stop = (s) => {
        origStop(s);
        h.busy.delete(9200);
      };
      const before = readFileSync(join(h.prefix, 'server.json'), 'utf8');
      const origRegister = h.svc.b.register;
      if (fail === 'register') {
        let first = true;
        h.svc.b.register = (s) => {
          if (first) {
            first = false;
            h.svc.calls.push('register!');
            throw new ServiceError('注册失败（测试）');
          }
          return origRegister(s);
        };
      } else {
        let first = true;
        h.deps.waitHealthy = async () => {
          const r = !first;
          first = false;
          return r;
        };
      }
      expect(await h.cli('install', '--prefix', h.prefix, '--yes', '--port', '9300')).toBe(1);
      expect(readFileSync(join(h.prefix, 'server.json'), 'utf8')).toBe(before);
      expect(h.svc.state.running).toBe(true);
      expect(h.svc.state.spec!.program).toContain(join(h.prefix, 'server.json'));
      expect(h.svc.calls[0]).toBe('stop');
      expect(h.svc.calls.at(-1)).toBe('start');
      expect(h.text()).toContain('已恢复原配置并重新启动原服务');
    }
  });

  test('重新安装 --yes：原端口被其他程序占用 → 失败并说明，不自动换端口、不改访问地址、不停服务', async () => {
    const h = await installed();
    h.svc.state.running = false; // 旧服务没在运行，端口被别的程序占了
    h.busy.add(8741);
    const before = readFileSync(join(h.prefix, 'server.json'), 'utf8');
    expect(await h.cli('install', '--prefix', h.prefix, '--yes')).toBe(1);
    expect(readFileSync(join(h.prefix, 'server.json'), 'utf8')).toBe(before);
    const t = h.text();
    expect(t).toContain('端口 8741');
    expect(t).toContain('其他程序占用');
    expect(t).toContain('--port');
    expect(t).not.toContain('建议使用 8742');
    expect(h.svc.calls).toEqual([]);
  });

  test('重新安装（问答）：原端口被其他程序占用时默认值仍是原端口，回车会重新检查，可改填新端口', async () => {
    const h = await installed();
    h.svc.state.running = false;
    h.busy.add(8741);
    h.answers.push('', '9400', '', '');
    expect(await h.cli('install', '--prefix', h.prefix)).toBe(0);
    expect(h.prompts[0]).toContain('[8741]');
    expect(h.text()).toContain('其他程序占用');
    expect(readServerJson(join(h.prefix, 'server.json')).port).toBe(9400);
  });

  test('重新安装：端口被自己正在运行的旧服务占用 → 沿用原端口（含显式 --port），停止发生在问答之后', async () => {
    const h = await installed({}, '--port', '9200');
    h.busy.add(9200);
    const origStop = h.svc.b.stop;
    h.svc.b.stop = (s) => {
      expect(h.prompts.length).toBe(3); // 问答已完成
      origStop(s);
      h.busy.delete(9200);
    };
    h.answers.push('', '', '');
    expect(await h.cli('install', '--prefix', h.prefix)).toBe(0);
    expect(h.prompts[0]).toContain('[9200]');
    expect(readServerJson(join(h.prefix, 'server.json')).port).toBe(9200);
    h.busy.add(9200);
    h.svc.calls.length = 0;
    expect(await h.cli('install', '--prefix', h.prefix, '--yes', '--port', '9200')).toBe(0);
    expect(h.svc.calls).toEqual(['stop', 'register', 'start']);
  });

  test('安装目录不能是主目录、文件系统根目录或含其他内容的目录（卸载会删除其中的 logs/clients/onnxruntime）', async () => {
    const h = harness();
    mkdirSync(h.deps.home, { recursive: true });
    const foreign = join(h.root, 'stuff');
    mkdirSync(foreign);
    writeFileSync(join(foreign, 'notes.txt'), 'mine');
    for (const prefix of [h.deps.home, '/', foreign]) {
      h.out.length = 0;
      expect(await h.cli('install', '--prefix', prefix, '--yes')).toBe(1);
      expect(h.text()).toContain('安装目录');
      expect(h.svc.calls).toEqual([]);
      expect(existsSync(join(prefix, 'server.json'))).toBe(false);
    }
    expect(readFileSync(join(foreign, 'notes.txt'), 'utf8')).toBe('mine');
    // 已存在的空目录可以
    const empty = join(h.root, 'empty');
    mkdirSync(empty);
    expect(await h.cli('install', '--prefix', empty, '--yes')).toBe(0);
  });

  test('数据目录不能是已有的非 Matriarch 目录（否则 --system 的 chown -R、uninstall --purge 会波及无关文件）', async () => {
    const h = harness({ isRoot: true, uid: 0, env: { PATH: '/usr/bin', SUDO_USER: 'alice', MATRIARCH_SERVICE_DIR: join(tmpRoot, 'svc-sys') } });
    const srv = join(h.root, 'srv');
    mkdirSync(srv);
    writeFileSync(join(srv, 'other-app.conf'), 'x');
    expect(await h.cli('install', '--prefix', h.prefix, '--yes', '--system', '--data', srv)).toBe(1);
    expect(h.text()).toContain('数据目录');
    expect(h.runs.some((c) => c[0] === 'chown')).toBe(false);
    expect(h.svc.calls).toEqual([]);
    // 空目录、已有 Matriarch 数据的目录可以，chown 交给运行用户
    const empty = join(h.root, 'empty-data');
    mkdirSync(empty);
    expect(await h.cli('install', '--prefix', h.prefix, '--yes', '--system', '--data', empty)).toBe(0);
    expect(h.runs).toContainEqual(['chown', '-R', 'alice', empty, join(h.prefix, 'logs')]);
    const ours = join(h.root, 'old-data');
    mkdirSync(ours);
    writeFileSync(join(ours, 'matriarch.sqlite'), 'db');
    writeFileSync(join(ours, 'backup-2026.sqlite'), 'db');
    expect(await h.cli('install', '--prefix', h.prefix, '--yes', '--system', '--data', ours)).toBe(0);
  });

  test('开发模式（bun 运行源码）：不复制可执行文件，服务用 bun 运行入口文件', async () => {
    const h = harness({ execPath: '/x/bun', devEntry: '/repo/apps/server/src/main.ts' });
    expect(await h.cli('install', '--prefix', h.prefix, '--yes')).toBe(0);
    expect(existsSync(join(h.prefix, 'matriarch-server'))).toBe(false);
    expect(h.svc.state.spec!.program).toEqual(['/x/bun', '/repo/apps/server/src/main.ts', 'serve', '--config', join(h.prefix, 'server.json')]);
    expect(h.text()).toContain('开发模式');
  });

  test('服务未在时限内响应 → 退出码 1，提示查看日志', async () => {
    const h = harness({ waitHealthy: async () => false });
    expect(await h.cli('install', '--prefix', h.prefix, '--yes')).toBe(1);
    expect(h.text()).toContain('logs');
  });

  test('真实 launchd 后端 + 假 Runner：plist 写到 MATRIARCH_SERVICE_DIR，launchctl bootstrap gui/<uid>', async () => {
    const h = harness({}, { realBackend: true });
    expect(await h.cli('install', '--prefix', h.prefix, '--yes')).toBe(0);
    const plist = readFileSync(join(h.root, 'svc', 'io.matriarch.server.plist'), 'utf8');
    expect(plist).toContain(`<string>${join(h.prefix, 'matriarch-server')}</string>`);
    expect(plist).toContain('<string>/opt/homebrew/bin:/usr/bin</string>');
    expect(h.runs.map((c) => c.join(' '))).toContain(`launchctl bootstrap gui/501 ${join(h.root, 'svc', 'io.matriarch.server.plist')}`);
  });

  test('Windows：可执行文件名 .exe、服务命令带 --log', async () => {
    const h = harness({ os: 'win32' });
    writeFileSync(join(h.pkg, 'matriarch-server.exe'), 'exe');
    h.deps.execPath = join(h.pkg, 'matriarch-server.exe');
    expect(await h.cli('install', '--prefix', h.prefix, '--yes')).toBe(0);
    expect(existsSync(join(h.prefix, 'matriarch-server.exe'))).toBe(true);
    expect(h.svc.state.spec!.program.slice(-2)).toEqual(['--log', join(h.prefix, 'logs', 'server.log')]);
    expect(h.svc.state.spec!.label).toBe('matriarch');
  });
});

describe('管理命令', () => {
  test('status：运行状态、PID、端口、地址、自启、数据目录、版本、日志', async () => {
    const h = await installed();
    expect(await h.cli('status', '--prefix', h.prefix)).toBe(0);
    const t = h.text();
    expect(t).toContain('运行中');
    expect(t).toContain('4321');
    expect(t).toContain('8741');
    expect(t).toContain('http://192.168.1.10:8741');
    expect(t).toContain('开机自启：开');
    expect(t).toContain(join(h.prefix, 'data'));
    expect(t).toContain(VERSION);
    expect(t).toContain(join(h.prefix, 'logs', 'server.log'));
  });

  test('从可执行文件所在目录找到 server.json（不带 --prefix）', async () => {
    const h = await installed();
    h.deps.execPath = join(h.prefix, 'matriarch-server');
    expect(await h.cli('status')).toBe(0);
    expect(h.text()).toContain('运行中');
  });

  test('找不到安装时给出提示', async () => {
    const h = harness();
    expect(await h.cli('status')).toBe(1);
    expect(h.text()).toContain('--prefix');
  });

  test('stop / start / restart', async () => {
    const h = await installed();
    expect(await h.cli('stop', '--prefix', h.prefix)).toBe(0);
    expect(h.svc.state.running).toBe(false);
    expect(h.text()).toContain('已停止');
    expect(h.text()).toContain('开机自启仍为开启');
    expect(await h.cli('status', '--prefix', h.prefix)).toBe(0);
    expect(h.text()).toContain('已停止');
    expect(await h.cli('start', '--prefix', h.prefix)).toBe(0);
    expect(h.svc.state.running).toBe(true);
    expect(await h.cli('restart', '--prefix', h.prefix)).toBe(0);
    // 未运行时 start、以及 restart 都会先重新生成服务定义（手工改过的 server.json env 随之生效）
    expect(h.svc.calls).toEqual(['stop', 'register', 'start', 'stop', 'register', 'start']);
    h.svc.calls.length = 0;
    expect(await h.cli('start', '--prefix', h.prefix)).toBe(0);
    expect(h.svc.calls).toEqual(['start']);
  });

  test('作用域与权限不符时拒绝：用户级安装不要 sudo，系统级安装需要 sudo', async () => {
    const h = await installed();
    h.deps.isRoot = true;
    h.deps.uid = 0;
    expect(await h.cli('stop', '--prefix', h.prefix)).toBe(1);
    expect(h.text()).toContain('不要用 sudo');
    expect(h.svc.calls).toEqual([]);
    // 只读命令不受限
    expect(await h.cli('status', '--prefix', h.prefix)).toBe(0);
    const cfgPath = join(h.prefix, 'server.json');
    writeServerJson(cfgPath, { ...readServerJson(cfgPath), scope: 'system', user: 'alice' });
    h.deps.isRoot = false;
    h.deps.uid = 501;
    expect(await h.cli('autostart', 'off', '--prefix', h.prefix)).toBe(1);
    expect(h.text()).toContain('sudo');
    expect(h.svc.calls).toEqual([]);
  });

  test('start：服务定义丢失时重新注册', async () => {
    const h = await installed();
    h.svc.state.registered = false;
    h.svc.state.running = false;
    expect(await h.cli('start', '--prefix', h.prefix)).toBe(0);
    expect(h.svc.calls).toEqual(['register', 'start']);
  });

  test('autostart：查看、关闭、开启（写回 server.json，不影响运行状态）', async () => {
    const h = await installed();
    expect(await h.cli('autostart', '--prefix', h.prefix)).toBe(0);
    expect(h.text()).toContain('开机自启：开');
    expect(await h.cli('autostart', 'off', '--prefix', h.prefix)).toBe(0);
    expect(readServerJson(join(h.prefix, 'server.json')).autostart).toBe(false);
    expect(h.svc.calls).toEqual(['autostart:false']);
    expect(h.svc.state.running).toBe(true);
    expect(await h.cli('autostart', 'on', '--prefix', h.prefix)).toBe(0);
    expect(readServerJson(join(h.prefix, 'server.json')).autostart).toBe(true);
    expect(await h.cli('autostart', 'maybe', '--prefix', h.prefix)).toBe(2);
  });

  test('config get / set port（运行中自动重启；地址里的旧端口一并更新）', async () => {
    const h = await installed();
    expect(await h.cli('config', 'get', 'port', '--prefix', h.prefix)).toBe(0);
    expect(h.out.at(-1)).toBe('8741');
    expect(await h.cli('config', '--prefix', h.prefix)).toBe(0);
    expect(h.text()).toContain('publicUrl');
    h.svc.calls.length = 0;
    expect(await h.cli('config', 'set', 'port', '9300', '--prefix', h.prefix)).toBe(0);
    const cfg = readServerJson(join(h.prefix, 'server.json'));
    expect(cfg.port).toBe(9300);
    expect(cfg.publicUrl).toBe('http://192.168.1.10:9300');
    expect(h.svc.calls).toEqual(['register', 'stop', 'start']);
    expect(h.svc.state.spec!.program).toContain(join(h.prefix, 'server.json'));
    expect(h.text()).toContain('已重启');
  });

  test('config set：停止状态只保存并提示；校验键与值', async () => {
    const h = await installed();
    await h.cli('stop', '--prefix', h.prefix);
    h.svc.calls.length = 0;
    expect(await h.cli('config', 'set', 'publicUrl', 'https://mem.example.com/', '--prefix', h.prefix)).toBe(0);
    expect(readServerJson(join(h.prefix, 'server.json')).publicUrl).toBe('https://mem.example.com');
    expect(h.svc.calls).toEqual(['register']);
    expect(h.text()).toContain('start');
    expect(await h.cli('config', 'set', 'port', '70000', '--prefix', h.prefix)).toBe(2);
    expect(await h.cli('config', 'set', 'publicUrl', 'mem.example.com', '--prefix', h.prefix)).toBe(2);
    expect(await h.cli('config', 'set', 'color', 'red', '--prefix', h.prefix)).toBe(2);
    h.busy.add(9400);
    expect(await h.cli('config', 'set', 'port', '9400', '--prefix', h.prefix)).toBe(1);
    const nd = join(h.root, 'newdata');
    expect(await h.cli('config', 'set', 'dataDir', nd, '--prefix', h.prefix)).toBe(0);
    expect(readServerJson(join(h.prefix, 'server.json')).dataDir).toBe(nd);
    expect(h.text()).toContain('原数据目录');
  });

  test('config set dataDir：拒绝已有其他内容的目录、主目录（与 install --data 同一规则）', async () => {
    const h = await installed();
    const foreign = join(h.root, 'lib');
    mkdirSync(foreign);
    writeFileSync(join(foreign, 'dpkg.status'), 'x');
    mkdirSync(h.deps.home, { recursive: true });
    for (const dir of [foreign, h.deps.home]) {
      expect(await h.cli('config', 'set', 'dataDir', dir, '--prefix', h.prefix)).toBe(2);
      expect(h.text()).toContain('不能用作 Matriarch 的数据目录');
    }
    expect(readServerJson(join(h.prefix, 'server.json')).dataDir).toBe(join(h.prefix, 'data'));
  });

  test('logs -n', async () => {
    const h = await installed();
    writeFileSync(join(h.prefix, 'logs', 'server.log'), 'a\nb\nc\nd\n');
    expect(await h.cli('logs', '-n', '2', '--prefix', h.prefix)).toBe(0);
    expect(h.out).toEqual(['c\nd']);
  });

  test('doctor / doctor --fix（下载缺失的模型）', async () => {
    const h = await installed({}, '--no-model');
    h.svc.state.running = false;
    expect(await h.cli('doctor', '--prefix', h.prefix)).toBe(0);
    expect(h.text()).toContain('⚠ 向量模型');
    expect(h.downloads).toEqual([]);
    expect(await h.cli('doctor', '--fix', '--hf-mirror', 'https://hf-mirror.com', '--prefix', h.prefix)).toBe(0);
    expect(h.downloads).toEqual([['https://hf-mirror.com']]);
    expect(h.text()).toContain('✓ 向量模型');
  });

  test('uninstall --yes：停止并注销服务，删除程序文件，保留数据与 server.json', async () => {
    const h = await installed();
    writeFileSync(join(h.prefix, 'data', 'matriarch.sqlite'), 'db');
    expect(await h.cli('uninstall', '--yes', '--prefix', h.prefix)).toBe(0);
    expect(h.svc.calls).toEqual(['unregister']);
    for (const f of ['matriarch-server', 'onnxruntime', 'clients', 'logs']) expect(existsSync(join(h.prefix, f))).toBe(false);
    expect(existsSync(join(h.prefix, 'data', 'matriarch.sqlite'))).toBe(true);
    expect(existsSync(join(h.prefix, 'server.json'))).toBe(true);
    expect(h.text()).toContain('已保留');
  });

  test('uninstall：交互确认（取消 / 确认 + --purge 二次确认）', async () => {
    const h = await installed();
    h.answers.push('n');
    expect(await h.cli('uninstall', '--prefix', h.prefix)).toBe(1);
    expect(existsSync(join(h.prefix, 'matriarch-server'))).toBe(true);
    expect(h.text()).toContain('已取消');
    h.answers.push('y', 'no');
    expect(await h.cli('uninstall', '--purge', '--prefix', h.prefix)).toBe(1);
    expect(existsSync(join(h.prefix, 'data'))).toBe(true);
    h.answers.push('y', 'yes');
    expect(await h.cli('uninstall', '--purge', '--prefix', h.prefix)).toBe(0);
    expect(existsSync(h.prefix)).toBe(false);
  });

  test('uninstall：非终端且没有 --yes 时拒绝', async () => {
    const h = await installed({ isTTY: false });
    expect(await h.cli('uninstall', '--prefix', h.prefix)).toBe(1);
    expect(h.text()).toContain('--yes');
  });

  test('uninstall --purge 拒绝删除危险的数据目录', async () => {
    const h = await installed();
    const cfgPath = join(h.prefix, 'server.json');
    writeServerJson(cfgPath, { ...readServerJson(cfgPath), dataDir: h.deps.home });
    expect(await h.cli('uninstall', '--purge', '--yes', '--prefix', h.prefix)).toBe(1);
    expect(h.text()).toContain('拒绝删除');
  });

  test('uninstall --purge：数据目录不像 Matriarch 的（没有 matriarch.sqlite 且有其他内容）→ 拒绝，什么都不删', async () => {
    const h = await installed();
    const docs = join(h.root, 'alice', 'Documents');
    mkdirSync(docs, { recursive: true });
    writeFileSync(join(docs, 'thesis.docx'), 'important');
    const cfgPath = join(h.prefix, 'server.json');
    writeServerJson(cfgPath, { ...readServerJson(cfgPath), dataDir: docs });
    expect(await h.cli('uninstall', '--purge', '--yes', '--prefix', h.prefix)).toBe(1);
    expect(h.text()).toContain('拒绝删除');
    expect(h.text()).toContain('matriarch.sqlite');
    expect(readFileSync(join(docs, 'thesis.docx'), 'utf8')).toBe('important');
    expect(existsSync(join(h.prefix, 'matriarch-server'))).toBe(true);
    expect(h.svc.calls).toEqual([]);
  });

  test('uninstall --purge：只删除数据目录里 Matriarch 的条目，其他文件保留并提示', async () => {
    const data = join(tmpRoot, `shared-${Date.now()}`);
    const h = await installed({}, '--data', data);
    for (const f of ['matriarch.sqlite', 'matriarch.sqlite-wal', 'matriarch.sqlite-shm']) writeFileSync(join(data, f), 'db');
    for (const d of ['mirrors/p1.git', 'tmp/01ABC']) mkdirSync(join(data, d), { recursive: true });
    writeFileSync(join(data, 'keep.txt'), 'mine');
    expect(await h.cli('uninstall', '--purge', '--yes', '--prefix', h.prefix)).toBe(0);
    for (const f of ['matriarch.sqlite', 'matriarch.sqlite-wal', 'matriarch.sqlite-shm', 'models', 'mirrors', 'tmp']) expect(existsSync(join(data, f))).toBe(false);
    expect(readFileSync(join(data, 'keep.txt'), 'utf8')).toBe('mine');
    expect(h.text()).toContain('keep.txt');
    expect(existsSync(h.prefix)).toBe(false);
    // 只有 Matriarch 条目时目录本身也删掉
    const data2 = join(tmpRoot, `only-${Date.now()}`);
    const h2 = await installed({}, '--data', data2);
    writeFileSync(join(data2, 'matriarch.sqlite'), 'db');
    expect(await h2.cli('uninstall', '--purge', '--yes', '--prefix', h2.prefix)).toBe(0);
    expect(existsSync(data2)).toBe(false);
  });

  test('uninstall：logs / clients / onnxruntime 里只删除 Matriarch 的文件（防止旧版本装在主目录时误删）', async () => {
    const h = await installed();
    writeFileSync(join(h.prefix, 'logs', 'server.log'), 'log');
    writeFileSync(join(h.prefix, 'logs', 'server.pid'), '1');
    writeFileSync(join(h.prefix, 'logs', 'my-notes.txt'), 'mine');
    writeFileSync(join(h.prefix, 'clients', 'other.bin'), 'mine');
    expect(await h.cli('uninstall', '--yes', '--prefix', h.prefix)).toBe(0);
    expect(existsSync(join(h.prefix, 'logs', 'server.log'))).toBe(false);
    expect(existsSync(join(h.prefix, 'logs', 'server.pid'))).toBe(false);
    expect(readFileSync(join(h.prefix, 'logs', 'my-notes.txt'), 'utf8')).toBe('mine');
    expect(existsSync(join(h.prefix, 'clients', 'matriarch-darwin-arm64'))).toBe(false);
    expect(readFileSync(join(h.prefix, 'clients', 'other.bin'), 'utf8')).toBe('mine');
    expect(existsSync(join(h.prefix, 'onnxruntime'))).toBe(false);
    expect(existsSync(join(h.prefix, 'matriarch-server'))).toBe(false);
  });
});

describe('help / version / 未知命令', () => {
  test('help 与 version', async () => {
    const h = harness();
    expect(await h.cli('help')).toBe(0);
    expect(h.out.join('\n')).toBe(USAGE);
    expect(USAGE).toContain('install');
    expect(USAGE).toContain('uninstall');
    expect(USAGE).toContain('autostart');
    h.out.length = 0;
    expect(await h.cli('version')).toBe(0);
    expect(h.out).toEqual([VERSION]);
  });

  test('未知命令 / 未知参数 → 退出码 2', async () => {
    const h = harness();
    expect(await h.cli('frobnicate')).toBe(2);
    expect(h.text()).toContain('未知命令');
    expect(await h.cli('install', '--bogus')).toBe(2);
    expect(h.text()).toContain('参数');
  });
});
