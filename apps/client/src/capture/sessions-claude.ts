import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { capExcerpt, clip, isSystemText, type SessionRef } from './excerpt';

/** Claude Code 会话目录名：cwd 中非字母数字字符替换为 "-"（T1 记录）。 */
export function claudeProjectDirName(cwd: string): string {
  return resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

function root(): string {
  return process.env.MATRIARCH_CLAUDE_SESSIONS ?? join(homedir(), '.claude', 'projects');
}

function* records(path: string): Generator<any> {
  let text = '';
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      yield JSON.parse(line);
    } catch {
      // 跳过损坏行
    }
  }
}

function userText(rec: any): string | null {
  if (rec?.type !== 'user' || rec.isMeta) return null;
  const c = rec.message?.content;
  if (typeof c === 'string') return isSystemText(c) ? null : c;
  if (!Array.isArray(c)) return null;
  const texts = c.filter((x: any) => x?.type === 'text' && typeof x.text === 'string' && !isSystemText(x.text)).map((x: any) => x.text);
  return texts.length ? texts.join('\n') : null;
}

/** 只读列出该仓库的 Claude Code 会话。 */
export function listClaudeSessions(repoRoot: string): SessionRef[] {
  const dir = join(root(), claudeProjectDirName(repoRoot));
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => {
      const path = join(dir, f);
      let title = '';
      let turns = 0;
      let at = '';
      for (const rec of records(path)) {
        const t = userText(rec);
        if (t) {
          turns++;
          if (!title) title = t.replace(/\s+/g, ' ').slice(0, 60);
        }
        if (typeof rec?.timestamp === 'string' && rec.timestamp > at) at = rec.timestamp;
      }
      if (!at) at = statSync(path).mtime.toISOString();
      return { tool: 'claude' as const, id: basename(f, '.jsonl'), title, at, turns, path };
    });
}

/** 用户/助手文本与工具调用、工具输出；丢弃系统内容、思考、元信息。 */
export function readClaudeExcerpt(path: string): string {
  const parts: string[] = [];
  for (const rec of records(path)) {
    if (rec?.type === 'user') {
      const t = userText(rec);
      if (t) parts.push(`用户：${clip(t)}`);
      const c = rec.message?.content;
      if (!rec.isMeta && Array.isArray(c)) {
        for (const x of c) {
          if (x?.type !== 'tool_result') continue;
          const out = typeof x.content === 'string' ? x.content : Array.isArray(x.content) ? x.content.filter((y: any) => y?.type === 'text').map((y: any) => y.text).join('\n') : '';
          if (out && !isSystemText(out)) parts.push(`工具输出：${clip(out)}`);
        }
      }
    } else if (rec?.type === 'assistant' && Array.isArray(rec.message?.content)) {
      for (const x of rec.message.content) {
        if (x?.type === 'text' && typeof x.text === 'string') parts.push(`助手：${clip(x.text)}`);
        else if (x?.type === 'tool_use') {
          const input = x.input ?? {};
          const desc = typeof input.command === 'string' ? input.command : typeof input.file_path === 'string' ? input.file_path : JSON.stringify(input).slice(0, 300);
          parts.push(`调用 ${x.name}：${clip(desc, 1000)}`);
        }
      }
    }
  }
  return capExcerpt(parts);
}
