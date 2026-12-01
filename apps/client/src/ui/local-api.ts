import type { Id, Memory } from '@matriarch/shared/types';
import { Api, ApiError, ApiUnavailable, MODEL_CALL_TIMEOUT_MS } from '../api/client';
import type { Binding } from '../config/binding';
import { collectDiff, scopeError, type DiffScope } from '../capture/git';
import { listSessions, readSessionExcerpt } from '../capture/sessions';
import { checkEvidence } from '../check/evidence';
import { reportFalsePositive } from '../check/rules';
import { RecallIndex } from '../local/recall-index';
import { loadInbox, removeFromInbox, resolveProjectId, syncOnce } from '../local/sync';
import { emptyBody, PersonalStore, saveReturnedAsPersonal } from '../personal/store';

export const TOKEN_HEADER = 'x-matriarch-local';

export interface LocalApiContext {
  binding: Binding;
  token: string;
  port(): number;
  /** 消息中心显示哪些档案的消息（默认只有当前档案）。 */
  inboxProfiles?: string[];
}

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
const fail = (status: number, code: string, message: string) => json({ code, message }, status);

function scopeFrom(q: URLSearchParams | Record<string, any>): DiffScope {
  const get = (k: string) => (q instanceof URLSearchParams ? q.get(k) : q[k]) ?? undefined;
  const kind = get('kind') ?? get('scope');
  let scope: DiffScope = { kind: 'uncommitted' };
  if (kind === 'commit') scope = get('sha') ? { kind: 'commit', sha: String(get('sha')) } : { kind: 'commit' };
  if (kind === 'range') {
    if (!get('from') || !get('to')) throw new ApiError(422, 'VALIDATION', '提交范围需要起止');
    scope = { kind: 'range', from: String(get('from')), to: String(get('to')) };
  }
  const bad = scopeError(scope);
  if (bad) throw new ApiError(422, 'VALIDATION', bad);
  return scope;
}

