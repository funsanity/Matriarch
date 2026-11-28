import type { Database } from 'bun:sqlite';
import { resolve } from 'node:path';
import { AnthropicApiAdapter } from './anthropic-api';
import { ClaudeCliAdapter } from './claude-cli';
import { CodexCliAdapter } from './codex-cli';
import { fakeFromScript } from './fake';
import { OpenAiApiAdapter } from './openai-api';
import { ModelNotConfiguredError, type ModelAdapter, type ModelConfig, type ModelRegistry, type ModelRole } from './types';

export const DEFAULT_FAKE_DIR = resolve(import.meta.dir, '../../test/fixtures/models');

export function getModelConfig(db: Database, role: ModelRole): ModelConfig | null {
  const row = db.query('select config from model_configs where role = ?').get(role) as { config: string } | null;
  return row ? (JSON.parse(row.config) as ModelConfig) : null;
}

export function setModelConfig(db: Database, role: ModelRole, config: ModelConfig | null): void {
  if (config === null) db.run('delete from model_configs where role = ?', [role]);
  else db.run('insert into model_configs(role, config) values (?, ?) on conflict(role) do update set config = excluded.config', [role, JSON.stringify(config)]);
}

export function buildAdapter(config: ModelConfig, opts: { tmpBase: string; fakeDir?: string }): ModelAdapter {
  switch (config.kind) {
    case 'anthropic-api':
      return new AnthropicApiAdapter(config);
    case 'openai-api':
      return new OpenAiApiAdapter(config);
    case 'claude-cli':
      return new ClaudeCliAdapter(config, opts.tmpBase);
    case 'codex-cli':
      return new CodexCliAdapter(config, opts.tmpBase);
    case 'fake':
      return fakeFromScript(opts.fakeDir ?? DEFAULT_FAKE_DIR, config.script);
  }
}

/** 每次 get 都读库，后台改配置后立即生效。 */
export function dbModelRegistry(db: Database, opts: { tmpBase: string; fakeDir?: string }): ModelRegistry {
  return {
    has: (role) => getModelConfig(db, role) !== null,
    get(role) {
      const config = getModelConfig(db, role);
      if (!config) {
        return { label: '未配置', complete: () => Promise.reject(new ModelNotConfiguredError(role)) };
      }
      return buildAdapter(config, opts);
    },
  };
}
