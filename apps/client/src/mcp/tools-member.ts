import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Memory, RecallEntry, SearchTier } from '@matriarch/shared/types';
import { ApiError, ApiUnavailable, MODEL_CALL_TIMEOUT_MS } from '../api/client';
import { collectDiff, scopeError, type DiffScope } from '../capture/git';
import { isAbsolute } from 'node:path';
import { toRepoPath } from '@matriarch/shared/triggers';
import { checkEvidence } from '../check/evidence';
import { reportFalsePositive } from '../check/rules';
import { checkVersions } from '../check/versions';
import { cachedMemory, cacheMemory } from '../local/cache';
import { enqueue } from '../local/queue';
import { loadInbox, searchOffline, syncOnce, type SearchHit } from '../local/sync';
import { emptyBody, PersonalStore } from '../personal/store';
import { pausedResult } from '../onboard/state';
import { explain, fail, ok, type McpSession } from './session';

const SECTION_LABELS: [keyof Memory['body'], string][] = [
  ['problem', '问题'], ['cause', '原因'], ['attempts', '尝试过（无效）'], ['solution', '解决办法'], ['verification', '验证'], ['limits', '限制'],
];

const publicMark = (e: RecallEntry, s: McpSession) => (e.projectId !== s.projectId ? '（公共）' : '');

function line(h: SearchHit, offline: boolean, s: McpSession): string {
  return `- [${h.entry.id}]${h.favorite ? ' ★' : ''} ${h.entry.title}${publicMark(h.entry, s)} — ${h.entry.summary}（${offline && !h.reason.startsWith('离线') ? `离线·${h.reason}` : h.reason}）`;
}

export function formatMemory(m: Memory, notes: string[], bodyMax: number): string {
  const body = SECTION_LABELS.filter(([k]) => m.body[k]?.trim()).map(([k, label]) => `## ${label}\n${m.body[k].trim()}`).join('\n\n');
  const clipped = body.length > bodyMax ? `${body.slice(0, bodyMax)}\n…（已截断）` : body;
  const meta = [
    m.triggers.files.length ? `相关文件：${m.triggers.files.join('、')}` : '',
    m.triggers.errorSignatures.length ? `错误特征：${m.triggers.errorSignatures.join(' | ')}` : '',
    m.appliesTo.length ? `适用版本：${m.appliesTo.map((a) => `${a.pkg} ${a.range}`).join('、')}` : '',
    m.evidence.length ? `证据：${m.evidence.map((e) => e.path + (e.lines ? `:${e.lines}` : '')).join('、')}` : '',
  ].filter(Boolean);
  return [`# ${m.title}  [${m.id}]`, ...notes.map((n) => `⚠ ${n}`), m.summary, clipped, ...meta, '用完请用 feedback_memory 告诉团队它是否有用。'].join('\n\n');
}

const TOKEN_NOTE = '令牌无效或已被停用，请让负责人重新生成令牌（matriarch profile add）；以下来自本地缓存';
/** 离线或令牌失效时读接口回退到本地缓存；返回附加说明，其他错误返回 null。 */
function fallbackNote(err: unknown): string | null {
  if (err instanceof ApiUnavailable) return '';
  if (err instanceof ApiError && err.status === 401) return TOKEN_NOTE;
  return null;
}

type FavoriteEntry = RecallEntry & { pushUntil?: string | null; pushing?: boolean };
const pad2 = (n: number) => String(n).padStart(2, '0');
function pushLabel(e: FavoriteEntry): string {
  if (e.pushing === false) return '（已过期）';
  if (e.pushUntil == null) return '（长期）';
  const d = new Date(Date.parse(e.pushUntil));
  if (Number.isNaN(d.getTime())) return '（长期）';
  return `（推送至 ${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}）`;
}

const SEARCH_DESC = '检索团队记忆（摘要）。改动不熟悉的代码、遇到报错、开始新任务前先查一下。返回 id、标题、摘要、召回理由，★ 表示收藏。';
const SEARCH_DESC_AGENT = `${SEARCH_DESC}可以一次给多个 queries（原话、报错原文、模块或文件名等不同说法）；结果不相关就换个说法再查一次。`;

