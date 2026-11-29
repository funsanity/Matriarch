import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { ApiError, ApiUnavailable } from '../api/client';
import type { CliIo } from '../cli';

export function opts(args: string[], spec: Record<string, { type: 'string' | 'boolean' }>) {
  return parseArgs({ args, options: spec, allowPositionals: true, strict: false }).values as Record<string, string | boolean | undefined>;
}

export function describeError(err: unknown): string {
  if (err instanceof ApiUnavailable) return err.message.startsWith('服务端') ? err.message : `服务端不可达：${err.message}`;
  if (err instanceof ApiError) return `${err.code}：${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

/** 终端无回显读取密码；非终端时读一行 stdin。 */
export async function readSecretTty(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
  const out = rl as unknown as { _writeToOutput?: (s: string) => void };
  if (process.stdin.isTTY) {
    process.stdout.write(prompt);
    out._writeToOutput = () => {};
  }
  return new Promise((resolve) => {
    rl.question(process.stdin.isTTY ? '' : prompt, (answer) => {
      rl.close();
      if (process.stdin.isTTY) process.stdout.write('\n');
      resolve(answer);
    });
  });
}

/** 读一行（带回显）；stdin 关闭时返回空串。 */
function askLineTty(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
  return new Promise((done) => {
    let answered = false;
    rl.once('close', () => { if (!answered) done(''); });
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      done(answer);
    });
  });
}

/** 能否向用户提问：注入了交互函数，或 stdin 是终端。 */
export function interactive(io: CliIo): boolean {
  return io.interactive ?? !!process.stdin.isTTY;
}

export async function askLine(io: CliIo, question: string): Promise<string | null> {
  if (io.ask) return io.ask(question);
  if (!interactive(io)) return null;
  return askLineTty(question);
}

export async function confirm(io: CliIo, question: string): Promise<boolean> {
  if (io.confirm) return io.confirm(question);
  if (!interactive(io)) return false;
  return /^(y|yes|是)$/i.test((await askLineTty(question)).trim());
}

/** 从选项中选一个；不能交互时返回 null。 */
export async function choose(io: CliIo, question: string, options: string[]): Promise<string | null> {
  if (io.choose) return io.choose(question, options);
  if (!interactive(io)) return null;
  io.out(`${question}\n${options.map((o, i) => `  ${i + 1}. ${o}`).join('\n')}`);
  for (;;) {
    const answer = (await askLineTty(`请输入 1–${options.length}：`)).trim();
    if (!answer) return null;
    const n = Number(answer);
    if (Number.isInteger(n) && n >= 1 && n <= options.length) return options[n - 1]!;
  }
}

export const sameServer = (a: string, b: string) => normServer(a) === normServer(b);
export const normServer = (s: string) => s.trim().replace(/\/+$/, '');
