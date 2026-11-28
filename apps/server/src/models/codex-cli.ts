import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { newId } from '../db';
import { cleanEnv, spawnRunner, type ModelAdapter, type ModelRequest, type Runner } from './types';

const APP_BINARY = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';

export function findCodexBinary(): string {
  return Bun.which('codex') ?? (existsSync(APP_BINARY) ? APP_BINARY : 'codex');
}

/**
 * 通过本机已登录的 Codex 命令行调用模型。
 * 用 ephemeral + 只读沙箱 + 空目录；Codex 仍会读取用户级 AGENTS.md 等，因此标注"上下文可能不干净"。
 */
export class CodexCliAdapter implements ModelAdapter {
  readonly label: string;
  constructor(
    private readonly config: { kind: 'codex-cli'; model?: string; binary?: string },
    private readonly tmpBase: string,
    private readonly run: Runner = spawnRunner,
  ) {
    this.label = `Codex 命令行${config.model ? `（${config.model}）` : ''}（上下文可能不干净）`;
  }

  async complete(req: ModelRequest): Promise<string> {
    const dir = join(this.tmpBase, newId());
    const cwd = join(dir, 'work');
    mkdirSync(cwd, { recursive: true });
    const schemaFile = join(dir, 'schema.json');
    const outFile = join(dir, 'out.txt');
    writeFileSync(schemaFile, JSON.stringify(req.schema));
    const cmd = [
      this.config.binary ?? findCodexBinary(),
      'exec',
      '--ephemeral',
      '--skip-git-repo-check',
      '-C', cwd,
      '-s', 'read-only',
      '-c', 'project_doc_max_bytes=0',
      '--output-schema', schemaFile,
      '-o', outFile,
    ];
    if (this.config.model) cmd.push('-m', this.config.model);
    cmd.push('-');
    try {
      const res = await this.run(cmd, { cwd, env: cleanEnv(), stdin: `${req.system}\n\n---\n\n${req.user}`, timeoutMs: req.timeoutMs });
      if (res.code !== 0) throw new Error(`codex 退出码 ${res.code}：${res.stderr.slice(-500)}`);
      if (!existsSync(outFile)) throw new Error('codex 未写出结果文件');
      return readFileSync(outFile, 'utf8');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
