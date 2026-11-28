import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { TestServer } from '../../server/test/helpers';
import { main } from '../src/cli';
import { serverWithAgent, tempHome } from './local-helpers';

const t = tempHome('mirror-cli');
let s: TestServer | null = null;
beforeEach(() => t.setup());
afterEach(() => {
  s?.stop();
  s = null;
  t.teardown();
});

test('matriarch mirror status：只读显示本项目镜像方式、最近提交、推送、错误与待处理数', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const out: string[] = [];
  const io = { cwd: t.repo, out: (x: string) => out.push(x), err: (x: string) => out.push(x) };
  expect(await main(['mirror', 'status'], io)).toBe(0);
  expect(out.join('\n')).toContain('不使用');

  // 管理员开启远程镜像（服务端未配置镜像目录：只入队，不执行），并模拟一次推送失败
  expect((await ctx.admin.put(`/projects/${ctx.projectId}/mirror`, { mode: 'remote', url: 'git@git.example.com:team/m.git', branch: 'main' })).status).toBe(200);
  ctx.s.db.run("insert into mirror_state(project_id, last_commit, last_error) values (?, 'abc1234def', '推送被拒绝：非快进')", [ctx.projectId]);
  out.length = 0;
  expect(await main(['mirror', 'status'], io)).toBe(0);
  const text = out.join('\n');
  expect(text).toContain('远程仓库');
  expect(text).toContain('git@git.example.com:team/m.git');
  expect(text).toContain('abc1234');
  expect(text).toContain('推送被拒绝');
  expect(text).toMatch(/待处理：1/);

  // 只读：没有修改子命令
  out.length = 0;
  expect(await main(['mirror', 'enable'], io)).toBe(2);
});
