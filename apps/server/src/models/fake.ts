import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelAdapter, ModelRequest } from './types';

type Response = string | ((req: ModelRequest) => string);

/** 按顺序返回预设响应（最后一个重复使用）；记录收到的请求。 */
export class FakeAdapter implements ModelAdapter {
  readonly label = '测试模型（fake）';
  readonly requests: ModelRequest[] = [];
  private i = 0;
  constructor(private readonly responses: Response[]) {}

  async complete(req: ModelRequest): Promise<string> {
    this.requests.push(req);
    const r = this.responses[Math.min(this.i++, this.responses.length - 1)];
    if (r === undefined) throw new Error('FakeAdapter 没有预设响应');
    return typeof r === 'function' ? r(req) : r;
  }
}

interface ScriptEntry {
  match?: string;
  response: unknown;
}

/** 提示里 "### <标签> <id>" 后紧跟的 JSON 块（记忆描述）：标题 → id。 */
function idsByTitle(user: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of user.matchAll(/^### \S+ (\S+)\n(\{[\s\S]*?\n\})$/gm)) {
    try {
      const title = (JSON.parse(m[2]!) as { title?: unknown }).title;
      if (typeof title === 'string' && !out.has(title)) out.set(title, m[1]!);
    } catch {
      // 不是记忆描述
    }
  }
  return out;
}

/** 响应里的 `{{id:<标题>}}` 换成提示中该标题记忆的 id（记忆 id 是随机的，脚本只能按标题引用）；找不到时原样保留。 */
function fillIds(response: string, user: string): string {
  if (!response.includes('{{id:')) return response;
  const ids = idsByTitle(user);
  return response.replace(/\{\{id:([^}]+)\}\}/g, (all, title: string) => ids.get(title) ?? all);
}

/** 从 `<dir>/<name>.json` 读取脚本：第一个 match 正则命中 user 的条目胜出，无 match 的条目为默认。 */
export function fakeFromScript(dir: string, name: string): ModelAdapter {
  const file = join(dir, `${name}.json`);
  return {
    label: `测试模型（脚本 ${name}）`,
    async complete(req) {
      const entries = JSON.parse(readFileSync(file, 'utf8')) as ScriptEntry[];
      const hit = entries.find((e) => e.match !== undefined && new RegExp(e.match).test(req.user)) ?? entries.find((e) => e.match === undefined);
      if (!hit) throw new Error(`脚本 ${name} 没有匹配的响应`);
      return fillIds(typeof hit.response === 'string' ? hit.response : JSON.stringify(hit.response), req.user);
    },
  };
}
