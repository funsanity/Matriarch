import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { newId } from '../db';
import { cleanEnv, spawnRunner, type ModelAdapter, type ModelRequest, type Runner } from './types';

/**
 * 通过本机已登录的 Claude Code 命令行调用模型。
 * 干净上下文：空目录、不加载任何设置来源与 MCP、不给工具、不持久化会话、关闭自动记忆。
 */
export class ClaudeCliAdapter implements ModelAdapter {
  readonly label: string;
  constructor(
    private readonly config: { kind: 'claude-cli'; model?: string; binary?: string },
    private readonly tmpBase: string,
    private readonly run: Runner = spawnRunner,
  ) {
    this.label = `Claude Code 命令行${config.model ? `（${config.model}）` : ''}`;
  }

  async complete(req: ModelRequest): Promise<string> {
    const cwd = join(this.tmpBase, newId());
    mkdirSync(cwd, { recursive: true });
    const cmd = [
      this.config.binary ?? 'claude',
      '-p',
      '--output-format', 'json',
      '--no-session-persistence',
      '--tools', '',
      '--setting-sources', '',
      '--strict-mcp-config',
      '--system-prompt', `${req.system}\n\n只输出一个 JSON 对象，符合以下 JSON Schema：\n${JSON.stringify(req.schema)}`,
    ];
    if (this.config.model) cmd.push('--model', this.config.model);
    try {
      const res = await this.run(cmd, { cwd, env: cleanEnv({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }), stdin: req.user, timeoutMs: req.timeoutMs });
      if (res.code !== 0) throw new Error(`claude 退出码 ${res.code}：${res.stderr.slice(0, 500) || res.stdout.slice(0, 500)}`);
      let out: any;
      try {
        out = JSON.parse(res.stdout);
      } catch {
        return res.stdout;
      }
      if (out?.is_error) throw new Error(`claude 报错：${String(out.result ?? '').slice(0, 500)}`);
      return String(out?.result ?? '');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
}
