import { FakeAdapter } from '../src/models/fake';
import type { ModelRequest } from '../src/models/types';
import { getTypeByName } from '../src/catalog/types';
import { api, startTestServer, type TestServer } from './helpers';

export const DIFF = [
  'diff --git a/assets/ui/TopBar.ts b/assets/ui/TopBar.ts',
  '--- a/assets/ui/TopBar.ts',
  '+++ b/assets/ui/TopBar.ts',
  '@@ -1,3 +1,4 @@',
  ' const bar = root;',
  '+bar.addComponent(SafeArea);',
].join('\n');

export function diffFor(path: string, line: string): string {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,2 @@\n context\n+${line}`;
}

export const SESSION_SECRET = 'SESSION-RAW-TEXT-should-never-reach-reviewer';

export function genOutput(o: { type?: string; path?: string; verification?: string; title?: string } = {}) {
  return {
    worth: true,
    type: o.type ?? '项目知识',
    languages: ['TypeScript'],
    tags: ['ui'],
    title: o.title ?? '刘海屏顶栏按钮被遮挡',
    summary: '顶栏根节点挂 SafeArea 组件',
    body: { problem: '按钮被遮挡', cause: '未挂 SafeArea', attempts: '① 调偏移 → 无效', solution: '挂 SafeArea', verification: o.verification ?? 'iPhone 14 真机通过', limits: '' },
    triggers: { errorSignatures: [], keywords: ['SafeArea'] },
    appliesTo: [],
    evidence: [{ path: o.path ?? 'assets/ui/TopBar.ts' }],
  };
}

export interface Models {
  gen: FakeAdapter;
  rev: FakeAdapter;
  setGen(o: unknown): void;
  setReview(o: { score?: number; solved?: boolean; verified?: boolean; type?: string; comments?: string }): void;
}

/** 生成/审查各用一个可变的 fake 适配器。 */
export function installModels(s: TestServer): Models {
  let genOut: unknown = genOutput();
  let review = { score: 90, solved: true, verified: true, type: '项目知识', comments: '好', triggersOk: true };
  const gen = new FakeAdapter([(req: ModelRequest) => {
    const m = /PATH=(\S+)/.exec(req.user);
    return JSON.stringify(m ? genOutput({ path: m[1] }) : genOut);
  }]);
  const rev = new FakeAdapter([() => JSON.stringify(review)]);
  s.deps.models = { has: () => true, get: (role) => (role === 'generator' ? gen : rev) };
  return {
    gen,
    rev,
    setGen: (o) => { genOut = o; },
    setReview: (o) => { review = { ...review, ...o }; },
  };
}

export async function pipelineServer() {
  const s = await startTestServer();
  const models = installModels(s);
  const admin = api(s, await s.login('admin', '7410'));
  const project = (await admin.post('/projects', { code: 'game', name: '游戏' })).body.project;
  async function human(name: string, role: 'maintainer' | 'member' | 'visitor', gitEmails: string[] = []) {
    const created = (await admin.post('/members', { name, kind: 'human', password: `pass-${name}`, gitEmails })).body;
    const id = created.member.id;
    const roles = (await admin.get(`/projects/${project.id}/roles`)).body.roles.map((r: any) => ({ memberId: r.memberId, role: r.role }));
    await admin.put(`/projects/${project.id}/roles`, { roles: [...roles.filter((r: any) => r.memberId !== id), { memberId: id, role }] });
    const agentId = (await admin.get('/members')).body.members.find((m: any) => m.ownerId === id)?.id;
    return { id, agentId, client: api(s, await s.login(name, `pass-${name}`)), bot: api(s, await s.agentToken(agentId)) };
  }
  const typeId = (name: string) => getTypeByName(s.db, name)!.id;
  const capture = (client: ReturnType<typeof api>, o: Record<string, unknown> = {}) =>
    client.post('/capture', { projectId: project.id, source: { kind: 'agent', ref: 'sess-1' }, tool: 'claude-code', diff: DIFF, session: SESSION_SECRET, ...o });
  return { s, models, admin, project, human, typeId, capture };
}
