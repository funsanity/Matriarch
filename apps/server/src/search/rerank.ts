/** 可选的本地重排模型（交叉编码器），由后台独立开关 retrieval.rerank 控制；只在本机运行，检索文本不出服务器。 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { preloadOnnxRuntime } from './embed';
import { FAVORITE_FACTOR, type SearchHit } from './search';

export interface Reranker {
  model: string;
  /** 每个 passage 相对 query 的相关分（越大越相关，约定 0–1）。 */
  score(query: string, passages: string[]): Promise<number[]>;
  dispose?(): Promise<void>;
}

export const DEFAULT_RERANK_MODEL = 'Xenova/bge-reranker-base';
const RERANK_TOP = 20;
const BATCH = 8;
const MAX_LENGTH = 512;

/** 测试用：按 (查询, 段落) 打分，不加载任何模型。 */
export function fakeReranker(fn: (q: string, p: string) => number): Reranker {
  return { model: 'fake-rerank', async score(q, ps) { return ps.map((p) => fn(q, p)); } };
}

export interface LocalRerankerOptions {
  /** 与向量模型共用模型目录：<modelDir>/<model>/{config.json, tokenizer.json, tokenizer_config.json, onnx/model_quantized.onnx}。 */
  modelDir: string;
  model?: string;
  allowDownload?: boolean;
  log?: (msg: string) => void;
}

export function rerankModelName(model?: string): string {
  return model ?? process.env.MATRIARCH_RERANK_MODEL ?? DEFAULT_RERANK_MODEL;
}

function filesPresent(modelDir: string, model: string): boolean {
  const base = join(modelDir, model);
  return ['config.json', 'tokenizer.json', 'tokenizer_config.json', join('onnx', 'model_quantized.onnx')].every((f) => existsSync(join(base, f)));
}

/** 加载本地 ONNX 重排模型（q8，序列分类，logits 取 sigmoid）。任何失败返回 null 并记日志——检索退回原排序。 */
export async function localReranker(opts: LocalRerankerOptions): Promise<Reranker | null> {
  const model = rerankModelName(opts.model);
  const log = opts.log ?? ((msg: string) => console.warn(msg));
  if (!opts.allowDownload && !filesPresent(opts.modelDir, model)) {
    log(`[rerank] 未找到重排模型 ${join(opts.modelDir, model)}，检索保持原排序（把模型文件放到该目录，或设 MATRIARCH_EMBED_DOWNLOAD=1 允许下载）`);
    return null;
  }
  try {
    const t0 = Date.now();
    await preloadOnnxRuntime();
    const { env, AutoTokenizer, AutoModelForSequenceClassification } = await import('@huggingface/transformers');
    env.localModelPath = opts.modelDir;
    env.cacheDir = opts.modelDir;
    env.allowLocalModels = true;
    env.allowRemoteModels = !!opts.allowDownload;
    if (opts.allowDownload && process.env.HF_ENDPOINT) env.remoteHost = process.env.HF_ENDPOINT;
    const tokenizer = await AutoTokenizer.from_pretrained(model);
    const net = await AutoModelForSequenceClassification.from_pretrained(model, { dtype: 'q8' });
    const run = async (query: string, passages: string[]): Promise<number[]> => {
      const inputs = tokenizer(passages.map(() => query), { text_pair: passages, padding: true, truncation: true, max_length: MAX_LENGTH });
      const { logits } = await net(inputs);
      return Array.from(logits.data as Float32Array).slice(0, passages.length).map((x) => 1 / (1 + Math.exp(-x)));
    };
    await run('探测', ['探测']);
    log(`[rerank] 已加载重排模型 ${model}（${Date.now() - t0} ms）`);
    return {
      model: `${model}@q8`,
      dispose: () => (net as any).dispose?.() ?? Promise.resolve(),
      async score(query, passages) {
        const out: number[] = [];
        for (let i = 0; i < passages.length; i += BATCH) out.push(...(await run(query, passages.slice(i, i + BATCH))));
        return out;
      },
    };
  } catch (err) {
    log(`[rerank] 重排模型加载失败，检索保持原排序：${(err as Error)?.message ?? err}`);
    return null;
  }
}

