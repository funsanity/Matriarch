import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { describeRun, runReview } from '../api/reviews';
import { explain, fail, ok, type McpSession } from './session';

const json = (v: unknown) => ok(JSON.stringify(v, null, 2));

export function registerMaintainerTools(server: McpServer, s: McpSession): void {
  server.registerTool('list_events', {
    description: '列出本项目待处理事件（待审核、证据失效、漏召回等）。',
    inputSchema: { type: z.string().optional(), open: z.boolean().optional() },
  }, async ({ type, open }) => {
    try {
      const { events } = await s.api.get<{ events: any[] }>('/events', { project: s.projectId ?? undefined, type, open: open === false ? '0' : undefined });
      if (events.length === 0) return ok('没有待处理事件。');
      return ok(events.map((e) => `- [${e.id}] ${e.type} ${e.memoryTitle ?? ''}${e.memoryId ? `（${e.memoryId}）` : ''} ${e.createdAt.slice(0, 10)}`).join('\n'));
    } catch (err) {
      return fail(explain(err));
    }
  });

  server.registerTool('resolve_event', {
    description: '处理事件：approve / reject（仅待审核）、recycle（删除记忆）、dismiss（忽略）、note（备注后关闭）。',
    inputSchema: { id: z.string().min(1), action: z.enum(['approve', 'reject', 'dismiss', 'recycle', 'note']), note: z.string().max(2000).optional() },
  }, async ({ id, action, note }) => {
    try {
      await s.api.post(`/events/${encodeURIComponent(id)}/resolve`, { action, note });
      return ok('已处理。');
    } catch (err) {
      return fail(explain(err));
    }
  });

  server.registerTool('merge_memories', {
    description: '把重复的记忆合并进一条（来源变为"已合并"，点赞继承到目标）。',
    inputSchema: { toId: z.string().min(1), fromIds: z.array(z.string().min(1)).min(1).max(50) },
  }, async ({ toId, fromIds }) => {
    try {
      const r = await s.api.post<{ merged: string[] }>(`/memories/${encodeURIComponent(toId)}/merge`, { fromIds });
      return ok(`已合并 ${r.merged.length} 条到 ${toId}。`);
    } catch (err) {
      return fail(explain(err));
    }
  });

  server.registerTool('delete_memory', { description: '把记忆移到回收站（可恢复）。', inputSchema: { id: z.string().min(1) } }, async ({ id }) => {
    try {
      await s.api.post(`/memories/${encodeURIComponent(id)}/delete`);
      return ok('已移到回收站。');
    } catch (err) {
      return fail(explain(err));
    }
  });

  server.registerTool('restore_memory', { description: '从回收站恢复记忆。', inputSchema: { id: z.string().min(1) } }, async ({ id }) => {
    try {
      await s.api.post(`/memories/${encodeURIComponent(id)}/restore`);
      return ok('已恢复。');
    } catch (err) {
      return fail(explain(err));
    }
  });

  server.registerTool('start_review', {
    description: '让整理 AI 复审本项目记忆（选中几条，或按健康分 / 类型圈定），返回汇总：审查多少条、各类建议、净减少多少条。按执行模式直接执行或产生待确认建议。',
    inputSchema: { ids: z.array(z.string().min(1)).max(200).optional(), healthBelow: z.number().int().min(0).max(101).optional(), typeId: z.string().optional() },
  }, async ({ ids, healthBelow, typeId }) => {
    try {
      const scope = { projectId: s.projectId ?? undefined, ids, healthBelow, typeId };
      let est = '';
      const { run } = await runReview(s.api, scope, (e) => {
        est = `共 ${e.count} 条，预计模型调用 ${e.modelCalls} 次。`;
        return true;
      });
      return ok(`${est}${est ? '\n' : ''}${describeRun(run)}`);
    } catch (err) {
      return fail(explain(err));
    }
  });

  server.registerTool('list_proposals', {
    description: '列出本项目整理 AI 的待确认建议（合并、删除、更新、过期、升级为团队标准）。',
    inputSchema: { status: z.enum(['proposed', 'applied', 'rejected', 'stale']).optional() },
  }, async ({ status }) => {
    try {
      const { proposals } = await s.api.get<{ proposals: any[] }>('/proposals', { project: s.projectId ?? undefined, status: status ?? 'proposed' });
      if (proposals.length === 0) return ok('没有待确认的建议。');
      return ok(proposals.map((p) => `- [${p.id}] ${p.kind}：${p.memories.map((m: any) => `《${m.title}》`).join(' ← ')}\n  理由：${p.reason}${p.mustReason ? `\n  必须确认：${p.mustReason}` : ''}`).join('\n'));
    } catch (err) {
      return fail(explain(err));
    }
  });

  server.registerTool('decide_proposal', {
    description: '确认（apply，立即执行，可撤销）或拒绝（reject）一条整理建议。',
    inputSchema: { id: z.string().min(1), action: z.enum(['apply', 'reject']), note: z.string().max(2000).optional() },
  }, async ({ id, action, note }) => {
    try {
      await s.api.post(`/proposals/${encodeURIComponent(id)}/${action}`, action === 'reject' ? { note } : {});
      return ok(action === 'apply' ? '已执行（可在后台撤销）。' : '已拒绝。');
    } catch (err) {
      return fail(explain(err));
    }
  });
}

export function registerAdminTools(server: McpServer, s: McpSession): void {
  const Action = z.enum(['list', 'patch']);
  server.registerTool('admin_members', {
    description: '管理员：列出或修改成员（patch 需 id 与 patch 对象）。',
    inputSchema: { action: Action, id: z.string().optional(), patch: z.record(z.unknown()).optional() },
  }, async ({ action, id, patch }) => {
    try {
      if (action === 'list') return json((await s.api.get('/members')).members);
      if (!id || !patch) return fail('patch 需要 id 与 patch');
      return json(await s.api.request('PATCH', `/members/${encodeURIComponent(id)}`, patch));
    } catch (err) {
      return fail(explain(err));
    }
  });

  server.registerTool('admin_projects', {
    description: '管理员：列出或修改项目。',
    inputSchema: { action: Action, id: z.string().optional(), patch: z.record(z.unknown()).optional() },
  }, async ({ action, id, patch }) => {
    try {
      if (action === 'list') return json((await s.api.get('/projects')).projects);
      if (!id || !patch) return fail('patch 需要 id 与 patch');
      return json(await s.api.request('PATCH', `/projects/${encodeURIComponent(id)}`, patch));
    } catch (err) {
      return fail(explain(err));
    }
  });

  server.registerTool('admin_settings', {
    description: '管理员：查看或修改服务端设置。',
    inputSchema: { action: z.enum(['get', 'patch']), patch: z.record(z.unknown()).optional() },
  }, async ({ action, patch }) => {
    try {
      if (action === 'get') return json((await s.api.get('/settings')).settings);
      if (!patch) return fail('patch 需要 patch 对象');
      return json(await s.api.request('PATCH', '/settings', patch));
    } catch (err) {
      return fail(explain(err));
    }
  });
}
