import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from './app';
import { loadServerConfig } from './config';
import { openDb } from './db/index';
import { seed } from './db/seed';
import { expireDue } from './memories/store';

const config = loadServerConfig(process.env);
mkdirSync(config.dataDir, { recursive: true });
const db = openDb(join(config.dataDir, 'matriarch.sqlite'));
seed(db);
const app = createApp({ db, now: () => new Date(), publicUrl: config.publicUrl });
expireDue(db);
setInterval(() => expireDue(db), 3600_000);
const server = Bun.serve({ port: config.port, fetch: app.fetch });
console.log(`Matriarch server listening on http://localhost:${server.port}`);
