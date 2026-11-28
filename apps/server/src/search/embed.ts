/** 本地文本向量（混合检索的语义一侧）。模型只在本机运行，检索文本不出服务器。 */
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface Embedder {
  /** 写入 memory_vectors.model；模型或参数变化时旧向量按此字段失效重建。 */
  model: string;
  dim: number;
  /** 向量侧候选的最低余弦相似度（低于此值视为不相关，不参与融合）。 */
  minSimilarity?: number;
  embed(texts: string[], kind: 'query' | 'passage'): Promise<Float32Array[]>;
  /** 释放原生会话；进程用 process.exit 退出前调用，否则 onnxruntime-node 在 Bun 下退出时会崩溃。 */
  dispose?(): Promise<void>;
}

export const DEFAULT_EMBED_MODEL = 'Xenova/bge-small-zh-v1.5';
/** bge 中文模型建议的查询前缀（文档侧不加）。 */
const BGE_ZH_QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：';
const BATCH = 16;

export function l2normalize(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n);
  if (n > 0) for (let i = 0; i < v.length; i++) v[i] = v[i]! / n;
  return v;
}

/** 测试用：同一组同义词映射到同一维，命中的维度置 1 后归一化；不加载任何模型。 */
export function fakeEmbedder(synonyms: string[][], opts: { model?: string } = {}): Embedder {
  return {
    model: opts.model ?? 'fake',
    dim: synonyms.length,
    minSimilarity: 1e-6,
    async embed(texts) {
      return texts.map((t) => {
        const lower = t.toLowerCase();
        return l2normalize(Float32Array.from(synonyms, (group) => (group.some((w) => lower.includes(w.toLowerCase())) ? 1 : 0)));
      });
    },
  };
}

/** 内置同义词表（只给 MATRIARCH_EMBED=fake 的端到端测试用；每组是同一语义的不同中英文说法）。 */
export const FAKE_SYNONYMS: string[][] = [
  ['限流', '太频繁', '频率限制', '请求过多', 'rate limit', '429'],
  ['缓存', '旧数据', '没刷新', 'stale', 'cache'],
  ['超时', '卡住不动', '没响应', 'timeout'],
  ['崩溃', '闪退', '挂掉', 'crash'],
  ['内存泄漏', '内存一直涨', 'oom', 'memory leak'],
  ['舍入', '进位误差', '精度丢失', 'rounding'],
  ['乱码', '编码错误', 'bom', 'encoding'],
];

/** 端到端测试用的假向量器：内置同义词表，不加载任何模型。 */
export function builtinFakeEmbedder(): Embedder {
  return fakeEmbedder(FAKE_SYNONYMS, { model: 'fake-builtin' });
}

export interface LocalEmbedderOptions {
  /** 模型目录：<modelDir>/<model>/{config.json, tokenizer.json, onnx/model_quantized.onnx}。 */
  modelDir: string;
  model?: string;
  /** 允许从 Hugging Face（或 HF_ENDPOINT 镜像）下载缺失的模型文件到 modelDir；默认不联网。 */
  allowDownload?: boolean;
  log?: (msg: string) => void;
}

function modelFilesPresent(modelDir: string, model: string): boolean {
  const base = join(modelDir, model);
  return ['config.json', 'tokenizer.json', 'tokenizer_config.json', join('onnx', 'model_quantized.onnx')].every((f) => existsSync(join(base, f)));
}

/** onnxruntime 原生库的文件名（各平台 onnxruntime_binding.node 依赖的那一个）。 */
function isOrtLibrary(name: string): boolean {
  if (process.platform === 'darwin') return /^libonnxruntime\.\d[\d.]*\.dylib$/.test(name);
  if (process.platform === 'win32') return name === 'onnxruntime.dll';
  return name === 'libonnxruntime.so.1';
}

