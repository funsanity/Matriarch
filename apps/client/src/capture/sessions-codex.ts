import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { capExcerpt, clip, isSystemText, type SessionRef } from './excerpt';

function root(): string {
  return process.env.MATRIARCH_CODEX_SESSIONS ?? join(homedir(), '.codex', 'sessions');
}

function walk(dir: string, depth = 0): string[] {
  if (depth > 4 || !existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, depth + 1));
    else if (e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

function firstLine(path: string): any {
  try {
    const fd = readFileSync(path, 'utf8');
    const nl = fd.indexOf('\n');
    return JSON.parse(nl === -1 ? fd : fd.slice(0, nl));
  } catch {
    return null;
  }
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

function messageText(p: any): string {
  return Array.isArray(p?.content) ? p.content.filter((c: any) => typeof c?.text === 'string').map((c: any) => c.text).join('\n') : '';
}

/** 只读列出 cwd 为该仓库的 Codex 会话（session_meta.cwd）。 */
export function listCodexSessions(repoRoot: string): SessionRef[] {
  const want = resolve(repoRoot);
  const out: SessionRef[] = [];
  for (const path of walk(root())) {
    const meta = firstLine(path);
    if (meta?.type !== 'session_meta' || resolve(String(meta.payload?.cwd ?? '')) !== want) continue;
    let title = '';
    let turns = 0;
    for (const rec of records(path)) {
      const p = rec?.payload;
      if (rec?.type === 'response_item' && p?.type === 'message' && p.role === 'user') {
        const t = messageText(p);
        if (t && !isSystemText(t)) {
          turns++;
          if (!title) title = t.replace(/\s+/g, ' ').slice(0, 60);
        }
      }
    }
    out.push({ tool: 'codex', id: String(meta.payload?.id ?? path), title, at: meta.timestamp ?? statSync(path).mtime.toISOString(), turns, path });
  }
  return out;
}

export function readCodexExcerpt(path: string): string {
  const parts: string[] = [];
  for (const rec of records(path)) {
    if (rec?.type !== 'response_item') continue;
    const p = rec.payload ?? {};
    if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
      const t = messageText(p);
      if (t && !isSystemText(t)) parts.push(`${p.role === 'user' ? '用户' : '助手'}：${clip(t)}`);
    } else if (p.type === 'agent_message') {
      const t = typeof p.content === 'string' ? p.content : messageText(p);
      if (t) parts.push(`助手：${clip(t)}`);
    } else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
      parts.push(`调用 ${p.name}：${clip(String(p.arguments ?? p.input ?? ''), 1000)}`);
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      const o = typeof p.output === 'string' ? p.output : JSON.stringify(p.output ?? '');
      if (o) parts.push(`工具输出：${clip(o)}`);
    }
  }
  return capExcerpt(parts);
}
