import { afterEditAdapter } from './after-edit';

/** WorkBuddy / CodeBuddy：Claude Code 格式的 hook，改文件前不能注入，改文件召回在 PostToolUse。 */
export const { canInject, normalize, toInternal, contextOutput, stopOutput } = afterEditAdapter({
  edit: ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'],
  shell: ['Bash'],
});
