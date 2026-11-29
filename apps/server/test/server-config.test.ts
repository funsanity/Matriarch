import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadServerConfig, readServerJson, writeServerJson, type ServerJson } from '../src/config';

const tmpRoot = resolve(import.meta.dir, '../../../temp/test-server-config');
mkdirSync(tmpRoot, { recursive: true });

const sample: ServerJson = {
  port: 9100,
  publicUrl: 'http://10.0.0.5:9100',
  dataDir: '/srv/matriarch/data',
  autostart: true,
  label: 'io.matriarch.server',
  scope: 'user',
  env: { PATH: '/usr/local/bin:/usr/bin', MATRIARCH_EMBED_MODEL_DIR: '/srv/models' },
};

describe('loadServerConfig', () => {
  test('无配置文件：保持原有默认值', () => {
    const c = loadServerConfig({});
    expect(c.port).toBe(8741);
    expect(c.dataDir).toBe('./data');
    expect(c.publicUrl).toBe('http://localhost:8741');
    expect(c.embed.modelDir).toBe(join('./data', 'models'));
  });

  test('server.json 作为默认值', () => {
    const c = loadServerConfig({}, sample);
    expect(c.port).toBe(9100);
    expect(c.dataDir).toBe('/srv/matriarch/data');
    expect(c.publicUrl).toBe('http://10.0.0.5:9100');
    // env 字段里的变量同样作为默认值
    expect(c.embed.modelDir).toBe('/srv/models');
  });

  test('进程环境变量覆盖 server.json', () => {
    const c = loadServerConfig({ MATRIARCH_PORT: '9200', MATRIARCH_DATA: '/x', MATRIARCH_PUBLIC_URL: 'http://a', MATRIARCH_EMBED_MODEL_DIR: '/m' }, sample);
    expect(c.port).toBe(9200);
    expect(c.dataDir).toBe('/x');
    expect(c.publicUrl).toBe('http://a');
    expect(c.embed.modelDir).toBe('/m');
  });

  test('server.json 只有端口时 publicUrl 默认跟随端口', () => {
    const c = loadServerConfig({}, { port: 9300 });
    expect(c.publicUrl).toBe('http://localhost:9300');
  });
});

describe('readServerJson / writeServerJson', () => {
  test('读写往返', () => {
    const dir = mkdtempSync(join(tmpRoot, 'rw-'));
    const file = join(dir, 'server.json');
    writeServerJson(file, sample);
    expect(readServerJson(file)).toEqual(sample);
  });

  test('相对 dataDir 按配置文件所在目录解析', () => {
    const dir = mkdtempSync(join(tmpRoot, 'rel-'));
    const file = join(dir, 'server.json');
    writeFileSync(file, JSON.stringify({ port: 1, dataDir: 'data' }));
    expect(readServerJson(file).dataDir).toBe(join(dir, 'data'));
  });

  test('格式错误时给出中文错误', () => {
    const dir = mkdtempSync(join(tmpRoot, 'bad-'));
    const file = join(dir, 'server.json');
    writeFileSync(file, '{oops');
    expect(() => readServerJson(file)).toThrow(/server\.json/);
    writeFileSync(file, JSON.stringify({ port: 'abc' }));
    expect(() => readServerJson(file)).toThrow(/端口/);
  });
});
