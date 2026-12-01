/** 运行服务端（`matriarch-server` 不带参数或 `serve [--config <server.json>] [--log <文件>]`）。 */
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { format } from 'node:util';
import { createApp, mirrorDepsOf, type AppDeps } from './app';
import { loadServerConfig, readServerJson, type ServerJson } from './config';
import { openDb } from './db/index';
import { seed } from './db/seed';
import { expireDue, purgeExpiredRecycled } from './memories/store';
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
import { localReranker, RerankerHolder, rerankModelName } from './search/rerank';
import { backfill } from './search/vectors';
import { formatChecks, runChecks } from './service/doctor';
import { getSettings } from './settings/store';
import { serveOptions } from './web';
import { createRealtime } from './ws';

export interface ServeOptions {
  /** server.json 路径（--config 或 MATRIARCH_CONFIG）；其中的值作为默认值，进程环境变量仍可覆盖。 */
  configFile?: string;
  /** 把控制台输出追加到该文件（Windows 计划任务没有输出重定向时用）。 */
  logFile?: string;
}

export function parseServeArgs(args: string[], env: Record<string, string | undefined> = process.env): ServeOptions {
  const opts: ServeOptions = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const [flag, inline] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    if (flag === '--config' || flag === '--log') {
      const v = inline ?? args[++i];
      if (!v) throw new Error(`${flag} 需要一个文件路径`);
      if (flag === '--config') opts.configFile = resolve(v);
      else opts.logFile = resolve(v);
    } else if (a !== 'serve') {
      throw new Error(`serve 不认识的参数：${a}`);
    }
  }
  if (!opts.configFile && env.MATRIARCH_CONFIG) opts.configFile = resolve(env.MATRIARCH_CONFIG);
  return opts;
}

function redirectConsole(file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const write = (args: unknown[]) => {
    try {
      appendFileSync(file, `${format(...args)}\n`);
    } catch {
      // 日志写不进去不影响服务
    }
  };
  console.log = (...a: unknown[]) => write(a);
  console.info = console.log;
  console.warn = (...a: unknown[]) => write(a);
  console.error = console.warn;
}

export async function serve(opts: ServeOptions = {}): Promise<void> {
  if (opts.logFile) redirectConsole(opts.logFile);
  const file: ServerJson = opts.configFile ? readServerJson(opts.configFile) : {};
  // server.json 的 env 作为默认值写入进程环境：服务端调用的 claude / codex / git 子进程需要安装时的 PATH
  for (const [k, v] of Object.entries(file.env ?? {})) if (process.env[k] === undefined) process.env[k] = v;
  const config = loadServerConfig(process.env, file);
  const firstRun = !existsSync(join(config.dataDir, 'matriarch.sqlite'));
  mkdirSync(config.dataDir, { recursive: true });
  if (firstRun) {
    // 首次启动（空数据目录）：记录与安装时相同的环境检查，不阻塞启动
    const devMode = /^bun(\.exe)?$/i.test(basename(process.execPath));
    runChecks(
      {
        os: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
        dataDir: config.dataDir,
        modelDir: config.embed.modelDir,
        pathEnv: process.env.PATH ?? '',
        binDir: dirname(process.execPath),
        devMode,
        skipModel: !config.embed.enabled || config.embed.fake,
      },
      { which: (c, p) => Bun.which(c, { PATH: p }), portFree: async () => true, matriarchOnPort: async () => false },
    )
      .then((r) => console.log(`[启动] 首次运行（数据目录为空）。\n${formatChecks(r)}`))
      .catch((err) => console.error('[启动] 环境检查失败', err));
  }
  const db = openDb(join(config.dataDir, 'matriarch.sqlite'));
  seed(db);
  // 上次进程留下的 running 复审：触发型重新排队，其他标为失败（服务重启中断）
  recoverRuns(db);
  const models = dbModelRegistry(db, { tmpBase: join(config.dataDir, 'tmp'), fakeDir: process.env.MATRIARCH_FAKE_MODELS });
  const deps: AppDeps = { db, now: () => new Date(), publicUrl: config.publicUrl, models, embedder: null };
  // 可选重排模型：后台开关 retrieval.rerank 开启后，首次检索时才懒加载（默认不加载、不联网）
  deps.reranker = new RerankerHolder(
    () => localReranker({ modelDir: config.embed.modelDir, allowDownload: config.embed.allowDownload }),
    join(config.embed.modelDir, rerankModelName()),
  );
  // 开关已开启（例如重启后）：立即在后台开始加载，状态显示 loading / loaded，而不是等到首次中 / 高档检索
  if (getSettings(db).retrieval.rerank) deps.reranker.poll(true);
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
    const recycled = purgeExpiredRecycled(db, getSettings(db).recycleRetentionDays);
    if (recycled > 0) console.log(`[回收站] 已彻底删除 ${recycled} 条超过保留期的记忆`);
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
  const timer = setInterval(hourly, config.maintenanceIntervalMs);
  const server = Bun.serve({ port: config.port, ...serveOptions(app, undefined, createRealtime(deps)) });
  console.log(`Matriarch server listening on http://localhost:${server.port}`);

  // pid 文件（<server.json 所在目录>/logs/server.pid）：status 与 Windows 的 stop 用
  const pidFile = opts.configFile ? join(dirname(opts.configFile), 'logs', 'server.pid') : null;
  if (pidFile) {
    try {
      mkdirSync(dirname(pidFile), { recursive: true });
      writeFileSync(pidFile, `${process.pid}\n`);
    } catch (err) {
      console.warn(`[启动] 无法写入 pid 文件 ${pidFile}：${(err as Error).message}`);
    }
  }

  // 服务管理器（launchd / systemd / 计划任务）用 SIGTERM 停止；正常退出码 0，避免被当成失败而重启
  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[停止] 收到 ${signal}，正在退出`);
    clearInterval(timer);
    process.exitCode = 0;
    try {
      server.stop(true);
      // 先释放 onnxruntime 原生会话，再让事件循环自然结束：Bun 下加载过 onnxruntime-node 后调用 process.exit() 会在析构时崩溃
      await deps.embedder?.dispose?.();
      deps.embedder = null;
      await deps.reranker?.dispose();
      db.close();
    } catch (err) {
      console.error('[停止] 清理时出错', err);
    }
    if (pidFile) rmSync(pidFile, { force: true });
    // 兜底：仍有未完成的任务（如进行中的模型调用）占着事件循环时，5 秒后强制退出（unref：不阻止自然退出）
    setTimeout(() => {
      console.warn('[停止] 仍有未完成的任务，强制退出');
      process.exit(0);
    }, 5_000).unref();
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}
