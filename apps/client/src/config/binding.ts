import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { getProfile, type Profile } from './profiles';

export const BINDING_FILE = '.matriarch.json';

export interface BindingFile {
  project: string;
  profile: string;
}

export interface Binding {
  repoRoot: string;
  project: string;
  profile: Profile;
}

/** 从 start 向上查找含 name 的目录。 */
export function findUp(start: string, name: string): string | null {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, name))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function readBindingFile(dir: string): BindingFile | null {
  try {
    const raw = JSON.parse(readFileSync(join(dir, BINDING_FILE), 'utf8'));
    if (typeof raw?.project === 'string' && typeof raw?.profile === 'string' && raw.project && raw.profile) return { project: raw.project, profile: raw.profile };
  } catch {
    // 损坏的绑定文件视为未绑定
  }
  return null;
}

/** 向上查找 .matriarch.json；无绑定、文件损坏或档案不存在 → null。 */
export function resolveBinding(cwd: string): Binding | null {
  const root = findUp(cwd, BINDING_FILE);
  if (!root) return null;
  const file = readBindingFile(root);
  if (!file) return null;
  const profile = getProfile(file.profile);
  if (!profile) return null;
  return { repoRoot: root, project: file.project, profile };
}

/** 绑定文件只记录项目代码与档案名，不含令牌（可提交到仓库）。 */
export function writeBinding(dir: string, b: BindingFile): string {
  const file = join(dir, BINDING_FILE);
  writeFileSync(file, `${JSON.stringify({ project: b.project, profile: b.profile }, null, 2)}\n`);
  return file;
}

/** bind 命令的写入位置：git 仓库根目录，否则当前目录。 */
export function bindingDirFor(cwd: string): string {
  return findUp(cwd, '.git') ?? resolve(cwd);
}
