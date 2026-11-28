import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** 读 JSON；不存在或损坏时返回 fallback（从不抛错）。 */
export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** 原子写 JSON（先写临时文件再改名），避免进程中断留下半个文件。 */
export function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, file);
}

/** 项目代码作为目录名时去掉路径分隔符等危险字符。 */
export function safeName(s: string): string {
  return s.replace(/[^\w.-]/g, '_').slice(0, 100) || '_';
}
