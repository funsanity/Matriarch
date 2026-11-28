import { act } from '@testing-library/react';
import type { Memory } from '@matriarch/shared/types';
import type { Api } from '../../web/api';

export const memory: Memory = {
  id: 'M1', projectId: 'P1', typeId: 'T1', languageIds: ['L1'], tags: [], title: 'TopBar 刷新闪烁', summary: '重复订阅导致闪烁',
  body: { problem: '闪烁', cause: '重复订阅', attempts: '① 加节流，无效\n② 改单例，仍闪\n③ 日志发现订阅两次', solution: '取消订阅', verification: '切换 50 次无闪烁', limits: '' },
  triggers: { files: ['src/TopBar.ts'], errorSignatures: [], keywords: [] }, appliesTo: [], status: 'active', authorId: 'U1', tool: 'claude',
  source: { kind: 'agent', ref: '' }, evidence: [{ path: 'src/TopBar.ts' }], review: { score: 91, comments: '', model: 'fake' }, version: 1,
  threadId: null, mergedInto: null, approvedBy: 'U1', createdAt: '2026-11-28T00:00:00Z', updatedAt: '2026-11-28T00:00:00Z', expiresAt: null,
};

export interface Opts { kind?: 'human' | 'agent'; defaultPassword?: boolean; aiPaused?: boolean }

/** 桩 API：按 "METHOD /path"（不含查询串）返回固定数据，并记录所有调用。 */
export function stubApi(o: Opts = {}, extra: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const requests: { method: string; path: string; body: unknown }[] = [];
  const me = { id: 'U1', name: 'admin', kind: o.kind ?? 'human', ownerId: o.kind === 'agent' ? 'H1' : null, isAdmin: true, disabled: false, gitEmails: [], isDefaultAgent: false, usingDefaultPassword: !!o.defaultPassword };
  const data: Record<string, unknown> = {
    'GET /me': { member: me, roles: [{ projectId: 'P1', code: 'game', name: '游戏', role: 'admin' }], ownedAgents: [] },
    'GET /projects': { projects: [{ id: 'P1', code: 'game', name: '游戏', builtin: false }, { id: 'P0', code: 'public', name: '公共知识库', builtin: true }] },
    'GET /settings': { settings: { aiPaused: !!o.aiPaused, pollSeconds: 30 } },
    'GET /stats': { avoided: 7, missed: 1, created: 4, netChange: -2, topUseful: [{ id: 'M1', title: memory.title, avoided: 5 }], pendingEvents: 3, aiPaused: !!o.aiPaused },
    'GET /types': { types: [{ id: 'T1', name: '踩坑', threshold: 85, approval: 'approver', expireDays: null, personal: false, builtin: true }] },
    'GET /languages': { languages: [{ id: 'L1', name: 'TypeScript' }] },
    'GET /memories': { memories: [memory], total: 1 },
    'GET /memories/M1': { memory, thread: [], likes: { total: 2, inherited: 0, likers: [] }, feedback: { useful: 3, useless: 0, wrong: 0 }, favorite: false },
    'GET /memories/M1/versions': { versions: [] },
    'GET /memories/M1/reads': { reads: [], avoided: 5 },
    'GET /audit': { entries: [] },
    'GET /ranking': { items: [{ id: 'M1', projectId: 'P1', title: memory.title, value: 9 }] },
    'GET /events': { events: [] },
    'GET /recycle': { memories: [] },
    'GET /reads': { reads: [], titles: {} },
    'GET /members': { members: [me] },
    ...extra,
  };
  const call = async (method: string, path: string, body?: unknown) => {
    calls.push(`${method} ${path}`);
    requests.push({ method, path, body });
    const key = `${method} ${path.split('?')[0]}`;
    if (key in data) {
      const v = data[key];
      return structuredClone(typeof v === 'function' ? (v as (b: unknown, p: string) => unknown)(body, path) : v);
    }
    if (method !== 'GET') return { ok: true, body };
    throw Object.assign(new Error(`no stub for ${key}`), { status: 404, code: 'NOT_FOUND' });
  };
  const api: Api = {
    get: (p) => call('GET', p) as any,
    post: (p, b) => call('POST', p, b) as any,
    put: (p, b) => call('PUT', p, b) as any,
    patch: (p, b) => call('PATCH', p, b) as any,
    del: (p) => call('DELETE', p) as any,
  };
  /** 最后一次匹配「METHOD /path」（不含查询串）的请求体 */
  const bodyOf = (key: string) => [...requests].reverse().find((r) => `${r.method} ${r.path.split('?')[0]}` === key)?.body;
  return { api, calls, requests, bodyOf };
}


/** 给文本 / 数字输入框赋值并触发 React onChange。
 *  react-dom 在导入时检测 DOM（早于 setupDom 注册 happy-dom），于是对文本框退回旧版 IE 事件路径，
 *  fireEvent.change / input 都触发不了 onChange；这里写入原生值后直接调用 React 挂在元素上的 onChange。 */
export function typeInto(el: HTMLElement, value: string): void {
  let proto = Object.getPrototypeOf(el);
  while (proto && !Object.getOwnPropertyDescriptor(proto, 'value')) proto = Object.getPrototypeOf(proto);
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const props = key ? (el as unknown as Record<string, { onChange?(e: unknown): void }>)[key] : undefined;
  act(() => props?.onChange?.({ target: el, currentTarget: el }));
}
