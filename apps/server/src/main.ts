import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from './app';
import { loadServerConfig } from './config';
import { openDb } from './db/index';
import { seed } from './db/seed';
import { expireDue } from './memories/store';
import { dbModelRegistry } from './models/registry';
import { drainQueue } from './pipeline/queue';
import { purgeOldReads } from './reads/retention';
import { getSettings } from './settings/store';
import { serveOptions } from './web';

const config = loadServerConfig(process.env);
mkdirSync(config.dataDir, { recursive: true });
const db = openDb(join(config.dataDir, 'matriarch.sqlite'));
seed(db);
const models = dbModelRegistry(db, { tmpBase: join(config.dataDir, 'tmp'), fakeDir: process.env.MATRIARCH_FAKE_MODELS });
const deps = { db, now: () => new Date(), publicUrl: config.publicUrl, models };
const app = createApp(deps);
drainQueue(deps).catch((err) => console.error('drain capture queue failed', err));
const hourly = () => {
  expireDue(db);
  purgeOldReads(db, getSettings(db).readLogRetentionDays);
};
hourly();
setInterval(hourly, 3600_000);
const server = Bun.serve({ port: config.port, ...serveOptions(app) });
console.log(`Matriarch server listening on http://localhost:${server.port}`);
