import type { z } from 'zod';
import { ModelNotConfiguredError, ModelOutputError, type ModelAdapter, type ModelRequest } from './types';

/** 从文本中找出第一个配平的 JSON 对象（忽略字符串内的花括号）。 */
function extractObject(text: string): string | null {
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i]!;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        const candidate = text.slice(start, i + 1);
        try {
          JSON.parse(candidate);
          return candidate;
        } catch {
          break;
        }
      }
    }
  }
  return null;
}

/** 容错解析模型输出：去掉 ```json 围栏与前后说明文字，并用 zod 校验。 */
export function parseModelJson<S extends z.ZodTypeAny>(raw: string, schema: S): z.output<S> {
  const text = (raw ?? '').trim();
  if (!text) throw new ModelOutputError('模型输出为空', raw);
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1];
  const json = extractObject(fenced ?? text) ?? extractObject(text);
  if (!json) throw new ModelOutputError('模型输出不是 JSON', raw.slice(0, 2000));
  const parsed = schema.safeParse(JSON.parse(json));
  if (!parsed.success) {
    throw new ModelOutputError(`模型输出结构不符：${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`, raw.slice(0, 2000));
  }
  return parsed.data;
}

/** 调用模型并解析为结构化结果；输出不合格或调用失败时重试，最多 1 + retries 次。 */
export async function callJson<S extends z.ZodTypeAny>(adapter: ModelAdapter, req: ModelRequest, schema: S, retries = 2): Promise<z.output<S>> {
  let last: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return parseModelJson(await adapter.complete(req), schema);
    } catch (err) {
      if (err instanceof ModelNotConfiguredError) throw err;
      last = err;
    }
  }
  if (last instanceof ModelOutputError) throw last;
  throw new ModelOutputError(`模型调用失败：${last instanceof Error ? last.message : String(last)}`);
}