function diffSummary(diff: string) {
  const files = [...diff.matchAll(/^diff --git a\/(.+?) b\//gm)].map((m) => m[1]!);
  const added = (diff.match(/^\+(?!\+\+)/gm) ?? []).length;
  const removed = (diff.match(/^-(?!--)/gm) ?? []).length;
  return { files, added, removed, bytes: diff.length };
}

/**
 * 客户端本地 API（/local/*）：只处理本机页面发来的请求——Host 必须是 127.0.0.1:<端口>，并带启动时生成的令牌头。
 * /local/api/* 原样代理到服务端 /api/v1/*，附当前档案令牌；令牌不回给页面。
 */
export function createLocalApi(ctx: LocalApiContext) {
  const { binding } = ctx;
  const inboxProfiles = new Set(ctx.inboxProfiles ?? [binding.profile.name]);
  const api = new Api(binding.profile, { timeoutMs: MODEL_CALL_TIMEOUT_MS });
  let projectId: Id | null = null;
  const pid = async () => {
    if (projectId) return projectId;
    const index = RecallIndex.load(binding.project);
    projectId = await resolveProjectId(api, index);
    index.save();
    return projectId;
  };

  async function proxy(req: Request, rest: string, search: string): Promise<Response> {
    const headers: Record<string, string> = { authorization: `Bearer ${binding.profile.token}` };
    const type = req.headers.get('content-type');
    if (type) headers['content-type'] = type;
    try {
      const res = await fetch(`${binding.profile.server.replace(/\/$/, '')}/api/v1${rest}${search}`, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer(),
        signal: AbortSignal.timeout(req.method === 'GET' ? 30_000 : MODEL_CALL_TIMEOUT_MS),
      });
      return new Response(res.body, { status: res.status, headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' } });
    } catch {
      return fail(503, 'OFFLINE', '服务端不可达');
    }
  }

  async function route(req: Request, url: URL): Promise<Response> {
    const path = url.pathname.replace(/^\/local/, '');
    const m = req.method;
    const body = async () => (m === 'GET' ? {} : await req.json().catch(() => ({})));
    if (path.startsWith('/api/')) return proxy(req, path.slice(4), url.search);

    if (m === 'GET' && path === '/context') {
      const p = binding.profile;
      return json({ project: binding.project, repoRoot: binding.repoRoot, profile: { name: p.name, kind: p.kind, server: p.server, memberId: p.memberId }, projectId: await pid().catch(() => null) });
    }
    if (m === 'GET' && path === '/diff') {
      const { diff, commits } = collectDiff(binding.repoRoot, scopeFrom(url.searchParams));
      return json({ ...diffSummary(diff), commits: commits.map((c) => ({ sha: c.sha, message: c.message })) });
    }
    if (m === 'GET' && path === '/sessions') return json({ sessions: listSessions(binding.repoRoot).slice(0, 50) });

    if (m === 'POST' && path === '/drafts') {
      const b = await body();
      const { diff, commits } = collectDiff(binding.repoRoot, scopeFrom(b.scope ?? {}));
      if (!diff.trim()) return fail(422, 'EMPTY_DIFF', '所选来源没有改动');
      let session: string | undefined;
      if (b.sessionId) {
        const ref = listSessions(binding.repoRoot).find((s) => s.id === b.sessionId);
        if (!ref) return fail(404, 'NOT_FOUND', '找不到该会话');
        session = readSessionExcerpt(ref);
      }
      const r = await api.post('/drafts', {
        projectId: await pid(), source: { kind: 'web', ref: commits[0]?.sha ?? '' }, tool: b.sessionId ? 'agent-session' : null, diff, session, commitMessages: commits.map((c) => c.message),
      });
      return json(r);
    }
    const personalMatch = path.match(/^\/drafts\/([\w-]+)\/personal$/);
    if (m === 'POST' && personalMatch) {
      const b = await body();
      const c = b.edits ?? {};
      if (typeof c.title !== 'string' || !c.title.trim()) return fail(422, 'VALIDATION', '标题不能为空');
      const saved = PersonalStore.save(binding.project, { title: c.title, summary: c.summary ?? '', body: { ...emptyBody(), ...(c.body ?? {}) }, evidence: Array.isArray(c.evidence) ? c.evidence : [] });
      await api.post(`/drafts/${personalMatch[1]}/discard`).catch(() => undefined);
      return json({ memory: saved });
    }

    if (m === 'GET' && path === '/personal') return json({ memories: PersonalStore.list(binding.project) });
    if (m === 'POST' && path === '/personal/share') {
      const b = await body();
      return json(await PersonalStore.share(binding.project, String(b.file ?? ''), { repoRoot: binding.repoRoot, api, projectId: await pid() }));
    }

    if (m === 'GET' && path === '/inbox') {
      const items = loadInbox().filter((n) => inboxProfiles.has(n.profile) && n.project === binding.project);
      return json({ items: items.slice(-200).reverse() });
    }
    if (m === 'POST' && path === '/sync') return json(await syncOnce(binding, { timeoutMs: 5000 }));
    const inboxMatch = path.match(/^\/inbox\/([\w-]+)\/(save|dismiss)$/);
    if (m === 'POST' && inboxMatch) {
      const item = loadInbox().find((n) => n.id === inboxMatch[1] && inboxProfiles.has(n.profile) && n.project === binding.project);
      if (!item) return fail(404, 'NOT_FOUND', '找不到这条消息');
      const saved = inboxMatch[2] === 'save' ? saveReturnedAsPersonal(binding.project, item) : null;
      removeFromInbox([item.id]);
      return json({ ok: true, memory: saved });
    }

    const evMatch = path.match(/^\/evidence\/([\w-]+)$/);
    if (m === 'GET' && evMatch) {
      const { memory } = await api.get<{ memory: Memory }>(`/memories/${evMatch[1]}`);
      if (memory.projectId !== (await pid().catch(() => null))) return json({ status: 'ok', missing: [], otherProject: true });
      return json(checkEvidence(binding.repoRoot, memory));
    }
    // 三期：规则命中标误报（同时记在本机，之后不再提示、不再上报）
    if (m === 'POST' && path === '/rule-hits/false-positive') {
      const b = await body();
      if (typeof b.memoryId !== 'string' || typeof b.file !== 'string' || typeof b.line !== 'number') return fail(422, 'VALIDATION', '缺少 memoryId / file / line');
      return json(await reportFalsePositive(api, binding, { memoryId: b.memoryId, file: b.file, line: b.line, hitId: typeof b.hitId === 'string' ? b.hitId : undefined, excerpt: typeof b.excerpt === 'string' ? b.excerpt : '' }));
    }
    if (m === 'POST' && path === '/handoff') {
      const b = await body();
      const to = typeof b.to === 'string' ? b.to : '/';
      return json(await api.post('/auth/handoff', { to }));
    }
    return fail(404, 'NOT_FOUND', 'not found');
  }

  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const host = req.headers.get('host');
    if (host !== `127.0.0.1:${ctx.port()}` || req.headers.get(TOKEN_HEADER) !== ctx.token) return fail(403, 'FORBIDDEN', '只接受本机页面的请求');
    try {
      return await route(req, url);
    } catch (err) {
      if (err instanceof ApiUnavailable) return fail(503, 'OFFLINE', err.message);
      if (err instanceof ApiError) return fail(err.status, err.code, err.message);
      const code = (err as { code?: string })?.code;
      return fail(code ? 422 : 500, code ?? 'INTERNAL', err instanceof Error ? err.message : String(err));
    }
  };
}