export function registerMemberTools(server: McpServer, s: McpSession, opts: { tier: SearchTier } = { tier: 'off' }): void {
  const agentTier = opts.tier === 'agent';
  const common = { types: z.array(z.string()).optional(), languages: z.array(z.string()).optional(), limit: z.number().int().min(1).max(20).optional() };
  const searchSchema = agentTier
    ? { query: z.string().min(1).max(500).optional(), queries: z.array(z.string().min(1).max(500)).min(1).max(4).optional(), ...common }
    : { query: z.string().min(1).max(500), ...common };
  server.registerTool('search_memory', {
    description: agentTier ? SEARCH_DESC_AGENT : SEARCH_DESC,
    inputSchema: searchSchema as any,
  }, async (args: { query?: string; queries?: string[]; types?: string[]; languages?: string[]; limit?: number }) => {
    const { types, languages, limit } = args;
    const paused = pausedResult();
    if (paused) return paused;
    const qs = agentTier ? [...new Set([...(args.queries ?? []), ...(args.query ? [args.query] : [])])].slice(0, 4) : [args.query as string];
    if (qs.length === 0) return fail('需要提供 query 或 queries。');
    const query = qs.join(' | ');
    let hits: SearchHit[] = [];
    let offline = false;
    let note = '';
    const filtered = !!(types?.length || languages?.length);
    try {
      if (!s.projectId) throw new ApiUnavailable('项目未同步');
      if (agentTier) {
        const body: Record<string, unknown> = { project: s.projectId, queries: qs, limit: limit ?? 8 };
        if (types?.length) body.types = types;
        if (languages?.length) body.languages = languages;
        hits = (await s.api.post<{ hits: SearchHit[] }>('/search', body)).hits;
      } else {
        const params: Record<string, string | number> = { project: s.projectId, q: qs[0], limit: limit ?? 8 };
        if (types?.length) params.types = types.join(',');
        if (languages?.length) params.languages = languages.join(',');
        hits = (await s.api.get<{ hits: SearchHit[] }>('/search', params)).hits;
      }
    } catch (err) {
      const fb = fallbackNote(err);
      if (fb === null) return fail(explain(err));
      offline = true;
      // 本地索引没有类型 / 语言名称：离线时不过滤并如实说明
      note = filtered ? `${fb || '离线结果，来自本地索引'}；离线时未按类型 / 语言过滤` : fb;
      const seen = new Set<string>();
      hits = [];
      for (const q of qs) {
        for (const h of searchOffline(s.binding.project, q, limit ?? 8)) {
          if (!seen.has(h.entry.id)) {
            seen.add(h.entry.id);
            hits.push(h);
          }
        }
      }
      hits = hits.slice(0, limit ?? 8);
    }
    const personal = qs.flatMap((q) => PersonalStore.search(s.binding.project, q, 3)).filter((p, i, arr) => arr.findIndex((x) => x.id === p.id) === i).slice(0, 3);
    s.logRead('search', { query, memoryIds: hits.map((h) => h.entry.id), reason: 'search_memory', recallKind: 'search' });
    const lines = hits.map((h) => line(h, offline, s));
    for (const p of personal) lines.push(`- [个人:${p.id}] ${p.title} — ${p.summary}（个人记忆，仅本机）`);
    const head = note ? `（${note}）` : offline ? '（离线结果，来自本地索引）' : '';
    if (lines.length === 0) return ok(`没有找到与「${query}」相关的记忆。${note ? `（${note}）` : offline ? '（当前离线，只搜索了本地索引）' : ''}`);
    return ok(`${head ? `${head}\n` : ''}${lines.join('\n')}\n\n需要全文时调用 get_memory。`);
  });

  server.registerTool('get_memory', {
    description: '读取一条团队记忆的全文（含证据与版本核对）。每个会话有读取额度。',
    inputSchema: { id: z.string().min(1).max(100) },
  }, async ({ id }) => {
    const paused = pausedResult();
    if (paused) return paused;
    const budget = s.index().budget;
    if (s.getCount >= budget.getMemoryPerSession) {
      return ok(`本会话的全文读取额度（${budget.getMemoryPerSession} 条）已用完。请根据已有摘要继续，或在新会话中再读取。`);
    }
    let m: Memory | null = null;
    let offline = false;
    let note = '';
    try {
      m = (await s.api.get<{ memory: Memory }>(`/memories/${encodeURIComponent(id)}`)).memory;
      cacheMemory(s.binding.project, m);
    } catch (err) {
      const fb = fallbackNote(err);
      if (fb === null) return fail(explain(err));
      offline = true;
      note = fb;
      m = cachedMemory(s.binding.project, id);
      if (!m) return fail('服务端不可用，本地也没有这条记忆的缓存。');
    }
    s.getCount++;
    const notes: string[] = [];
    if (offline) notes.push(note || '离线：来自本地缓存，可能不是最新版本');
    if (m.status !== 'active') notes.push(`这条记忆当前状态为 ${m.status}`);
    // 证据路径相对于记忆所属项目的仓库：公共知识库或其他项目的记忆不按本仓库核对
    const ev = m.projectId === (s.projectId ?? s.index().projectId) ? checkEvidence(s.binding.repoRoot, m) : { status: 'ok' as const, missing: [] };
    if (ev.status === 'invalid') {
      notes.push(`证据已失效，谨慎使用（缺失：${ev.missing.join('、')}）`);
      enqueue('event', { type: 'evidence-invalid', memoryId: m.id, payload: { missing: ev.missing } }, s.binding.profile.name);
    } else if (ev.status === 'pending-merge') {
      notes.push(`证据待合并（本地暂无：${ev.missing.join('、')}）`);
    }
    const ver = checkVersions(s.binding.repoRoot, m);
    if (ver.status === 'mismatch') {
      notes.push(`版本可能不适用：${ver.details.join('；')}`);
      enqueue('event', { type: 'version-mismatch', memoryId: m.id, payload: { details: ver.details } }, s.binding.profile.name);
    }
    s.logRead('get', { memoryIds: [m.id], reason: 'get_memory', quota: { used: s.getCount, max: budget.getMemoryPerSession } });
    return ok(formatMemory(m, notes, budget.bodyMaxChars));
  });

  server.registerTool('capture_memory', {
    description: '问题已解决并验证后，把这次经验提交给团队（服务端会判断是否值得记、独立审查）。未解决或未验证时不要调用。',
    inputSchema: {
      summary_of_attempts: z.string().min(1).max(8000).describe('问题现象、尝试过的做法、最终解决办法与验证方式'),
      error_text: z.string().max(8000).optional(),
      diff_scope: z.enum(['uncommitted', 'last-commit', 'range']),
      range: z.string().max(200).optional().describe('diff_scope=range 时，如 abc123..def456'),
    },
  }, async ({ summary_of_attempts, error_text, diff_scope, range }) => {
    const paused = pausedResult();
    if (paused) return paused;
    let scope: DiffScope;
    if (diff_scope === 'range') {
      const [from, to] = (range ?? '').split('..');
      if (!from || !to) return fail('diff_scope=range 时需要 range，例如 abc123..def456');
      scope = { kind: 'range', from, to };
    } else scope = diff_scope === 'uncommitted' ? { kind: 'uncommitted' } : { kind: 'commit' };
    const bad = scopeError(scope);
    if (bad) return fail(bad);
    const { diff, commits } = collectDiff(s.binding.repoRoot, scope);
    if (!diff.trim()) return ok('没有改动可提交（diff 为空）。请确认改动范围。');
    if (!s.projectId) return fail('服务端不可用（离线），请稍后再试。');
    try {
      const r = await s.api.post<any>('/capture', {
        projectId: s.projectId,
        source: { kind: 'agent', ref: commits[0]?.sha ?? s.sessionKey },
        tool: s.tool,
        diff,
        agentSummary: summary_of_attempts,
        errorText: error_text,
        commitMessages: commits.map((c) => c.message),
      }, { timeoutMs: MODEL_CALL_TIMEOUT_MS });
      const text: Record<string, string> = {
        'not-worth': `服务端判断不值得记录：${r.reason ?? ''}`,
        returned: `审查未通过（${r.score} 分）：${r.comments}。候选已退回到你的消息中心，可存为个人记忆。`,
        pending: `已提交，等待批准（${r.memoryId}）。`,
        active: `已生效（${r.memoryId}）。`,
        queued: 'AI 处理已暂停，提交已排队，恢复后自动处理。',
      };
      return ok(text[r.kind] ?? JSON.stringify(r));
    } catch (err) {
      return fail(explain(err));
    }
  });

  server.registerTool('feedback_memory', {
    description: '告诉团队某条记忆是否有用：useful（有用）/ useless（没用）/ wrong（错误，请写原因）。',
    inputSchema: { id: z.string().min(1), value: z.enum(['useful', 'useless', 'wrong']), reason: z.string().max(2000).optional() },
  }, async ({ id, value, reason }) => {
    try {
      await s.api.post(`/memories/${encodeURIComponent(id)}/feedback`, { value, reason });
      s.logRead('feedback', { memoryIds: [id], reason: value });
      return ok('已记录反馈，谢谢。');
    } catch (err) {
      return fail(explain(err));
    }
  });

  server.registerTool('report_rule_false_positive', {
    description: '检查规则误报：护栏提示"这段写法正是…里记录的问题"、但你确认那处代码其实没有问题时调用。Agent 的标记只是建议，需人类复核后才生效（复核前该位置仍会上报、CI 仍会检出）；护栏不再对这个位置重复提示。',
    inputSchema: { id: z.string().min(1).max(100).describe('记忆 id'), file: z.string().min(1).max(500).describe('提示里的文件（仓库相对路径）'), line: z.number().int().min(1) },
  }, async ({ id, file, line }) => {
    const rel = isAbsolute(file) ? toRepoPath(file, s.binding.repoRoot) : file.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel) return fail('文件不在本仓库内');
    try {
      const { marked, confirmed } = await reportFalsePositive(s.api, s.binding, { memoryId: id, file: rel, line });
      if (confirmed) return ok(marked ? '已标为误报，谢谢。这个位置之后不再提示。' : '已在本机记为误报（服务端还没有这处命中的记录）；这个位置之后不再提示。');
      return ok(marked
        ? '已记为疑似误报，人类复核后生效（复核前这个位置仍会上报、CI 仍会检出）。护栏不再对这个位置重复提示。'
        : '已在本机记为疑似误报（服务端还没有这处命中的记录），人类复核后生效。护栏不再对这个位置重复提示。');
    } catch (err) {
      const fb = fallbackNote(err);
      if (fb === null) return fail(explain(err));
      return ok('已在本机记为疑似误报；服务端暂不可用，人类复核后生效。护栏不再对这个位置重复提示。');
    }
  });

  server.registerTool('list_favorites', { description: '列出收藏的记忆（含负责人的收藏）。', inputSchema: {} }, async () => {
    const paused = pausedResult();
    if (paused) return paused;
    try {
      if (!s.projectId) throw new ApiUnavailable('项目未同步');
      const { entries } = await s.api.get<{ entries: FavoriteEntry[] }>('/favorites', { project: s.projectId });
      s.logRead('favorites', { memoryIds: entries.map((e) => e.id), reason: 'list_favorites', recallKind: 'favorites' });
      if (entries.length === 0) return ok('还没有收藏。');
      return ok(entries.map((e) => `- [${e.id}] ★ ${e.title}${publicMark(e, s)}${pushLabel(e)} — ${e.summary}`).join('\n'));
    } catch (err) {
      return fail(explain(err));
    }
  });

  server.registerTool('favorite_memory', {
    description: '收藏或取消收藏一条记忆。days：主动推送天数（默认 7，0 表示长期）；过期后仍保留在收藏里，只是不再主动推送。',
    inputSchema: { id: z.string().min(1), on: z.boolean(), days: z.number().int().min(0).max(365).optional() },
  }, async ({ id, on, days }) => {
    try {
      if (on) await s.api.post(`/memories/${encodeURIComponent(id)}/favorite`, days === undefined ? undefined : { days: days === 0 ? null : days });
      else await s.api.del(`/memories/${encodeURIComponent(id)}/favorite`);
      return ok(on ? '已收藏。' : '已取消收藏。');
    } catch (err) {
      return fail(explain(err));
    }
  });

  server.registerTool('save_personal_memory', {
    description: '把经验只存在本机（不上传）。适合尚未验证、只对自己有用的内容。',
    inputSchema: { title: z.string().min(1).max(200), summary: z.string().max(500), body: z.string().max(20000) },
  }, async ({ title, summary, body }) => {
    const m = PersonalStore.save(s.binding.project, { title, summary, body: { ...emptyBody(), solution: body }, evidence: [] });
    return ok(`已存为个人记忆（仅本机）：${m.file}`);
  });

  server.registerTool('list_notifications', { description: '查看消息中心（审核结果、记忆变更、提醒）。', inputSchema: {} }, async () => {
    try {
      await syncOnce(s.binding);
    } catch {
      // 离线时显示本地已有消息
    }
    const items = loadInbox().filter((n) => n.profile === s.binding.profile.name).slice(-20).reverse();
    if (items.length === 0) return ok('没有新消息。');
    return ok(items.map((n) => `- ${n.createdAt.slice(0, 16).replace('T', ' ')} ${n.kind}：${n.payload?.title ?? n.payload?.comments ?? ''}`).join('\n'));
  });
}
