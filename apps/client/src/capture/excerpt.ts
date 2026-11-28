/** 客户端上传前的会话摘录上限（服务端还会再截到 40 000 字符）。 */
export const EXCERPT_MAX_BYTES = 2 * 1024 * 1024;
const PART_MAX = 8000;

export interface SessionRef {
  tool: 'claude' | 'codex';
  id: string;
  title: string;
  at: string;
  turns: number;
  path: string;
}

export function clip(text: string, max = PART_MAX): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 保留结尾（最近的内容最有价值），按字节截到上限。 */
export function capExcerpt(parts: string[], max = EXCERPT_MAX_BYTES): string {
  const out: string[] = [];
  let bytes = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    const b = Buffer.byteLength(parts[i]!) + 2;
    if (bytes + b > max) break;
    out.push(parts[i]!);
    bytes += b;
  }
  return out.reverse().join('\n\n');
}

/** 看起来是系统/命令注入的用户文本（<system-reminder>、<command-name> 等）。 */
export function isSystemText(text: string): boolean {
  const t = text.trimStart();
  return /^<(system-reminder|command-name|command-message|command-args|local-command-stdout|local-command-stderr|environment_context|user_instructions|permissions instructions|developer)/i.test(t) || t.startsWith('# AGENTS.md');
}
