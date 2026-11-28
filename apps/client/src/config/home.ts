import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** 员工端数据目录：MATRIARCH_HOME 或 ~/.matriarch。 */
export function matriarchHome(): string {
  const env = process.env.MATRIARCH_HOME;
  return env ? resolve(env) : join(homedir(), '.matriarch');
}

export function homePath(...parts: string[]): string {
  return join(matriarchHome(), ...parts);
}
