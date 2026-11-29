/**
 * 下载混合检索用的本地向量模型（只取运行需要的 4 个文件）。先试 huggingface.co，失败时改用 hf-mirror.com（国内常用）。
 * 不加载 onnxruntime，只做 HTTP 下载；服务端启动时按 <modelDir>/<model>/ 读取。
 */
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_EMBED_MODEL } from '../search/embed';

export const MODEL_FILES = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx'];
export const HF_ENDPOINTS = ['https://huggingface.co', 'https://hf-mirror.com'];

export function modelPresent(modelDir: string, model = DEFAULT_EMBED_MODEL): boolean {
  return MODEL_FILES.every((f) => {
    try {
      return statSync(join(modelDir, model, f)).size > 0;
    } catch {
      return false;
    }
  });
}

/** 下载地址的尝试顺序：--hf-mirror 指定时只用它；否则 HF_ENDPOINT（如有）→ huggingface.co → hf-mirror.com。 */
export function modelEndpoints(opts: { mirror?: string; env: Record<string, string | undefined> }): string[] {
  const trim = (u: string) => u.replace(/\/+$/, '');
  if (opts.mirror) return [trim(opts.mirror)];
  const list = [opts.env.HF_ENDPOINT, ...HF_ENDPOINTS].filter((u): u is string => !!u).map(trim);
  return [...new Set(list)];
}

export interface DownloadOptions {
  modelDir: string;
  model?: string;
  endpoints: string[];
  log?: (line: string) => void;
  /** 连接或读取停顿超过该时长（毫秒）视为失败，默认 30 秒。 */
  stallMs?: number;
}

export interface DownloadResult {
  ok: boolean;
  endpoint?: string;
  error?: string;
}

function mb(n: number): string {
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

async function fetchFile(url: string, dest: string, stallMs: number, log: (l: string) => void): Promise<void> {
  const ctrl = new AbortController();
  let timer = setTimeout(() => ctrl.abort(), stallMs);
  const bump = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ctrl.abort(), stallMs);
  };
  const part = `${dest}.part`;
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow' });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length') ?? 0);
    mkdirSync(dirname(dest), { recursive: true });
    const out = createWriteStream(part);
    let got = 0;
    let lastPct = 0;
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        bump();
        got += chunk.length;
        if (!out.write(chunk)) await new Promise<void>((r) => out.once('drain', () => r()));
        if (total > 4 * 1024 * 1024) {
          const pct = Math.floor((got / total) * 10) * 10;
          if (pct > lastPct) {
            lastPct = pct;
            log(`    ${pct}%（${mb(got)} / ${mb(total)}）`);
          }
        }
      }
    } finally {
      await new Promise<void>((r) => out.end(() => r()));
    }
    if (got === 0) throw new Error('内容为空');
    if (total > 0 && got !== total) throw new Error(`下载不完整（${got}/${total} 字节）`);
    renameSync(part, dest);
  } catch (err) {
    rmSync(part, { force: true });
    const e = err as Error;
    throw new Error(e.name === 'AbortError' ? `超过 ${Math.round(stallMs / 1000)} 秒没有响应` : e.message);
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadModel(opts: DownloadOptions): Promise<DownloadResult> {
  const model = opts.model ?? DEFAULT_EMBED_MODEL;
  const log = opts.log ?? ((l: string) => console.log(l));
  const stallMs = opts.stallMs ?? 30_000;
  const errors: string[] = [];
  for (const [i, ep] of opts.endpoints.entries()) {
    if (i > 0) log(`  改用 ${ep} 下载`);
    else log(`  从 ${ep} 下载向量模型 ${model} …`);
    try {
      for (const f of MODEL_FILES) {
        const dest = join(opts.modelDir, model, f);
        if (existsSync(dest) && statSync(dest).size > 0) continue;
        log(`  · ${f}`);
        await fetchFile(`${ep}/${model}/resolve/main/${f}`, dest, stallMs, log);
      }
      return { ok: true, endpoint: ep };
    } catch (err) {
      const msg = `${ep}：${(err as Error).message}`;
      errors.push(msg);
      log(`  下载失败：${msg}`);
    }
  }
  return { ok: false, error: `向量模型下载失败（${errors.join('；')}）` };
}
