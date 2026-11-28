import OpenAI from 'openai';
import type { ModelAdapter, ModelRequest } from './types';

/** OpenAI 兼容接口（官方 openai SDK）；用 json_schema 响应格式。 */
export class OpenAiApiAdapter implements ModelAdapter {
  readonly label: string;
  private readonly client: OpenAI;
  constructor(private readonly config: { kind: 'openai-api'; apiKey: string; baseUrl?: string; model: string }) {
    this.label = `OpenAI 兼容接口（${config.model}）`;
    this.client = new OpenAI({ apiKey: config.apiKey, baseURL: config.baseUrl || undefined, maxRetries: 2 });
  }

  async complete(req: ModelRequest): Promise<string> {
    const res = await this.client.chat.completions.create(
      {
        model: this.config.model,
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: req.user },
        ],
        response_format: { type: 'json_schema', json_schema: { name: 'result', schema: req.schema } },
      },
      { timeout: req.timeoutMs },
    );
    return res.choices[0]?.message?.content ?? '';
  }
}
