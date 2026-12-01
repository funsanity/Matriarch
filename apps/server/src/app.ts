import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { ZodError } from 'zod';
import type { Member } from '@matriarch/shared/types';
import { registerAuditRoutes } from './audit/routes';
import { registerAuthRoutes } from './auth/routes';
import { registerCatalogRoutes } from './catalog/routes';
import { registerEventRoutes } from './events/routes';
import { registerCuratorRoutes } from './curator/routes';
import { registerSpotCheckRoutes } from './spotcheck/routes';
import { wireSpotChecks } from './spotcheck/sample';
import { HttpError } from './http/errors';
import { registerInstallRoutes } from './install/routes';
import { registerMemberRoutes } from './members/routes';
import { registerMemoryRoutes } from './memories/routes';
import { onMirrorQueued } from './mirror/queue';
import { drainMirror, wireMirror } from './mirror/service';
import { ModelNotConfiguredError, ModelOutputError, type ModelRegistry } from './models/types';
import { registerApproveRoutes } from './pipeline/approve-routes';
import { registerCaptureRoutes } from './pipeline/capture-routes';
import { registerCiRoutes } from './pipeline/ci-routes';
import { registerDraftRoutes } from './pipeline/drafts-routes';
import { registerTransferRoutes } from './transfer/routes';
import { registerSyncRoutes, wireMemoryNotifications } from './notify/sync-routes';
import { drainQueue } from './pipeline/queue';
import { registerShareRoutes } from './pipeline/share-routes';
import { onAiResumed } from './settings/ai-guard';
import { registerModelRoutes } from './models/routes';
import { registerReadRoutes } from './reads/routes';
import type { Embedder } from './search/embed';
import type { RerankerHolder } from './search/rerank';
import { registerPromptRecallRoutes } from './search/prompt-route';
import { registerSearchRoutes } from './search/routes';
import { wireVectorIndex } from './search/vectors';
import { registerSettingsRoutes } from './settings/routes';
import { registerSocialRoutes } from './social/routes';
import { registerStatsRoutes } from './stats/routes';

export interface AppDeps {
  db: Database;
  now: () => Date;
  publicUrl: string;
  /** 模型注册表；未提供时模型相关功能视为未配置。 */
  models?: ModelRegistry;
  /** 抽查抽样用的随机数（测试注入）；默认 Math.random。 */
  random?: () => number;
  /** 本地向量模型（混合检索）；未提供或加载失败时检索为纯关键词。可在启动后异步赋值。 */
  embedder?: Embedder | null;
  /** 可选重排模型（后台开关 retrieval.rerank 开启时才懒加载）。 */
  reranker?: RerankerHolder;
  /** 三期：记忆 Git 镜像根目录（`<数据目录>/mirrors`）；未提供时只入队不执行。 */
  mirrorDir?: string;
  /** 镜像推送使用主机 HOME 与全局 git 配置（凭据助手）；默认隔离。 */
  mirrorUseHostGit?: boolean;
  /** 客户端程序目录（/downloads 与 /api/v1/install-info）；未提供时按 MATRIARCH_CLIENTS_DIR 或可执行文件旁的 clients/ 解析，null 表示没有。 */
  clientsDir?: string | null;
}

export type AppEnv = {
  Variables: {
    deps: AppDeps;
    member: Member;
    token: string;
  };
};

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    c.set('deps', deps);
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json({ code: err.code, message: err.message }, err.status as any);
    }
    if (err instanceof ZodError) {
      return c.json({ code: 'VALIDATION', message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') }, 422);
    }
    if (err instanceof ModelNotConfiguredError) {
      return c.json({ code: 'MODEL_NOT_CONFIGURED', message: err.message }, 503);
    }
    if (err instanceof ModelOutputError) {
      return c.json({ code: 'MODEL_OUTPUT', message: err.message }, 502);
    }
    if (err instanceof SyntaxError) {
      return c.json({ code: 'VALIDATION', message: 'invalid JSON' }, 422);
    }
    console.error(err);
    return c.json({ code: 'INTERNAL', message: 'internal error' }, 500);
  });

  registerInstallRoutes(app);
  registerAuthRoutes(app);
  registerMemberRoutes(app);
  registerCatalogRoutes(app);
  registerMemoryRoutes(app);
  registerAuditRoutes(app);
  registerSearchRoutes(app);
  registerPromptRecallRoutes(app);
  registerSettingsRoutes(app);
  registerModelRoutes(app);
  registerDraftRoutes(app);
  registerShareRoutes(app);
  registerCaptureRoutes(app);
  registerCiRoutes(app);
  registerApproveRoutes(app);
  registerEventRoutes(app);
  registerCuratorRoutes(app);
  registerSpotCheckRoutes(app);
  registerSocialRoutes(app);
  registerReadRoutes(app);
  registerStatsRoutes(app);
  registerSyncRoutes(app);
  registerTransferRoutes(app);
  wireMemoryNotifications(deps.db, deps.now);
  wireSpotChecks(deps.db, () => (deps.random ?? Math.random)());
  wireVectorIndex(deps.db, () => deps.embedder);
  wireMirror(deps.db);
  let mirrorScheduled = false;
  onMirrorQueued(deps.db, () => {
    if (!deps.mirrorDir || mirrorScheduled) return;
    mirrorScheduled = true;
    setTimeout(() => {
      mirrorScheduled = false;
      drainMirror(mirrorDepsOf(deps)).catch((err) => console.error('drain mirror failed', err));
    }, 0);
  });

  // AI 恢复后处理暂停期间排队的提交
  onAiResumed(deps.db, () => {
    drainQueue(deps).catch((err) => console.error('drain capture queue failed', err));
  });

  app.notFound((c) => c.json({ code: 'NOT_FOUND', message: 'not found' }, 404));
  return app;
}

/** 由应用依赖得到镜像依赖（main.ts 定时重试也用）。 */
export function mirrorDepsOf(deps: AppDeps) {
  return { db: deps.db, now: deps.now, dir: deps.mirrorDir ?? '', useHostGitConfig: deps.mirrorUseHostGit };
}