export type RerankStatus = 'off' | 'loading' | 'loaded' | 'missing';

/**
 * 懒加载重排模型：开关关闭不加载；只加载一次；失败记为 missing，直到开关关了再开（或进程重启）才重试。
 * 请求路径用 poll()（不等待加载，加载在后台进行）；get() 会等待加载完成（测试与需要结果的调用方用）。
 */
export class RerankerHolder {
  private state: RerankStatus = 'off';
  private enabled = false;
  private reranker: Reranker | null = null;
  private pending: Promise<Reranker | null> | null = null;
  private generation = 0;

  constructor(private load: () => Promise<Reranker | null>, readonly modelPath = '') {}

  /** 开关关闭时恒为 'off'；开启后为 loading / loaded / missing。 */
  status(): RerankStatus {
    return this.enabled ? this.state : 'off';
  }

  /** 同步开关状态（设置页修改 retrieval.rerank 时调用）：关闭会清掉 missing，之后再开启会重试一次。 */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled && this.state === 'missing') this.state = 'off';
  }

  private start(): Promise<Reranker | null> {
    if (!this.pending) {
      this.state = 'loading';
      const gen = this.generation;
      this.pending = this.load()
        .catch(() => null)
        .then(async (r) => {
          if (gen !== this.generation) {
            // 过期的加载结果：释放失败也不能变成未处理的 rejection
            try {
              await r?.dispose?.();
            } catch {
              /* 忽略 */
            }
            return null;
          }
          this.reranker = r;
          this.state = r ? 'loaded' : 'missing';
          this.pending = null;
          return r;
        });
    }
    return this.pending;
  }

  /** 不阻塞：已加载则返回模型；否则（必要时）在后台开始加载并返回 null，本次检索保持原排序。 */
  poll(enabled: boolean): Reranker | null {
    this.setEnabled(enabled);
    if (!enabled || this.reranker) return enabled ? this.reranker : null;
    if (this.state === 'missing') return null;
    void this.start();
    return null;
  }

  async get(enabled: boolean): Promise<Reranker | null> {
    this.setEnabled(enabled);
    if (!enabled) return null;
    if (this.reranker) return this.reranker;
    if (this.state === 'missing') return null;
    return this.start();
  }

  async dispose(): Promise<void> {
    this.generation++;
    const r = this.reranker;
    this.reranker = null;
    this.pending = null;
    this.state = 'off';
    await r?.dispose?.();
  }
}

/**
 * 只对前 20 条重排：输入 (查询, title + '\n' + summary)，新分 = 重排分 × (1 + quality) × 收藏系数（仅推送中）× 层次系数。
 * factor 由调用方提供层次系数（RecallEntry 不含 threadId，需按记忆查 layerFactor）；缺省为 1。
 * 超时或出错返回原 hits（同一引用）。第 20 条之后的保持原顺序排在重排结果后面。
 */
export async function rerankHits(hits: SearchHit[], query: string, r: Reranker, deadlineMs: number, factor?: (hit: SearchHit) => number): Promise<SearchHit[]> {
  if (hits.length === 0) return hits;
  const head = hits.slice(0, RERANK_TOP);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const scores = await Promise.race([
      r.score(query, head.map((h) => `${h.entry.title}\n${h.entry.summary}`)),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), deadlineMs); }),
    ]);
    if (!scores || scores.length !== head.length) return hits;
    const rescored = head.map((h, i) => ({ ...h, score: scores[i]! * (1 + h.entry.quality) * (h.pushing ? FAVORITE_FACTOR : 1) * (factor?.(h) ?? 1) }));
    rescored.sort((a, b) => b.score - a.score);
    return [...rescored, ...hits.slice(RERANK_TOP)];
  } catch {
    return hits;
  } finally {
    clearTimeout(timer);
  }
}
