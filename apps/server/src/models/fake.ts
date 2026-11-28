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

/** 从 `<dir>/<name>.json` 读取脚本：第一个 match 正则命中 user 的条目胜出，无 match 的条目为默认。 */
export function fakeFromScript(dir: string, name: string): ModelAdapter {
  const file = join(dir, `${name}.json`);
  return {
    label: `测试模型（脚本 ${name}）`,
    async complete(req) {
      const entries = JSON.parse(readFileSync(file, 'utf8')) as ScriptEntry[];
      const hit = entries.find((e) => e.match !== undefined && new RegExp(e.match).test(req.user)) ?? entries.find((e) => e.match === undefined);
      if (!hit) throw new Error(`脚本 ${name} 没有匹配的响应`);
      return typeof hit.response === 'string' ? hit.response : JSON.stringify(hit.response);
    },
  };
}
