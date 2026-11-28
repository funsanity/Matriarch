import { FakeAdapter } from '../src/models/fake';
import type { ModelRequest } from '../src/models/types';
import type { TestServer } from './helpers';

/** 本批记忆的 id（提示里每条以 "### 记忆 <id>" 开头）。 */
export const batchIds = (req: ModelRequest) => [...req.user.matchAll(/^### 记忆 (\S+)/gm)].map((m) => m[1]!);

export const assess = (ids: string[], health = 70) => ids.map((id) => ({ id, health, purpose: '说明用途', stillValid: true, notes: '' }));

/** 把整理模型换成 fake；respond 拿到本批 id 返回输出。 */
export function installCurator(s: TestServer, respond: (ids: string[], req: ModelRequest) => unknown = (ids) => ({ assessments: assess(ids), suggestions: [] })) {
  const cur = new FakeAdapter([(req: ModelRequest) => JSON.stringify(respond(batchIds(req), req))]);
  const prev = s.deps.models;
  s.deps.models = { has: () => true, get: (role) => (role === 'curator' ? cur : prev!.get(role)) };
  return cur;
}
