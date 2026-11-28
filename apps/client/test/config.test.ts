import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Api, ApiError, ApiUnavailable } from '../src/api/client';
import { resolveBinding, writeBinding } from '../src/config/binding';
import { matriarchHome } from '../src/config/home';
import { loadProfiles, saveProfile, type Profile } from '../src/config/profiles';
import { main } from '../src/cli';

const root = resolve('temp/client-config-test');
const home = join(root, 'home');
const repo = join(root, 'repo');
const prevHome = process.env.MATRIARCH_HOME;

beforeEach(() => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(repo, 'src/deep/dir'), { recursive: true });
  mkdirSync(join(repo, '.git'), { recursive: true }); // 让 bind 停在测试仓库，不会向上找到本项目
  process.env.MATRIARCH_HOME = home;
});
afterEach(() => {
  process.env.MATRIARCH_HOME = prevHome;
  rmSync(root, { recursive: true, force: true });
});

const agent: Profile = { name: 'bot', server: 'http://127.0.0.1:1', kind: 'agent', memberId: 'm1', token: 'secret-token-xyz' };

test('MATRIARCH_HOME 指向临时目录时文件写在其中，config.json 权限 0600', () => {
  expect(matriarchHome()).toBe(home);
  saveProfile(agent);
  const file = join(home, 'config.json');
  expect(existsSync(file)).toBe(true);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(loadProfiles().bot).toEqual(agent);
  saveProfile({ ...agent, name: 'me', kind: 'human' });
  expect(Object.keys(loadProfiles()).sort()).toEqual(['bot', 'me']);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

test('在仓库子目录调用 resolveBinding 找到根目录绑定；绑定文件不含 token', () => {
  saveProfile(agent);
  writeBinding(repo, { project: 'game', profile: 'bot' });
  const raw = readFileSync(join(repo, '.matriarch.json'), 'utf8');
  expect(raw).not.toContain('secret-token-xyz');
  expect(JSON.parse(raw)).toEqual({ project: 'game', profile: 'bot' });
  const b = resolveBinding(join(repo, 'src/deep/dir'));
  expect(b?.repoRoot).toBe(repo);
  expect(b?.project).toBe('game');
  expect(b?.profile.token).toBe('secret-token-xyz');
});

test('无绑定或档案不存在 → null；损坏的绑定文件 → null', () => {
  expect(resolveBinding(join(repo, 'src'))).toBeNull();
  writeBinding(repo, { project: 'game', profile: 'missing' });
  expect(resolveBinding(repo)).toBeNull();
  writeFileSync(join(repo, '.matriarch.json'), '{not json');
  expect(resolveBinding(repo)).toBeNull();
});

test('服务端不可达时 Api.get 在 timeoutMs 内抛 ApiUnavailable（拒绝连接与不响应两种）', async () => {
  const refused = new Api({ ...agent, server: 'http://127.0.0.1:9' }, { timeoutMs: 500 });
  await expect(refused.get('/me')).rejects.toBeInstanceOf(ApiUnavailable);
  const hang = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  try {
    const api = new Api({ ...agent, server: `http://127.0.0.1:${hang.port}` }, { timeoutMs: 300 });
    const t0 = Date.now();
    await expect(api.get('/me')).rejects.toBeInstanceOf(ApiUnavailable);
    expect(Date.now() - t0).toBeLessThan(1500);
  } finally {
    hang.stop(true);
  }
});

test('服务端返回错误 → ApiError（带状态与错误码）；成功时带 Bearer 令牌', async () => {
  let auth = '';
  const srv = Bun.serve({
    port: 0,
    fetch: (req) => {
      auth = req.headers.get('authorization') ?? '';
      const url = new URL(req.url);
      if (url.pathname === '/api/v1/ok') return Response.json({ q: url.searchParams.get('q') });
      return Response.json({ code: 'FORBIDDEN', message: 'no' }, { status: 403 });
    },
  });
  try {
    const api = new Api({ ...agent, server: `http://127.0.0.1:${srv.port}/` });
    expect(await api.get<{ q: string }>('/ok', { q: '刘海' })).toEqual({ q: '刘海' });
    expect(auth).toBe('Bearer secret-token-xyz');
    const err = await api.post('/nope', {}).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(403);
    expect(err.code).toBe('FORBIDDEN');
  } finally {
    srv.stop(true);
  }
});

test('命令行 bind / profile list / status', async () => {
  saveProfile(agent);
  const out: string[] = [];
  const io = { cwd: join(repo, 'src'), out: (s: string) => out.push(s), err: (s: string) => out.push(s) };
  expect(await main(['bind', '--project', 'game', '--profile', 'bot'], io)).toBe(0);
  expect(existsSync(join(repo, '.matriarch.json'))).toBe(true);
  expect(await main(['bind', '--project', 'game', '--profile', 'nope'], io)).toBe(1);
  expect(await main(['profile', 'list'], io)).toBe(0);
  expect(out.join('\n')).toContain('bot');
  expect(out.join('\n')).not.toContain('secret-token-xyz');
  out.length = 0;
  expect(await main(['status'], io)).toBe(0);
  expect(out.join('\n')).toContain('game');
  expect(out.join('\n')).toMatch(/不可达|离线/);
});
