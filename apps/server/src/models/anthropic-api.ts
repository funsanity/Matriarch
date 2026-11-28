import Anthropic from '@anthropic-ai/sdk';
import { ModelOutputError, type ModelAdapter, type ModelRequest } from './types';

export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';

/** 官方 Anthropic SDK；结构化输出 + 默认开启服务端回退（可配置关闭）。 */
export class AnthropicApiAdapter implements ModelAdapter {
  readonly label: string;
  private readonly client: Anthropic;
  private readonly model: string;
  constructor(private readonly config: { kind: 'anthropic-api'; apiKey: string; baseUrl?: string; model?: string; fallbacks?: boolean }) {
    this.model = config.model || DEFAULT_ANTHROPIC_MODEL;
    this.label = `Anthropic API（${this.model}）`;
    this.client = new Anthropic({ apiKey: config.apiKey, baseURL: config.baseUrl || undefined, maxRetries: 2 });
  }

  async complete(req: ModelRequest): Promise<string> {
    const useFallbacks = this.config.fallbacks !== false;
    const stream = this.client.beta.messages.stream(
      {
        model: this.model,
        max_tokens: 16000,
        system: req.system,
        messages: [{ role: 'user', content: req.user }],
        output_config: { format: { type: 'json_schema', schema: req.schema } },
        ...(useFallbacks ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      },
      { timeout: req.timeoutMs },
    );
    const msg = await stream.finalMessage();
    if (msg.stop_reason === 'refusal') throw new ModelOutputError('模型拒绝回答');
    if (msg.stop_reason === 'max_tokens') throw new ModelOutputError('模型输出被截断');
    return msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
  }
}
