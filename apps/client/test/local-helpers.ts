import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { api, startTestServer, type TestServer } from '../../server/test/helpers';
import { saveProfile, type Profile } from '../src/config/profiles';
import { writeBinding, type Binding } from '../src/config/binding';

/** 每个测试独立的 MATRIARCH_HOME 与假仓库（都在 temp/ 下）。 */
export function tempHome(name: string) {
  const root = resolve('temp/client-tests', name);
  const prev = process.env.MATRIARCH_HOME;
  return {
    root,
    repo: join(root, 'repo'),
    setup() {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(join(root, 'repo/.git'), { recursive: true });
      process.env.MATRIARCH_HOME = join(root, 'home');
      // 占位的空 .git 不是有效仓库，git 会继续向上找到本项目自己的仓库；用天花板挡住
      process.env.GIT_CEILING_DIRECTORIES = root;
    },
    teardown() {
      process.env.MATRIARCH_HOME = prev;
      delete process.env.GIT_CEILING_DIRECTORIES;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** 启动测试服务端，建项目 game、成员 A（含 Agent），保存 Agent 档案并绑定仓库。 */
export async function serverWithAgent(repo: string): Promise<{ s: TestServer; admin: ReturnType<typeof api>; projectId: string; binding: Binding; humanId: string; agentId: string }> {
  const s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const projectId = (await admin.post('/projects', { code: 'game', name: '游戏' })).body.project.id;
  const humanId = (await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' })).body.member.id;
  const agentId = (await admin.get('/members')).body.members.find((m: any) => m.ownerId === humanId).id;
  await admin.put(`/projects/${projectId}/roles`, { roles: [{ memberId: humanId, role: 'member' }] });
  const profile: Profile = { name: 'bot', server: s.url, kind: 'agent', memberId: agentId, token: await s.agentToken(agentId) };
  saveProfile(profile);
  writeBinding(repo, { project: 'game', profile: 'bot' });
  return { s, admin, projectId, binding: { repoRoot: repo, project: 'game', profile }, humanId, agentId };
}
