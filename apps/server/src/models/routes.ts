import type { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app';
import { audit, actorOf } from '../audit/log';
import { requireAuth, requirePerm } from '../auth/middleware';
import { humanOnly } from '../settings/ai-guard';
import { getModelConfig, setModelConfig } from './registry';
import { MODEL_ROLES, type ModelConfig, type ModelRole } from './types';

export const MASK = '••••';

const str = z.string().trim();
const Config = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('anthropic-api'), apiKey: str.min(1), baseUrl: str.url().optional().or(z.literal('')), model: str.optional(), fallbacks: z.boolean().optional() }).strict(),
  z.object({ kind: z.literal('openai-api'), apiKey: str.min(1), baseUrl: str.url().optional().or(z.literal('')), model: str.min(1) }).strict(),
  z.object({ kind: z.literal('claude-cli'), model: str.optional(), binary: str.optional() }).strict(),
  z.object({ kind: z.literal('codex-cli'), model: str.optional(), binary: str.optional() }).strict(),
  z.object({ kind: z.literal('fake'), script: str.regex(/^[\w-]+$/) }).strict(),
]);
const PutBody = z.object({ generator: Config.nullable(), reviewer: Config.nullable(), curator: Config.nullable() }).partial().strict();

function mask(config: ModelConfig | null): unknown {
  if (!config) return null;
  return 'apiKey' in config ? { ...config, apiKey: MASK } : config;
}

export function registerModelRoutes(app: Hono<AppEnv>): void {
  app.get('/api/v1/models', requireAuth, requirePerm('admin.models'), (c) => {
    const { db, models } = c.get('deps');
    const out: Record<string, unknown> = {};
    const labels: Record<string, string | null> = {};
    for (const role of MODEL_ROLES) {
      out[role] = mask(getModelConfig(db, role));
      labels[role] = models?.has(role) ? models.get(role).label : null;
    }
    return c.json({ models: out, labels });
  });

  // 测试连接：发一次很小的请求（不重试）
  app.post('/api/v1/models/test', requireAuth, requirePerm('admin.models'), humanOnly, async (c) => {
    const { models } = c.get('deps');
    const { role } = z.object({ role: z.enum(MODEL_ROLES as [ModelRole, ...ModelRole[]]) }).parse(await c.req.json());
    if (!models?.has(role)) return c.json({ ok: false, message: '该角色还没有配置模型' });
    const adapter = models.get(role);
    const started = Date.now();
    try {
      const reply = await adapter.complete({ system: '你是连通性测试。只回复 OK。', user: '完成 OK', schema: { type: 'string' }, timeoutMs: 60_000 });
      return c.json({ ok: true, label: adapter.label, ms: Date.now() - started, reply: reply.trim().slice(0, 200) });
    } catch (err) {
      return c.json({ ok: false, label: adapter.label, ms: Date.now() - started, message: (err instanceof Error ? err.message : String(err)).slice(0, 500) });
    }
  });

  app.put('/api/v1/models', requireAuth, requirePerm('admin.models'), humanOnly, async (c) => {
    const { db, now } = c.get('deps');
    const body = PutBody.parse(await c.req.json());
    db.transaction(() => {
      for (const [role, next] of Object.entries(body) as [ModelRole, ModelConfig | null][]) {
        const before = getModelConfig(db, role);
        let value = next;
        if (value && 'apiKey' in value && value.apiKey === MASK) {
          // 未提供新密钥：沿用同类、同地址配置的原密钥（改了 baseUrl 必须重新填写，防止密钥被发往新地址）
          const sameUrl = (x: unknown) => ((x as { baseUrl?: string }).baseUrl ?? '') === ((value as { baseUrl?: string }).baseUrl ?? '');
          if (!before || !('apiKey' in before) || before.kind !== value.kind || !sameUrl(before)) throw new z.ZodError([{ code: 'custom', path: [role, 'apiKey'], message: '需要填写 API 密钥' }]);
          value = { ...value, apiKey: before.apiKey } as ModelConfig;
        }
        setModelConfig(db, role, value);
        audit(db, { actor: actorOf(c.get('member')), action: 'model-config', target: `model:${role}`, before: mask(before), after: mask(value) }, now());
      }
    })();
    const out: Record<string, unknown> = {};
    for (const role of MODEL_ROLES) out[role] = mask(getModelConfig(db, role));
    return c.json({ models: out });
  });
}
