import type { HookInput } from './transcript';
export { contextOutput, stopOutput, toInternal } from './claude';

/** Trae：hook 输入是 Claude Code 格式，另带 workspace_roots；缺 cwd 时用第一个工作区根目录。 */
export function normalize(_eventName: string, input: HookInput): HookInput {
  if (typeof input.cwd === 'string' && input.cwd) return input;
  const roots = input.workspace_roots;
  return Array.isArray(roots) && typeof roots[0] === 'string' ? { ...input, cwd: roots[0] } : input;
}