/**
 * 单文件可执行程序里，Bun 会把内嵌的 onnxruntime_binding.node 解到临时目录再加载，而它依赖的 onnxruntime 动态库
 * （@rpath / $ORIGIN）不在那里。构建时把动态库放到可执行文件旁的 onnxruntime/ 目录，这里先按绝对路径加载它，
 * 之后绑定按安装名解析到已加载的库。开发模式（bun main.ts）下该目录不存在，什么也不做。
 */
export async function preloadOnnxRuntime(dir = join(dirname(process.execPath), 'onnxruntime')): Promise<string | null> {
  if (!existsSync(dir)) return null;
  const lib = readdirSync(dir).find(isOrtLibrary);
  if (!lib) return null;
  const { dlopen, FFIType } = await import('bun:ffi');
  // Windows：onnxruntime.dll 依赖同目录的 DirectML.dll，而按绝对路径加载时 Windows 不在该目录里找依赖；先把它载入进程（尽力而为）
  if (process.platform === 'win32' && existsSync(join(dir, 'DirectML.dll'))) {
    try {
      dlopen(join(dir, 'DirectML.dll'), { DMLCreateDevice: { args: [], returns: FFIType.i32 } });
    } catch {
      // 失败则交给系统搜索路径；仍失败时向量模型加载失败、退回纯关键词检索
    }
  }
  // 只为让库常驻进程；声明一个 C API 入口符号（Bun 要求至少一个），不调用
  dlopen(join(dir, lib), { OrtGetApiBase: { args: [], returns: FFIType.ptr } });
  return join(dir, lib);
}

/** 加载本地 ONNX 向量模型（q8、CLS 池化、归一化）。任何失败都返回 null 并记日志——调用方退回纯关键词检索。 */
export async function localEmbedder(opts: LocalEmbedderOptions): Promise<Embedder | null> {
  const model = opts.model ?? DEFAULT_EMBED_MODEL;
  const log = opts.log ?? ((msg: string) => console.warn(msg));
  if (!opts.allowDownload && !modelFilesPresent(opts.modelDir, model)) {
    log(`[embed] 未找到向量模型 ${join(opts.modelDir, model)}，检索使用纯关键词（把模型文件放到该目录，或设 MATRIARCH_EMBED_DOWNLOAD=1 允许下载）`);
    return null;
  }
  try {
    const t0 = Date.now();
    await preloadOnnxRuntime();
    const { env, pipeline } = await import('@huggingface/transformers');
    env.localModelPath = opts.modelDir;
    env.cacheDir = opts.modelDir;
    env.allowLocalModels = true;
    env.allowRemoteModels = !!opts.allowDownload;
    if (opts.allowDownload && process.env.HF_ENDPOINT) env.remoteHost = process.env.HF_ENDPOINT;
    const extractor = await pipeline('feature-extraction', model, { dtype: 'q8' });
    const prefix = /bge-.*zh/i.test(model) ? BGE_ZH_QUERY_PREFIX : '';
    const run = async (texts: string[]): Promise<Float32Array[]> => {
      const out = await extractor(texts, { pooling: 'cls', normalize: true });
      const [n, dim] = out.dims as [number, number];
      const data = out.data as Float32Array;
      return Array.from({ length: n }, (_, i) => Float32Array.from(data.subarray(i * dim, (i + 1) * dim)));
    };
    const probe = await run(['探测']);
    const dim = probe[0]!.length;
    log(`[embed] 已加载向量模型 ${model}（${dim} 维，${Date.now() - t0} ms）`);
    return {
      model: `${model}@q8`,
      dim,
      // 实测（bge-small-zh q8）：无关查询最高约 0.49，同义改写多在 0.51–0.66
      minSimilarity: 0.5,
      dispose: () => extractor.dispose(),
      async embed(texts, kind) {
        const input = kind === 'query' ? texts.map((t) => prefix + t) : texts;
        const out: Float32Array[] = [];
        for (let i = 0; i < input.length; i += BATCH) out.push(...(await run(input.slice(i, i + BATCH))));
        return out;
      },
    };
  } catch (err) {
    log(`[embed] 向量模型加载失败，检索使用纯关键词：${(err as Error)?.message ?? err}`);
    return null;
  }
}
