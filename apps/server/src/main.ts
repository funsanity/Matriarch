import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createApp, mirrorDepsOf, type AppDeps } from './app';
import { loadServerConfig } from './config';
import { openDb } from './db/index';
import { seed } from './db/seed';
import { expireDue } from './memories/store';
import { dbModelRegistry } from './models/registry';
import { purgeExpiredDrafts } from './pipeline/generate';
import { tickBrief } from './curator/brief';
import { recomputeHealth } from './curator/health';
import { tickScheduler } from './curator/scheduler';
import { drainTriggers, onTriggerQueued, recoverRuns } from './curator/triggers';
import { drainMirror } from './mirror/service';
import { drainQueue, resumeQueue } from './pipeline/queue';
import { purgeOldReads } from './reads/retention';
import { builtinFakeEmbedder, localEmbedder } from './search/embed';
import { backfill } from './search/vectors';
import { getSettings } from './settings/store';
import { serveOptions } from './web';
import { createRealtime } from './ws';

const config = loadServerConfig(process.env);
mkdirSync(config.dataDir, { recursive: true });
const db = openDb(join(config.dataDir, 'matriarch.sqlite'));
seed(db);
// 上次进程留下的 running 复审：触发型重新排队，其他标为失败（服务重启中断）
recoverRuns(db);
const models = dbModelRegistry(db, { tmpBase: join(config.dataDir, 'tmp'), fakeDir: process.env.MATRIARCH_FAKE_MODELS });
const deps: AppDeps = { db, now: () => new Date(), publicUrl: config.publicUrl, models, embedder: null };
deps.mirrorDir = join(config.dataDir, 'mirrors');
deps.mirrorUseHostGit = process.env.MATRIARCH_MIRROR_HOST_GIT === '1';
const app = createApp(deps);
drainQueue(deps).catch((err) => console.error('drain capture queue failed', err));
// 混合检索：向量模型在后台加载（首次约十几秒），加载前与失败时检索为纯关键词
let backfilling = false;
const backfillAll = async () => {
  if (!deps.embedder || backfilling) return;
  backfilling = true;
  try {
    let n = 0;
    for (;;) {
      const k = await backfill(db, deps.embedder);
      if (k === 0) break;
      n += k;
    }
    if (n > 0) console.log(`[embed] 已补建 ${n} 条记忆向量`);
  } finally {
    backfilling = false;
  }
};
if (config.embed.enabled && config.embed.fake) {
  // 端到端测试（MATRIARCH_FAKE_MODELS + MATRIARCH_EMBED=fake）：内置同义词假向量器
  deps.embedder = builtinFakeEmbedder();
  console.log('[embed] 使用测试用假向量器（内置同义词表）');
} else if (config.embed.enabled) {
  localEmbedder({ modelDir: config.embed.modelDir, allowDownload: config.embed.allowDownload })
    .then((e) => {
      deps.embedder = e;
      return backfillAll();
    })
    .catch((err) => console.error('[embed] backfill failed', err));
}
const hourly = () => {
  expireDue(db);
  purgeOldReads(db, getSettings(db).readLogRetentionDays);
  purgeExpiredDrafts(db, new Date());
  recomputeHealth(db);
  tickScheduler(deps).catch((err) => console.error('scheduled review failed', err));
  drainTriggers(deps).catch((err) => console.error('drain review triggers failed', err));
  resumeQueue(deps).catch((err) => console.error('resume capture queue failed', err));
  tickBrief(deps).catch((err) => console.error('weekly brief failed', err));
  backfillAll().catch((err) => console.error('[embed] backfill failed', err));
  // 镜像：启动时与每小时处理未完成项、重试失败的推送
  drainMirror(mirrorDepsOf(deps)).catch((err) => console.error('drain mirror failed', err));
};
onTriggerQueued(db, () => setTimeout(() => drainTriggers(deps).catch((err) => console.error('drain review triggers failed', err)), 0));
hourly();
// 默认每小时；MATRIARCH_MAINTENANCE_INTERVAL_MS 可调（最小 1 秒），到点判断仍按设置里的时间
setInterval(hourly, config.maintenanceIntervalMs);
const server = Bun.serve({ port: config.port, ...serveOptions(app, undefined, createRealtime(deps)) });
console.log(`Matriarch server listening on http://localhost:${server.port}`);
